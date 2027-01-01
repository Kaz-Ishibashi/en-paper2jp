from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from PIL import Image

from paper2jp_worker.models import DocumentAsset, DocumentBlock
from paper2jp_worker.parser import ParsedDocument
from paper2jp_worker.pipeline.text_cleanup import (
    is_running_header_or_footer,
    normalize_pdf_text,
)

CAPTION_FIG_RE = re.compile(
    r"^\s*(?:Supplementary\s+)?(?:Fig(?:ure|\.)?|Scheme)\s*(S?\d+[a-zA-Z]?)",
    re.IGNORECASE,
)
CAPTION_TAB_RE = re.compile(
    r"^\s*(?:Supplementary\s+)?(?:Tab(?:le|\.)?)\s*(S?\d+[a-zA-Z]?)",
    re.IGNORECASE,
)
BARE_FIG_LABEL_RE = re.compile(
    r"^\s*(?:Supplementary\s+)?(?:Fig(?:ure|\.)?|Scheme)\s*S?\d+[a-zA-Z]?\.?\s*$",
    re.IGNORECASE,
)
ABSTRACT_HEADING_RE = re.compile(r"^(?:\d+\.?\s*)?abstract\b", re.IGNORECASE)
CONTAINER_HEADING_RE = re.compile(r"^(tables?|figures?)$", re.IGNORECASE)


def _looks_garbled_formula(text: str) -> bool:
    """Return True when extracted formula text is empty or contains placeholder/garbled chars."""
    stripped = text.strip()
    if not stripped:
        return True
    if "formula-not-decoded" in stripped.lower():
        return True
    if "\ufffd" in stripped:
        return True
    return any(0xE000 <= ord(ch) <= 0xF8FF for ch in stripped)


def detect_needs_ocr(
    pdf_path: Path,
    *,
    sample_pages: int = 5,
    min_chars_per_page: int = 60,
) -> bool:
    """Lightweight pypdf check to auto-enable OCR on scanned or image-only PDFs."""
    try:
        from pypdf import PdfReader

        reader = PdfReader(str(pdf_path))
        total_pages = len(reader.pages)
        if total_pages == 0:
            return False
        limit = min(total_pages, max(1, sample_pages))
        total_chars = 0
        for idx in range(limit):
            extracted = reader.pages[idx].extract_text() or ""
            total_chars += len("".join(extracted.split()))
        mean_chars = total_chars / float(limit)
        return mean_chars < min_chars_per_page
    except Exception:
        return False


def _extract_page_no(item: Any) -> int:
    prov = getattr(item, "prov", None)
    if prov and isinstance(prov, list) and len(prov) > 0:
        page_no = getattr(prov[0], "page_no", None)
        if isinstance(page_no, int) and page_no >= 1:
            return page_no
    return 1


def _extract_bbox(item: Any) -> tuple[float, float, float, float] | None:
    prov = getattr(item, "prov", None)
    if prov and isinstance(prov, list) and len(prov) > 0:
        bbox = getattr(prov[0], "bbox", None)
        if bbox is not None and callable(getattr(bbox, "as_tuple", None)):
            vals = bbox.as_tuple()
            if len(vals) == 4:
                return (float(vals[0]), float(vals[1]), float(vals[2]), float(vals[3]))
    return None


def _item_label(item: Any) -> str:
    label_obj = getattr(item, "label", None)
    return str(getattr(label_obj, "value", label_obj or "")).lower()


def _item_text(item: Any) -> str:
    return normalize_pdf_text(str(getattr(item, "text", "") or ""))


def _extract_caption(item: Any, doc: Any) -> str:
    caption_fn = getattr(item, "caption_text", None)
    if callable(caption_fn):
        try:
            text = caption_fn(doc)
            if isinstance(text, str) and normalize_pdf_text(text):
                return normalize_pdf_text(text)
        except Exception:
            pass
    captions = getattr(item, "captions", None)
    if captions and isinstance(captions, list):
        parts: list[str] = []
        for cap in captions:
            text = normalize_pdf_text(str(getattr(cap, "text", "") or ""))
            if text:
                parts.append(text)
        if parts:
            return " ".join(parts)
    return ""


