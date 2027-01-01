from __future__ import annotations

import logging
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from paper2jp_worker.config import WorkerSettings
from paper2jp_worker.models import (
    DocumentAsset,
    DocumentBlock,
    DocumentIR,
    DocumentMetadata,
    DocumentSection,
    GlossaryTerm,
    TranslationStyle,
)
from paper2jp_worker.parser import PdfParser
from paper2jp_worker.parser.docling_parser import DoclingPdfParser
from paper2jp_worker.parser.lightweight_parser import LightweightPdfParser
from paper2jp_worker.pipeline.chunker import chunk_long_blocks
from paper2jp_worker.pipeline.math_protector import (
    is_numeric_only_cell,
    protect_math,
    restore_math,
)
from paper2jp_worker.pipeline.reference_detector import detect_sections_and_references
from paper2jp_worker.pipeline.reference_linker import link_asset_references
from paper2jp_worker.translator import Translator
from paper2jp_worker.translator.llamacpp_plamo import LlamaCppPlamoTranslator
from paper2jp_worker.translator.mock_translator import MockTranslator
from paper2jp_worker.translator.vllm_plamo import VllmPlamoTranslator

logger = logging.getLogger("paper2jp-worker")
ProgressCallback = Callable[[str, int, int, str], None]


def build_parser(settings: WorkerSettings) -> PdfParser:
    if settings.parser_backend == "docling":
        return DoclingPdfParser(
            device=settings.docling_device,
            do_ocr=settings.docling_do_ocr,
            formula_enrichment=settings.docling_formula_enrichment,
        )
    return LightweightPdfParser()


def build_translator(settings: WorkerSettings) -> Translator:
    if settings.translator_backend == "vllm_plamo":
        return VllmPlamoTranslator(
            base_url=settings.vllm_base_url,
            model_name=settings.plamo_model,
            max_tokens=settings.plamo_max_tokens,
            max_prompt_chars=settings.plamo_max_prompt_chars,
        )
    if settings.translator_backend == "llamacpp_plamo":
        return LlamaCppPlamoTranslator(
            base_url=settings.llamacpp_base_url,
            max_tokens=settings.plamo_max_tokens,
            max_prompt_chars=settings.plamo_max_prompt_chars,
        )
    return MockTranslator()


def _translate_with_math(
    translator: Translator,
    text: str,
    *,
    style: TranslationStyle,
    context: str | None,
    history: list[tuple[str, str]] | None,
    glossary: list[GlossaryTerm],
) -> str:
    if not text.strip():
        return ""
    protected, tokens = protect_math(text)
    translated = translator.translate(
        protected,
        style=style,
        context=context,
        history=history,
        glossary=glossary,
    )
    return restore_math(translated, tokens)


