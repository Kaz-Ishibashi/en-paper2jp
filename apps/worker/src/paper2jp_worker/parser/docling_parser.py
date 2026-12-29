from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from paper2jp_worker.models import DocumentAsset, DocumentBlock
from paper2jp_worker.parser import ParsedDocument

CAPTION_FIG_RE = re.compile(r"^\s*(?:Fig(?:ure|\.)?|Scheme)\s*(\d+[a-zA-Z]?)", re.IGNORECASE)
CAPTION_TAB_RE = re.compile(r"^\s*(?:Tab(?:le|\.)?)\s*(\d+[a-zA-Z]?)", re.IGNORECASE)


def _extract_page_no(item: Any) -> int:
    prov = getattr(item, "prov", None)
    if prov and isinstance(prov, list) and len(prov) > 0:
        page_no = getattr(prov[0], "page_no", None)
        if isinstance(page_no, int) and page_no >= 1:
            return page_no
    return 1


def _extract_caption(item: Any, doc: Any) -> str:
    caption_fn = getattr(item, "caption_text", None)
    if callable(caption_fn):
        try:
            text = caption_fn(doc)
            if isinstance(text, str) and text.strip():
                return text.strip()
        except Exception:
            pass
    captions = getattr(item, "captions", None)
    if captions and isinstance(captions, list):
        parts: list[str] = []
        for cap in captions:
            text = getattr(cap, "text", None)
            if isinstance(text, str) and text.strip():
                parts.append(text.strip())
        if parts:
            return " ".join(parts)
    return ""


def _extract_table_grid(item: Any) -> tuple[list[str], list[list[str]]]:
    data = getattr(item, "data", None)
    grid = getattr(data, "grid", None) if data is not None else None
    if isinstance(grid, list) and len(grid) > 0:
        rows: list[list[str]] = []
        for row in grid:
            cells: list[str] = []
            for cell in row:
                txt = getattr(cell, "text", "")
                cells.append(str(txt).strip() if txt is not None else "")
            rows.append(cells)
        if len(rows) == 1:
            return rows[0], []
        return rows[0], rows[1:]

    export_df = getattr(item, "export_to_dataframe", None)
    if callable(export_df):
        try:
            df = export_df()
            headers = [str(c) for c in list(df.columns)]
            body_rows = [[str(v) for v in row] for row in df.values.tolist()]
            return headers, body_rows
        except Exception:
            pass
    return [], []


def _canonical_asset_label(kind: str, caption: str, fallback_index: int) -> tuple[str, str]:
    if kind == "figure":
        match = CAPTION_FIG_RE.search(caption)
        num = match.group(1) if match else str(fallback_index)
        return f"Fig. {num}", f"figure:{num.lower()}"
    match = CAPTION_TAB_RE.search(caption)
    num = match.group(1) if match else str(fallback_index)
    return f"Table {num}", f"table:{num.lower()}"


