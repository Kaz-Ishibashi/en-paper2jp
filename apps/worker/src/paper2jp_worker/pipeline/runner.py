from __future__ import annotations

from collections.abc import Callable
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

ProgressCallback = Callable[[str, int, int, str], None]


def build_parser(settings: WorkerSettings) -> PdfParser:
    if settings.parser_backend == "docling":
        return DoclingPdfParser(device=settings.docling_device, do_ocr=settings.docling_do_ocr)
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
    max_chunk_words: int = 160,
    max_chunk_sentences: int = 4,
    progress_cb: ProgressCallback | None = None,
) -> DocumentIR:
    def report(status: str, current: int, total: int, message: str) -> None:
        if progress_cb:
            progress_cb(status, current, total, message)

    report("parsing", 0, 1, "PDF構造を解析中...")
    parsed = parser.parse(pdf_path, asset_output_dir)

    chunked_blocks = chunk_long_blocks(
        parsed.blocks,
        max_words=max_chunk_words,
        max_sentences=max_chunk_sentences,
    )
    sections, sectioned_blocks = detect_sections_and_references(chunked_blocks)
    linked_blocks, linked_assets = link_asset_references(sectioned_blocks, parsed.assets)

    section_titles: dict[str, str] = {s.id: s.title_en for s in sections}

    # Count translatable work items for accurate progress tracking
    translatable_blocks = sum(1 for b in linked_blocks if not b.skip_translation)
    translatable_captions = sum(1 for a in linked_assets if a.caption_en.strip())
    translatable_cells = sum(
        1
        for a in linked_assets
        if a.kind == "table"
        for cell in [*a.table_headers_en, *(c for row in a.table_rows_en for c in row)]
        if not is_numeric_only_cell(cell)
    )
    extra_meta = (1 if parsed.title_en.strip() else 0) + (1 if parsed.abstract_en.strip() else 0)
    total_units = max(
        1, extra_meta + translatable_blocks + translatable_captions + translatable_cells
    )
    completed = 0

    report("translating", completed, total_units, "タイトル・要旨を翻訳中...")

    title_ja = ""
    if parsed.title_en.strip():
        title_ja = _translate_with_math(
            translator,
            parsed.title_en,
            style=translation_style,
            context="学術論文のタイトル",
            history=None,
            glossary=glossary,
        )
        completed += 1

    abstract_ja = ""
    if parsed.abstract_en.strip():
        abstract_ja = _translate_with_math(
            translator,
            parsed.abstract_en,
            style=translation_style,
            context=f"論文タイトル: {parsed.title_en} / 要旨(Abstract)",
            history=None,
            glossary=glossary,
        )
        completed += 1

    base_context = f"論文タイトル: {parsed.title_en}"
    if parsed.abstract_en.strip():
        base_context += f"\n要旨: {parsed.abstract_en[:500]}"

    history: list[tuple[str, str]] = []
    translated_blocks: list[DocumentBlock] = []
    section_ja_by_id: dict[str, str] = {}

    for block in linked_blocks:
        if block.skip_translation:
            translated_blocks.append(block)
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
        completed += 1
        if block.kind == "heading" and block.section_id:
            section_ja_by_id[block.section_id] = target_ja
        elif block.kind == "paragraph":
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
        caption_ja = ""
        if asset.caption_en.strip():
            caption_ja = _translate_with_math(
                translator,
                asset.caption_en,
                style=translation_style,
                context=f"{base_context}\n{asset.label} のキャプション",
                history=None,
                glossary=glossary,
            )
            completed += 1
            report(
                "translating",
                completed,
                total_units,
                f"図表キャプションを翻訳中 ({completed}/{total_units})",
            )

        headers_ja: list[str] = []
        rows_ja: list[list[str]] = []
        if asset.kind == "table":
            for h in asset.table_headers_en:
                if is_numeric_only_cell(h):
                    headers_ja.append(h)
                else:
                    headers_ja.append(
                        _translate_with_math(
                            translator,
                            h,
                            style=translation_style,
                            context=f"{base_context}\n{asset.label} の表見出し",
                            history=None,
                            glossary=glossary,
                        )
                    )
                    completed += 1
            for row in asset.table_rows_en:
                new_row: list[str] = []
                for cell in row:
                    if is_numeric_only_cell(cell):
                        new_row.append(cell)
                    else:
                        new_row.append(
                            _translate_with_math(
                                translator,
                                cell,
                                style=translation_style,
                                context=f"{base_context}\n{asset.label} の表セル",
                                history=None,
                                glossary=glossary,
                            )
                        )
                        completed += 1
                rows_ja.append(new_row)
            report(
                "translating",
                completed,
                total_units,
                f"表データを翻訳中 ({completed}/{total_units})",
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