def _translate_structured_content(
    *,
    paper_id: str,
    title_en: str,
    abstract_en: str,
    page_count: int,
    parser_backend: str,
    sections: list[DocumentSection],
    blocks: list[DocumentBlock],
    assets: list[DocumentAsset],
    translator: Translator,
    translation_style: TranslationStyle,
    glossary: list[GlossaryTerm],
    history_window_size: int = 4,
    translation_concurrency: int = 4,
    parse_sec: float = 0.0,
    postprocess_sec: float = 0.0,
    t_start: float | None = None,
    progress_cb: ProgressCallback | None = None,
) -> DocumentIR:
    def report(status: str, current: int, total: int, message: str) -> None:
        if progress_cb:
            progress_cb(status, current, total, message)

    start_time = t_start if t_start is not None else time.perf_counter()
    section_titles: dict[str, str] = {s.id: s.title_en for s in sections}

    # Exact-match cache for repeated short/identical strings (especially merged table headers).
    # Body paragraphs stay uncached so context/history remains consistent.
    exact_cache: dict[tuple[str, TranslationStyle], str] = {}
    translation_calls = 0
    cache_hits = 0
    total_source_chars = 0
    skipped_blocks = sum(1 for b in blocks if b.skip_translation)

    def count_call(text: str) -> None:
        nonlocal translation_calls, total_source_chars
        translation_calls += 1
        total_source_chars += len(text)

    # Collect unique independent texts (title, abstract, headings, captions, table cells)
    # and translate them concurrently to exploit vLLM continuous batching.
    base_context = f"論文タイトル: {title_en}"
    if abstract_en.strip():
        base_context += f"\n要旨: {abstract_en[:500]}"

    unique_jobs: dict[tuple[str, TranslationStyle], tuple[str, str]] = {}

    def queue_unique(text: str, ctx: str) -> None:
        stripped = text.strip()
        if not stripped:
            return
        key = (stripped, translation_style)
        if key not in unique_jobs:
            unique_jobs[key] = (stripped, ctx)

    if title_en.strip():
        queue_unique(title_en, "学術論文のタイトル")
    if abstract_en.strip():
        queue_unique(abstract_en, f"論文タイトル: {title_en} / 要旨(Abstract)")
    for b in blocks:
        if not b.skip_translation and b.kind == "heading":
            queue_unique(b.source_en, base_context)
    for a in assets:
        if a.caption_en.strip():
            queue_unique(a.caption_en, f"{base_context}\n{a.label} のキャプション")
        if a.kind == "table":
            for h in a.table_headers_en:
                if not is_numeric_only_cell(h):
                    queue_unique(h, f"{base_context}\n{a.label} の表見出し")
            for row in a.table_rows_en:
                for cell in row:
                    if not is_numeric_only_cell(cell):
                        queue_unique(cell, f"{base_context}\n{a.label} の表セル")

    seq_blocks = sum(1 for b in blocks if not b.skip_translation and b.kind != "heading")
    total_units = max(1, len(unique_jobs) + seq_blocks)
    completed = 0

    t_translate_start = time.perf_counter()
    report("translating", completed, total_units, "タイトル・見出し・図表を翻訳中...")

    max_workers = max(1, translation_concurrency)
    if unique_jobs:
        items = list(unique_jobs.items())
        if max_workers == 1 or len(items) == 1:
            for key, (src, ctx) in items:
                exact_cache[key] = _translate_with_math(
                    translator,
                    src,
                    style=translation_style,
                    context=ctx,
                    history=None,
                    glossary=glossary,
                )
                count_call(src)
                completed += 1
                report(
                    "translating",
                    completed,
                    total_units,
                    f"見出し・図表を翻訳中 ({completed}/{total_units})",
                )
        else:
            with ThreadPoolExecutor(max_workers=max_workers) as executor:
                futures = [
                    (
                        key,
                        src,
                        executor.submit(
                            _translate_with_math,
                            translator,
                            src,
                            style=translation_style,
                            context=ctx,
                            history=None,
                            glossary=glossary,
                        ),
                    )
                    for key, (src, ctx) in items
                ]
                for key, src, fut in futures:
                    exact_cache[key] = fut.result()
                    count_call(src)
                    completed += 1
                    if completed % 4 == 0 or completed == len(items):
                        report(
                            "translating",
                            completed,
                            total_units,
                            f"見出し・図表を翻訳中 ({completed}/{total_units})",
                        )

    def lookup_cached(text: str) -> str:
        nonlocal cache_hits
        stripped = text.strip()
        if not stripped:
            return ""
        key = (stripped, translation_style)
        if key in exact_cache:
            cache_hits += 1
            return exact_cache[key]
        return ""

    title_ja = lookup_cached(title_en)
    abstract_ja = lookup_cached(abstract_en)

    history: list[tuple[str, str]] = []
    translated_blocks: list[DocumentBlock] = []
    section_ja_by_id: dict[str, str] = {}

    for block in blocks:
        if block.skip_translation:
            translated_blocks.append(block)
            continue

        if block.kind == "heading":
            target_ja = lookup_cached(block.source_en)
            if block.section_id:
                section_ja_by_id[block.section_id] = target_ja
            translated_blocks.append(block.model_copy(update={"target_ja": target_ja}))
            continue

        sec_title = section_titles.get(block.section_id or "", "")
        ctx = f"{base_context}\n現在のセクション: {sec_title}" if sec_title else base_context

        target_ja = _translate_with_math(
            translator,
            block.source_en,
            style=translation_style,
            context=ctx,
            history=history[-history_window_size:] if block.kind == "paragraph" else None,
            glossary=glossary,
        )
        count_call(block.source_en)
        completed += 1
        if block.kind == "paragraph":
            history.append((block.source_en, target_ja))
            if len(history) > history_window_size:
                history.pop(0)

        translated_blocks.append(block.model_copy(update={"target_ja": target_ja}))
        report("translating", completed, total_units, f"本文を翻訳中 ({completed}/{total_units})")

    updated_sections = [
        s.model_copy(update={"title_ja": section_ja_by_id.get(s.id, s.title_ja or s.title_en)})
        for s in sections
    ]

    translated_assets: list[DocumentAsset] = []
    for asset in assets:
        caption_ja = lookup_cached(asset.caption_en) if asset.caption_en.strip() else ""
        headers_ja: list[str] = []
        rows_ja: list[list[str]] = []
        if asset.kind == "table":
            for h in asset.table_headers_en:
                headers_ja.append(h if is_numeric_only_cell(h) else lookup_cached(h))
            for row in asset.table_rows_en:
                rows_ja.append(
                    [cell if is_numeric_only_cell(cell) else lookup_cached(cell) for cell in row]
                )
        translated_assets.append(
            asset.model_copy(
                update={
                    "caption_ja": caption_ja,
                    "table_headers_ja": headers_ja,
                    "table_rows_ja": rows_ja,
                }
            )
        )

    translate_sec = time.perf_counter() - t_translate_start
    total_sec = time.perf_counter() - start_time
    saved_duplicates = max(0, cache_hits - len(unique_jobs))
    logger.info(
        "[timing] paper=%s pages=%d parse=%.2fs post=%.3fs translate=%.2fs total=%.2fs "
        "calls=%d unique_batch=%d dedup_saved=%d skipped_blocks=%d chars=%d",
        paper_id,
        page_count,
        parse_sec,
        postprocess_sec,
        translate_sec,
        total_sec,
        translation_calls,
        len(unique_jobs),
        saved_duplicates,
        skipped_blocks,
        total_source_chars,
    )

    return DocumentIR(
        schema_version="1.0",
        paper_id=paper_id,
        metadata=DocumentMetadata(
            title_en=title_en,
            title_ja=title_ja,
            abstract_en=abstract_en,
            abstract_ja=abstract_ja,
            page_count=page_count,
            parser_backend=parser_backend,
            translator_backend=translator.backend_name,
            translation_model=translator.model_name,
            translation_style=translation_style,
        ),
        sections=updated_sections,
        blocks=translated_blocks,
        assets=translated_assets,
    )