def convert_docling_document(doc: Any, asset_output_dir: Path) -> ParsedDocument:
    """Pure conversion from a DoclingDocument-like object into ParsedDocument."""
    asset_output_dir.mkdir(parents=True, exist_ok=True)
    blocks: list[DocumentBlock] = []
    assets: list[DocumentAsset] = []

    title_en = ""
    abstract_en = ""
    in_abstract = False
    last_block_id: str | None = None
    fig_counter = 0
    tab_counter = 0

    for item, level in doc.iterate_items():
        cls_name = type(item).__name__
        label_obj = getattr(item, "label", None)
        label_val = str(getattr(label_obj, "value", label_obj or "")).lower()
        page = _extract_page_no(item)

        if label_val in {"page_header", "page_footer", "caption", "footnote"}:
            continue

        if cls_name == "PictureItem" or label_val == "picture":
            fig_counter += 1
            caption = _extract_caption(item, doc)
            fig_label, canonical_key = _canonical_asset_label("figure", caption, fig_counter)
            asset_id = f"fig_{fig_counter}"
            image_name: str | None = None

            get_image = getattr(item, "get_image", None)
            if callable(get_image):
                try:
                    img = get_image(doc)
                    if img is not None:
                        image_name = f"{asset_id}.png"
                        img.save(asset_output_dir / image_name, format="PNG")
                except Exception:
                    image_name = None

            assets.append(
                DocumentAsset(
                    id=asset_id,
                    kind="figure",
                    label=fig_label,
                    canonical_key=canonical_key,
                    original_after_block_id=last_block_id,
                    page=page,
                    caption_en=caption or f"{fig_label}",
                    caption_ja="",
                    image_path=image_name,
                )
            )
            continue

        if cls_name == "TableItem" or label_val == "table":
            tab_counter += 1
            caption = _extract_caption(item, doc)
            tab_label, canonical_key = _canonical_asset_label("table", caption, tab_counter)
            headers, rows = _extract_table_grid(item)
            assets.append(
                DocumentAsset(
                    id=f"tab_{tab_counter}",
                    kind="table",
                    label=tab_label,
                    canonical_key=canonical_key,
                    original_after_block_id=last_block_id,
                    page=page,
                    caption_en=caption or tab_label,
                    caption_ja="",
                    table_headers_en=headers,
                    table_rows_en=rows,
                )
            )
            continue

        text = str(getattr(item, "text", "") or "").strip()
        if not text:
            continue

        block_id = f"b_{len(blocks) + 1:04d}"

        if cls_name == "TitleItem" or label_val == "title":
            if not title_en:
                title_en = text
                continue

        if cls_name == "SectionHeaderItem" or label_val == "section_header":
            in_abstract = bool(re.match(r"^(?:\d+\.?\s*)?abstract\b", text, re.IGNORECASE))
            heading_level = max(
                1, min(6, int(level) if isinstance(level, int) and level > 0 else 1)
            )
            blocks.append(
                DocumentBlock(
                    id=block_id,
                    order=len(blocks),
                    kind="heading",
                    level=heading_level,
                    page=page,
                    source_en=text,
                )
            )
            last_block_id = block_id
            continue

        if cls_name == "FormulaItem" or label_val == "formula":
            blocks.append(
                DocumentBlock(
                    id=block_id,
                    order=len(blocks),
                    kind="formula",
                    page=page,
                    source_en=text,
                    latex=text,
                    skip_translation=True,
                )
            )
            last_block_id = block_id
            continue

        if cls_name == "CodeItem" or label_val == "code":
            blocks.append(
                DocumentBlock(
                    id=block_id,
                    order=len(blocks),
                    kind="code",
                    page=page,
                    source_en=text,
                    skip_translation=True,
                )
            )
            last_block_id = block_id
            continue

        if cls_name == "ListItem" or label_val == "list_item":
            blocks.append(
                DocumentBlock(
                    id=block_id,
                    order=len(blocks),
                    kind="list_item",
                    page=page,
                    source_en=text,
                )
            )
            last_block_id = block_id
            continue

        if in_abstract:
            abstract_en = f"{abstract_en} {text}".strip() if abstract_en else text
            continue

        blocks.append(
            DocumentBlock(
                id=block_id,
                order=len(blocks),
                kind="paragraph",
                page=page,
                source_en=text,
            )
        )
        last_block_id = block_id

    if not title_en and blocks:
        title_en = blocks[0].source_en[:200]

    pages_attr = getattr(doc, "pages", None)
    if isinstance(pages_attr, dict) and len(pages_attr) > 0:
        page_count = len(pages_attr)
    elif callable(getattr(doc, "num_pages", None)):
        page_count = int(doc.num_pages())
    else:
        page_count = max([b.page for b in blocks] + [1])

    return ParsedDocument(
        title_en=title_en,
        abstract_en=abstract_en,
        page_count=max(1, page_count),
        parser_backend="docling",
        blocks=blocks,
        assets=assets,
    )


class DoclingPdfParser:
    """IBM Docling PDF parser (MIT license) for lab GPU/CPU environments."""

    def __init__(self, device: str = "auto", do_ocr: bool = False) -> None:
        self.device = device
        self.do_ocr = do_ocr

    def parse(self, pdf_path: Path, asset_output_dir: Path) -> ParsedDocument:
        try:
            from docling.datamodel.base_models import InputFormat
            from docling.datamodel.pipeline_options import PdfPipelineOptions
            from docling.document_converter import DocumentConverter, PdfFormatOption
        except ImportError as exc:
            raise RuntimeError(
                "IBM Docling is not installed. Install optional dependencies with "
                "`uv sync --extra docling` or set PARSER_BACKEND=lightweight for dev/CI."
            ) from exc

        pipeline_options = PdfPipelineOptions(
            do_table_structure=True,
            do_formula_enrichment=True,
            generate_picture_images=True,
            images_scale=2.0,
            do_ocr=self.do_ocr,
        )

        converter = DocumentConverter(
            format_options={
                InputFormat.PDF: PdfFormatOption(pipeline_options=pipeline_options),
            }
        )
        result = converter.convert(str(pdf_path))
        return convert_docling_document(result.document, asset_output_dir)