def _canonical_asset_label(kind: str, caption: str, fallback_index: int) -> tuple[str, str]:
    if kind == "figure":
        match = CAPTION_FIG_RE.search(caption)
        num = match.group(1) if match else str(fallback_index)
        return f"Fig. {num}", f"figure:{num.lower()}"
    match = CAPTION_TAB_RE.search(caption)
    num = match.group(1) if match else str(fallback_index)
    return f"Table {num}", f"table:{num.lower()}"


def _is_decorative_picture(img: Image.Image | None, page: int, has_caption: bool) -> bool:
    if img is None:
        return False
    w, h = img.size
    if w < 64 or h < 64:
        return not has_caption
    if page <= 2 and not has_caption and (w / max(h, 1) > 4.0 or h < 90):
        return True
    return False


def _vertical_overlap_ratio(
    a: tuple[float, float, float, float] | None,
    b: tuple[float, float, float, float] | None,
) -> float:
    if a is None or b is None:
        return 0.0
    a_low, a_high = min(a[1], a[3]), max(a[1], a[3])
    b_low, b_high = min(b[1], b[3]), max(b[1], b[3])
    overlap = max(0.0, min(a_high, b_high) - max(a_low, b_low))
    min_h = max(1e-6, min(a_high - a_low, b_high - b_low))
    return overlap / min_h


def _save_optimized_png(img: Image.Image, target_path: Path, max_width: int = 2000) -> None:
    rgb = img.convert("RGB")
    try:
        if rgb.width > max_width:
            ratio = max_width / float(rgb.width)
            rgb = rgb.resize((max_width, max(1, int(rgb.height * ratio))), Image.LANCZOS)
        rgb.save(target_path, format="PNG", optimize=True)
    finally:
        rgb.close()