def translate_document_ir(
    *,
    doc_ir: DocumentIR,
    translator: Translator,
    translation_style: TranslationStyle,
    glossary: list[GlossaryTerm],
    history_window_size: int = 4,
    translation_concurrency: int = 4,
    progress_cb: ProgressCallback | None = None,
) -> DocumentIR:
    """Re-translate an existing DocumentIR in place, preserving all block_ids and mentions."""
    return _translate_structured_content(
        paper_id=doc_ir.paper_id,
        title_en=doc_ir.metadata.title_en,
        abstract_en=doc_ir.metadata.abstract_en,
        page_count=doc_ir.metadata.page_count,
        parser_backend=doc_ir.metadata.parser_backend,
        sections=doc_ir.sections,
        blocks=doc_ir.blocks,
        assets=doc_ir.assets,
        translator=translator,
        translation_style=translation_style,
        glossary=glossary,
        history_window_size=history_window_size,
        translation_concurrency=translation_concurrency,
        progress_cb=progress_cb,
    )


def retranslate_single_block(
    *,
    doc_ir: DocumentIR,
    target_block_id: str,
    translator: Translator,
    translation_style: TranslationStyle,
    glossary: list[GlossaryTerm],
    custom_context: str | None = None,
    history_window_size: int = 4,
    progress_cb: ProgressCallback | None = None,
) -> DocumentIR:
    """Re-translate exactly one block inside doc_ir while preserving all block_ids."""
    target_idx: int | None = None
    for idx, block in enumerate(doc_ir.blocks):
        if block.id == target_block_id:
            target_idx = idx
            break

    if target_idx is None:
        raise ValueError(f"Block not found: {target_block_id}")

    target_block = doc_ir.blocks[target_idx]
    if target_block.skip_translation:
        raise ValueError(f"Block is marked skip_translation: {target_block_id}")

    if progress_cb:
        progress_cb("translating", 0, 1, "指定ブロックを再翻訳中...")

    history: list[tuple[str, str]] = []
    if target_block.kind == "paragraph" and history_window_size > 0:
        for prev in doc_ir.blocks[:target_idx]:
            if prev.kind == "paragraph" and not prev.skip_translation and prev.target_ja.strip():
                history.append((prev.source_en, prev.target_ja))
        history = history[-history_window_size:]

    section_titles = {s.id: s.title_en for s in doc_ir.sections}
    ctx_parts = [f"論文タイトル: {doc_ir.metadata.title_en}"]
    if doc_ir.metadata.abstract_en.strip():
        ctx_parts.append(f"要旨: {doc_ir.metadata.abstract_en[:500]}")
    sec_title = section_titles.get(target_block.section_id or "", "")
    if sec_title:
        ctx_parts.append(f"現在のセクション: {sec_title}")
    if custom_context and custom_context.strip():
        ctx_parts.append(f"追加指示・コンテキスト: {custom_context.strip()}")
    context = "\n".join(ctx_parts)

    new_target_ja = _translate_with_math(
        translator,
        target_block.source_en,
        style=translation_style,
        context=context,
        history=history if history else None,
        glossary=glossary,
    )

    updated_blocks = list(doc_ir.blocks)
    updated_blocks[target_idx] = target_block.model_copy(update={"target_ja": new_target_ja})

    updated_sections = list(doc_ir.sections)
    if target_block.kind == "heading":
        updated_sections = [
            s.model_copy(update={"title_ja": new_target_ja})
            if s.block_id == target_block.id
            or (target_block.section_id and s.id == target_block.section_id)
            else s
            for s in doc_ir.sections
        ]

    if progress_cb:
        progress_cb("translating", 1, 1, "指定ブロックの再翻訳が完了")

    return doc_ir.model_copy(
        update={
            "sections": updated_sections,
            "blocks": updated_blocks,
        }
    )


