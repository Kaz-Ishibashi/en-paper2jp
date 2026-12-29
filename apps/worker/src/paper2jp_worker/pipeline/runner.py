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

    section_titles: dict[str, str] = {s.id: s.title_en for s in sections}

    # Exact-match cache for repeated short/identical strings (especially merged table headers).
    # Body paragraphs stay uncached so context/history remains consistent.
    exact_cache: dict[tuple[str, TranslationStyle], str] = {}
    translation_calls = 0
    cache_hits = 0
    total_source_chars = 0
    skipped_blocks = sum(1 for b in linked_blocks if b.skip_translation)

    def count_call(text: str) -> None:
        nonlocal translation_calls, total_source_chars
        translation_calls += 1
        total_source_chars += len(text)

    # Collect unique independent texts (title, abstract, headings, captions, table cells)
    # and translate them concurrently to exploit vLLM continuous batching.
    base_context = f"論文タイトル: {parsed.title_en}"
    if parsed.abstract_en.strip():
        base_context += f"\n要旨: {parsed.abstract_en[:500]}"

    unique_jobs: dict[tuple[str, TranslationStyle], tuple[str, str]] = {}

    def queue_unique(text: str, ctx: str) -> None:
        stripped = text.strip()
        if not stripped:
            return
        key = (stripped, translation_style)
        if key not in unique_jobs:
            unique_jobs[key] = (stripped, ctx)

    if parsed.title_en.strip():
        queue_unique(parsed.title_en, "学術論文のタイトル")
    if parsed.abstract_en.strip():
        queue_unique(parsed.abstract_en, f"論文タイトル: {parsed.title_en} / 要旨(Abstract)")
    for b in linked_blocks:
        if not b.skip_translation and b.kind == "heading":
            queue_unique(b.source_en, base_context)
    for a in linked_assets:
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

    seq_blocks = sum(1 for b in linked_blocks if not b.skip_translation and b.kind != "heading")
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

    title_ja = lookup_cached(parsed.title_en)
    abstract_ja = lookup_cached(parsed.abstract_en)
    # Exclude title and abstract from table/cell duplicate hit metric conceptually (both use cache)

    history: list[tuple[str, str]] = []
    translated_blocks: list[DocumentBlock] = []
    section_ja_by_id: dict[str, str] = {}

    for block in linked_blocks:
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
    for asset in linked_assets:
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
    total_sec = time.perf_counter() - t_start
    # Subtract the initial 1 lookup per unique item so cache_hits reflects *saved* duplicate calls.
    saved_duplicates = max(0, cache_hits - len(unique_jobs))
    logger.info(
        "[timing] paper=%s pages=%d parse=%.2fs post=%.3fs translate=%.2fs total=%.2fs "
        "calls=%d unique_batch=%d dedup_saved=%d skipped_blocks=%d chars=%d",
        paper_id,
        parsed.page_count,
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
            title_en=parsed.title_en,
            title_ja=title_ja,
            abstract_en=parsed.abstract_en,
            abstract_ja=abstract_ja,
            page_count=parsed.page_count,
            parser_backend=parsed.parser_backend,
            translator_backend=translator.backend_name,
            translation_model=translator.model_name,
            translation_style=translation_style,
        ),
        sections=updated_sections,
        blocks=translated_blocks,
        assets=translated_assets,
    )