def _stitch_images_horizontally(left_path: Path, right_img: Image.Image) -> None:
    with Image.open(left_path) as left_raw:
        left_img = left_raw.convert("RGB")
    right_rgb = right_img.convert("RGB")
    gap = 18
    canvas_w = left_img.width + gap + right_rgb.width
    canvas_h = max(left_img.height, right_rgb.height)
    canvas = Image.new("RGB", (canvas_w, canvas_h), color=(255, 255, 255))
    try:
        canvas.paste(left_img, (0, (canvas_h - left_img.height) // 2))
        canvas.paste(right_rgb, (left_img.width + gap, (canvas_h - right_rgb.height) // 2))
        _save_optimized_png(canvas, left_path)
    finally:
        left_img.close()
        right_rgb.close()
        canvas.close()


def _extract_table_grid(item: Any) -> tuple[str, list[str], list[list[str]]]:
    """Extract optional embedded row-0 title caption, column headers, and body rows."""
    embedded_caption = ""
    rows: list[list[str]] = []

    data = getattr(item, "data", None)
    grid = getattr(data, "grid", None) if data is not None else None
    if isinstance(grid, list) and len(grid) > 0:
        for row in grid:
            cells = [normalize_pdf_text(str(getattr(cell, "text", "") or "")) for cell in row]
            rows.append(cells)
    else:
        export_df = getattr(item, "export_to_dataframe", None)
        if callable(export_df):
            try:
                df = export_df()
                rows = [
                    [normalize_pdf_text(str(c)) for c in list(df.columns)],
                    *[[normalize_pdf_text(str(v)) for v in row] for row in df.values.tolist()],
                ]
            except Exception:
                return "", [], []

    if not rows:
        return "", [], []

    # Drop completely empty rows
    rows = [r for r in rows if any(cell for cell in r)]
    if not rows:
        return "", [], []

    # If row 0 is a spanned title banner matching "Table 4A. ...", promote it to caption_en.
    first_non_empty = [c for c in rows[0] if c]
    unique_first = set(first_non_empty)
    if len(unique_first) == 1 and len(rows) > 1 and CAPTION_TAB_RE.match(next(iter(unique_first))):
        embedded_caption = next(iter(unique_first))
        rows = rows[1:]

    # Trim columns that are empty across every remaining row
    max_cols = max((len(r) for r in rows), default=0)
    keep_cols = [c for c in range(max_cols) if any((r[c] if c < len(r) else "") for r in rows)]
    if keep_cols and len(keep_cols) < max_cols:
        rows = [[r[c] if c < len(r) else "" for c in keep_cols] for r in rows]

    if len(rows) == 1:
        return embedded_caption, rows[0], []
    return embedded_caption, rows[0], rows[1:]


def _collect_adjacent_figure_description(
    items: list[tuple[Any, int]],
    start_idx: int,
    consumed: set[int],
    fig_page: int,
) -> list[str]:
    """Absorb short description lines immediately after a bare 'Figure N' caption."""
    parts: list[str] = []
    j = start_idx
    while j < len(items) and len(parts) < 3:
        nxt_item, _ = items[j]
        nxt_cls = type(nxt_item).__name__
        nxt_lbl = _item_label(nxt_item)
        nxt_page = _extract_page_no(nxt_item)
        if nxt_page > fig_page + 1:
            break
        if nxt_cls in {"PictureItem", "TableItem", "SectionHeaderItem"} or nxt_lbl in {
            "picture",
            "table",
            "section_header",
            "caption",
        }:
            break
        nxt_text = _item_text(nxt_item)
        if not nxt_text or is_running_header_or_footer(nxt_text):
            consumed.add(j)
            j += 1
            continue
        if len(nxt_text) > 260:
            break
        parts.append(nxt_text)
        consumed.add(j)
        j += 1
    return parts


def convert_docling_document(doc: Any, asset_output_dir: Path) -> ParsedDocument:
    """Pure conversion from a DoclingDocument-like object into ParsedDocument."""
    asset_output_dir.mkdir(parents=True, exist_ok=True)
    items = list(doc.iterate_items())
    consumed: set[int] = set()

    # Pre-scan to detect Abstract position on pages 1-5 so pre-Abstract author headers
    # are not turned into bogus TOC sections.
    abstract_idx: int | None = None
    for idx, (item, _lvl) in enumerate(items):
        if _extract_page_no(item) > 5:
            break
        cls_name = type(item).__name__
        lbl = _item_label(item)
        if (cls_name == "SectionHeaderItem" or lbl == "section_header") and (
            ABSTRACT_HEADING_RE.match(_item_text(item))
        ):
            abstract_idx = idx
            break

    blocks: list[DocumentBlock] = []
    assets: list[DocumentAsset] = []

    title_en = ""
    abstract_en = ""
    in_abstract = False
    last_block_id: str | None = None
    last_picture_meta: (
        tuple[int, tuple[float, float, float, float] | None, DocumentAsset] | None
    ) = None
    fig_counter = 0
    tab_counter = 0
    formula_counter = 0
    front_matter_lines: list[str] = []
    front_matter_flushed = False

    def flush_front_matter() -> None:
        nonlocal last_block_id, front_matter_flushed
        if front_matter_flushed or not front_matter_lines:
            front_matter_flushed = True
            return
        combined = "\n".join(front_matter_lines)
        blocks.append(
            DocumentBlock(
                id="b_front",
                order=len(blocks),
                kind="paragraph",
                page=1,
                source_en=combined,
                target_ja=combined,
                skip_translation=True,
            )
        )
        last_block_id = "b_front"
        front_matter_lines.clear()
        front_matter_flushed = True

    for idx, (item, level) in enumerate(items):
        if idx in consumed:
            continue

        if abstract_idx is not None and idx >= abstract_idx and not front_matter_flushed:
            flush_front_matter()

        cls_name = type(item).__name__
        label_val = _item_label(item)
        page = _extract_page_no(item)

        if label_val in {"page_header", "page_footer", "footnote"}:
            continue

        if cls_name == "PictureItem" or label_val == "picture":
            caption = _extract_caption(item, doc)
            bbox = _extract_bbox(item)
            img: Image.Image | None = None
            get_image = getattr(item, "get_image", None)
            if callable(get_image):
                try:
                    img = get_image(doc)
                except Exception:
                    img = None

            if _is_decorative_picture(img, page, bool(caption)):
                continue

            # Stitch uncaptioned side-by-side companion panels (e.g. ROC Left + Right in Fig. 1)
            if (
                not caption
                and img is not None
                and last_picture_meta is not None
                and last_picture_meta[0] == page
                and last_picture_meta[2].image_path is not None
                and _vertical_overlap_ratio(last_picture_meta[1], bbox) >= 0.5
            ):
                target_path = asset_output_dir / last_picture_meta[2].image_path
                if target_path.exists():
                    _stitch_images_horizontally(target_path, img)
                    prev_asset = last_picture_meta[2]
                    if BARE_FIG_LABEL_RE.match(prev_asset.caption_en):
                        desc_parts = _collect_adjacent_figure_description(
                            items, idx + 1, consumed, page
                        )
                        if desc_parts:
                            prev_asset.caption_en = (
                                f"{prev_asset.caption_en}: {' '.join(desc_parts)}"
                            )
                    continue

            # Look ahead 1-2 items (allowing page break) for detached caption matching Figure N
            caption_anchor_idx = idx
            if not caption:
                for look_idx in range(idx + 1, min(len(items), idx + 3)):
                    if look_idx in consumed:
                        continue
                    nxt_item, _ = items[look_idx]
                    nxt_lbl = _item_label(nxt_item)
                    nxt_text = _item_text(nxt_item)
                    nxt_page = _extract_page_no(nxt_item)
                    if nxt_page > page + 1:
                        break
                    if (nxt_lbl == "caption" or CAPTION_FIG_RE.match(nxt_text)) and (
                        CAPTION_FIG_RE.match(nxt_text)
                    ):
                        caption = nxt_text
                        consumed.add(look_idx)
                        caption_anchor_idx = look_idx
                        break

            # If caption is just "Figure 1", absorb adjacent short description lines
            if caption and BARE_FIG_LABEL_RE.match(caption):
                desc_start = caption_anchor_idx + 1
                if (
                    desc_start < len(items)
                    and _item_label(items[desc_start][0]) == "caption"
                    and BARE_FIG_LABEL_RE.match(_item_text(items[desc_start][0]))
                ):
                    consumed.add(desc_start)
                    desc_start += 1
                desc_parts = _collect_adjacent_figure_description(
                    items,
                    desc_start,
                    consumed,
                    _extract_page_no(items[caption_anchor_idx][0]),
                )
                if desc_parts:
                    caption = f"{caption}: {' '.join(desc_parts)}"

            fig_counter += 1
            fig_label, canonical_key = _canonical_asset_label("figure", caption, fig_counter)
            asset_id = f"fig_{fig_counter}"
            image_name: str | None = None
            if img is not None:
                image_name = f"{asset_id}.png"
                _save_optimized_png(img, asset_output_dir / image_name)

            asset = DocumentAsset(
                id=asset_id,
                kind="figure",
                label=fig_label,
                canonical_key=canonical_key,
                original_after_block_id=last_block_id,
                page=page,
                caption_en=caption or fig_label,
                caption_ja="",
                image_path=image_name,
            )
            assets.append(asset)
            last_picture_meta = (page, bbox, asset)
            continue

        if cls_name == "TableItem" or label_val == "table":
            caption = _extract_caption(item, doc)
            embedded_cap, headers, rows = _extract_table_grid(item)
            if not caption and embedded_cap:
                caption = embedded_cap
            if not caption and idx > 0 and (idx - 1) not in consumed:
                prev_text = _item_text(items[idx - 1][0])
                if CAPTION_TAB_RE.match(prev_text) and len(prev_text) < 220:
                    caption = prev_text

            tab_counter += 1
            tab_label, canonical_key = _canonical_asset_label("table", caption, tab_counter)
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
            last_picture_meta = None
            continue

        # Handle FormulaItem before empty-text skip so garbled/empty formulas can crop PNGs.
        if cls_name == "FormulaItem" or label_val == "formula":
            formula_text = _item_text(item)
            if _looks_garbled_formula(formula_text):
                f_img: Image.Image | None = None
                get_f_image = getattr(item, "get_image", None)
                if callable(get_f_image):
                    try:
                        f_img = get_f_image(doc)
                    except Exception:
                        f_img = None
                if f_img is None:
                    pages_dict = getattr(doc, "pages", None)
                    page_obj = pages_dict.get(page) if isinstance(pages_dict, dict) else None
                    page_img_obj = (
                        getattr(page_obj, "image", None) if page_obj is not None else None
                    )
                    pil_page = getattr(page_img_obj, "pil_image", None)
                    bbox = _extract_bbox(item)
                    if pil_page is not None and bbox is not None:
                        try:
                            left, right = sorted((bbox[0], bbox[2]))
                            low, high = sorted((bbox[1], bbox[3]))
                            if right > left and high > low:
                                f_img = pil_page.crop((int(left), int(low), int(right), int(high)))
                        except Exception:
                            f_img = None
                if f_img is not None:
                    formula_counter += 1
                    f_name = f"formula_{formula_counter}.png"
                    _save_optimized_png(f_img, asset_output_dir / f_name)
                    block_id = f"b_{len(blocks) + 1:04d}"
                    blocks.append(
                        DocumentBlock(
                            id=block_id,
                            order=len(blocks),
                            kind="formula",
                            page=page,
                            source_en=formula_text or f"[Formula p.{page}]",
                            latex=None,
                            image_path=f_name,
                            skip_translation=True,
                        )
                    )
                    last_block_id = block_id
                elif formula_text:
                    block_id = f"b_{len(blocks) + 1:04d}"
                    blocks.append(
                        DocumentBlock(
                            id=block_id,
                            order=len(blocks),
                            kind="formula",
                            page=page,
                            source_en=formula_text,
                            latex=None,
                            skip_translation=True,
                        )
                    )
                    last_block_id = block_id
                continue

            block_id = f"b_{len(blocks) + 1:04d}"
            blocks.append(
                DocumentBlock(
                    id=block_id,
                    order=len(blocks),
                    kind="formula",
                    page=page,
                    source_en=formula_text,
                    latex=formula_text,
                    image_path=None,
                    skip_translation=True,
                )
            )
            last_block_id = block_id
            continue

        # Detached caption items already consumed above (or belonging to tables/figures)
        if label_val == "caption":
            continue

        text = _item_text(item)
        if not text or is_running_header_or_footer(text):
            continue

        if cls_name == "TitleItem" or label_val == "title":
            if not title_en:
                title_en = text
                continue

        if cls_name == "SectionHeaderItem" or label_val == "section_header":
            # Skip empty trailing container headers like "Tables" / "Figures"
            if CONTAINER_HEADING_RE.match(text):
                in_abstract = False
                continue

            # First substantial header on page 1 becomes title when no TitleItem exists
            if not title_en and page == 1 and len(text) >= 15:
                title_en = text
                continue

            # Demote pre-Abstract author/metadata headers (e.g. Research Square preprints)
            if abstract_idx is not None and idx < abstract_idx:
                front_matter_lines.append(text)
                continue

            in_abstract = bool(ABSTRACT_HEADING_RE.match(text))
            if in_abstract:
                continue

            heading_level = max(
                1, min(6, int(level) if isinstance(level, int) and level > 0 else 1)
            )
            block_id = f"b_{len(blocks) + 1:04d}"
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

        if cls_name == "CodeItem" or label_val == "code":
            block_id = f"b_{len(blocks) + 1:04d}"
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
            if abstract_idx is not None and idx < abstract_idx:
                front_matter_lines.append(text)
                continue
            block_id = f"b_{len(blocks) + 1:04d}"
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

        # Skip pre-Abstract affiliation/DOI boilerplate translation
        if abstract_idx is not None and idx < abstract_idx:
            front_matter_lines.append(text)
            continue

        block_id = f"b_{len(blocks) + 1:04d}"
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

    flush_front_matter()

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

    def __init__(
        self,
        device: str = "auto",
        do_ocr: bool = False,
        auto_ocr: bool = True,
        formula_enrichment: bool = False,
        images_scale: float = 1.5,
        table_mode: str = "fast",
        pdf_backend: str = "dlparse_v4",
        layout_batch_size: int = 32,
        table_batch_size: int = 4,
        ocr_batch_size: int = 4,
        num_threads: int = 0,
        max_pages: int = 120,
        timeout_sec: float = 300.0,
    ) -> None:
        self.device = device
        self.do_ocr = do_ocr
        self.auto_ocr = auto_ocr
        self.formula_enrichment = formula_enrichment
        self.images_scale = images_scale
        self.table_mode = table_mode
        self.pdf_backend = pdf_backend
        self.layout_batch_size = layout_batch_size
        self.table_batch_size = table_batch_size
        self.ocr_batch_size = ocr_batch_size
        self.num_threads = num_threads
        self.max_pages = max_pages
        self.timeout_sec = timeout_sec
        self._converter: Any | None = None
        self._ocr_converter: Any | None = None

    def _get_converter(self, do_ocr: bool | None = None) -> Any:
        use_ocr = self.do_ocr if do_ocr is None else do_ocr
        cached = self._ocr_converter if use_ocr else self._converter
        if cached is not None:
            return cached
        import logging
        import os

        logger = logging.getLogger("paper2jp-worker")
        try:
            from docling.datamodel.accelerator_options import AcceleratorOptions
            from docling.datamodel.base_models import InputFormat
            from docling.datamodel.pipeline_options import (
                PdfPipelineOptions,
                TableFormerMode,
                TableStructureOptions,
            )
            from docling.document_converter import DocumentConverter, PdfFormatOption
        except ImportError as exc:
            raise RuntimeError(
                "IBM Docling is not installed. Install optional dependencies with "
                "`uv sync --extra docling` or set PARSER_BACKEND=lightweight for dev/CI."
            ) from exc

        threads = self.num_threads if self.num_threads > 0 else max(2, min(8, os.cpu_count() or 4))
        mode = TableFormerMode.FAST if self.table_mode == "fast" else TableFormerMode.ACCURATE

        options_kwargs: dict[str, Any] = {
            "do_table_structure": True,
            "table_structure_options": TableStructureOptions(mode=mode),
            "do_formula_enrichment": self.formula_enrichment,
            "generate_page_images": False,
            "generate_picture_images": True,
            "images_scale": self.images_scale,
            "do_ocr": use_ocr,
            "accelerator_options": AcceleratorOptions(device=self.device, num_threads=threads),
        }

        try:
            from docling.datamodel.pipeline_options import ThreadedPdfPipelineOptions

            layout_batch = (
                min(max(1, self.layout_batch_size), 8)
                if self.device == "cpu"
                else max(1, self.layout_batch_size)
            )
            pipeline_options: Any = ThreadedPdfPipelineOptions(
                **options_kwargs,
                layout_batch_size=layout_batch,
                table_batch_size=max(1, self.table_batch_size),
                ocr_batch_size=max(1, self.ocr_batch_size),
            )
        except ImportError:
            logger.info(
                "ThreadedPdfPipelineOptions unavailable; falling back to PdfPipelineOptions."
            )
            pipeline_options = PdfPipelineOptions(**options_kwargs)

        if hasattr(pipeline_options, "document_timeout") and self.timeout_sec > 0:
            pipeline_options.document_timeout = self.timeout_sec

        format_option_kwargs: dict[str, Any] = {"pipeline_options": pipeline_options}
        if self.pdf_backend == "pypdfium2":
            try:
                from docling.backend.pypdfium2_backend import PyPdfiumDocumentBackend

                format_option_kwargs["backend"] = PyPdfiumDocumentBackend
            except ImportError:
                logger.warning(
                    "PyPdfiumDocumentBackend unavailable; falling back to default Docling backend."
                )

        converter = DocumentConverter(
            format_options={
                InputFormat.PDF: PdfFormatOption(**format_option_kwargs),
            }
        )
        if use_ocr:
            self._ocr_converter = converter
        else:
            self._converter = converter
        return converter

    def parse(self, pdf_path: Path, asset_output_dir: Path) -> ParsedDocument:
        import gc
        import inspect
        import logging

        use_ocr = self.do_ocr
        if not use_ocr and self.auto_ocr and detect_needs_ocr(pdf_path):
            logging.getLogger("paper2jp-worker").info(
                "Low embedded text density detected in %s; auto-enabling Docling OCR.",
                pdf_path.name,
            )
            use_ocr = True

        converter = self._get_converter(do_ocr=use_ocr)
        convert_kwargs: dict[str, Any] = {}
        try:
            sig = inspect.signature(converter.convert)
            if "max_num_pages" in sig.parameters and self.max_pages > 0:
                convert_kwargs["max_num_pages"] = self.max_pages
        except (TypeError, ValueError):
            pass

        result = converter.convert(str(pdf_path), **convert_kwargs)
        try:
            return convert_docling_document(result.document, asset_output_dir)
        finally:
            del result
            gc.collect()
            try:
                import torch

                if torch.cuda.is_available():
                    torch.cuda.empty_cache()
            except Exception:
                pass