def run_paper_pipeline(
    *,
    paper_id: str,
    pdf_path: Path,
    asset_output_dir: Path,
    parser: PdfParser,
    translator: Translator,
    translation_style: TranslationStyle,
    glossary: list[GlossaryTerm],
    history_window_size: int = 4,
    translation_concurrency: int = 4,
    max_chunk_words: int = 160,
    max_chunk_sentences: int = 4,
    progress_cb: ProgressCallback | None = None,
) -> DocumentIR:
    def report(status: str, current: int, total: int, message: str) -> None:
        if progress_cb:
            progress_cb(status, current, total, message)

    t_start = time.perf_counter()

    report("parsing", 0, 1, "PDF構造を解析中...")
    t_parse_start = time.perf_counter()
    parsed = parser.parse(pdf_path, asset_output_dir)
    parse_sec = time.perf_counter() - t_parse_start

    t_post_start = time.perf_counter()
    chunked_blocks = chunk_long_blocks(
        parsed.blocks,
        max_words=max_chunk_words,
        max_sentences=max_chunk_sentences,
    )
    sections, sectioned_blocks = detect_sections_and_references(chunked_blocks)
    linked_blocks, linked_assets = link_asset_references(sectioned_blocks, parsed.assets)
    postprocess_sec = time.perf_counter() - t_post_start

    return _translate_structured_content(
        paper_id=paper_id,
        title_en=parsed.title_en,
        abstract_en=parsed.abstract_en,
        page_count=parsed.page_count,
        parser_backend=parsed.parser_backend,
        sections=sections,
        blocks=linked_blocks,
        assets=linked_assets,
        translator=translator,
        translation_style=translation_style,
        glossary=glossary,
        history_window_size=history_window_size,
        translation_concurrency=translation_concurrency,
        parse_sec=parse_sec,
        postprocess_sec=postprocess_sec,
        t_start=t_start,
        progress_cb=progress_cb,
    )
