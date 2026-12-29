from __future__ import annotations

import io
import re
from pathlib import Path

from PIL import Image, ImageDraw
from pypdf import PdfReader

from paper2jp_worker.models import DocumentAsset, DocumentBlock
from paper2jp_worker.parser import ParsedDocument
from paper2jp_worker.pipeline.text_cleanup import (
    is_running_header_or_footer,
    normalize_pdf_text,
)

HEADING_RE = re.compile(
    r"^(?:(\d+(?:\.\d+)*)\.?\s+[A-Z][^\n]{1,90}"
    r"|Abstract|Introduction|Methods?|Results?|Discussion|Conclusion[s]?"
    r"|Statistical Analysis|Declarations|Data availability|Code availability"
    r"|Acknowledgements?|Author contributions|Competing interests"
    r"|References|Bibliography|Works Cited|Tables?|Figures?"
    r"|Supplementary(?:\s+Files|\s+Materials|\s+Information)?|Appendix.*)$",
    re.IGNORECASE,
)
FIG_CAPTION_RE = re.compile(
    r"^\s*(?:Supplementary\s+)?(?:Fig(?:ure|\.)?)\s*(S?\d+[a-zA-Z]?)\s*(?:[:.]\s*(.+)|\s*$)",
    re.IGNORECASE,
)
TAB_CAPTION_RE = re.compile(
    r"^\s*(?:Supplementary\s+)?(?:Tab(?:le|\.)?)\s*(S?\d+[a-zA-Z]?)\s*[:.]\s*(.*)",
    re.IGNORECASE,
)
DISPLAY_MATH_RE = re.compile(r"^\s*\$\$(.+)\$\$\s*$", re.DOTALL)
CONTAINER_HEADING_RE = re.compile(r"^(tables?|figures?)$", re.IGNORECASE)
AFFILIATION_HINT_RE = re.compile(
    r"(university|hospital|institute|department|school of|faculty of"
    r"|graduate school|keywords:|doi:|posted date:)",
    re.IGNORECASE,
)


def _create_fallback_figure_png(output_path: Path, label: str, caption: str) -> None:
    img = Image.new("RGB", (760, 280), color=(248, 247, 244))
    draw = ImageDraw.Draw(img)
    draw.rectangle([16, 16, 744, 264], outline=(20, 83, 90), width=3)
    draw.rectangle([48, 72, 220, 200], fill=(230, 240, 241), outline=(20, 83, 90), width=2)
    draw.rectangle([290, 72, 470, 200], fill=(248, 239, 226), outline=(154, 91, 19), width=2)
    draw.rectangle([540, 72, 710, 200], fill=(230, 240, 241), outline=(20, 83, 90), width=2)
    draw.line([220, 136, 290, 136], fill=(28, 25, 23), width=3)
    draw.line([470, 136, 540, 136], fill=(28, 25, 23), width=3)
    draw.text((34, 30), f"{label} (lightweight parser placeholder image)", fill=(20, 83, 90))
    draw.text((34, 230), caption[:95], fill=(87, 83, 78))
    img.save(output_path, format="PNG")


def _extract_valid_page_images(
    reader: PdfReader,
    asset_output_dir: Path,
) -> list[tuple[int, str]]:
    """Extract non-decorative embedded PDF images as PNG files."""
    saved: list[tuple[int, str]] = []
    counter = 0
    for page_idx, page in enumerate(reader.pages, start=1):
        try:
            page_imgs = list(page.images)
        except Exception:
            continue
        for img_file in page_imgs:
            try:
                pil_img = Image.open(io.BytesIO(img_file.data)).convert("RGB")
            except Exception:
                continue
            w, h = pil_img.size
            if w < 120 or h < 120:
                continue
            if page_idx <= 2 and w / max(h, 1) > 4.0:
                continue
            counter += 1
            fname = f"embedded_fig_{counter}.png"
            pil_img.save(asset_output_dir / fname, format="PNG")
            saved.append((page_idx, fname))
    return saved


def _parse_simple_table_lines(lines: list[str]) -> tuple[list[str], list[list[str]]]:
    """Best-effort row splitting for tables extracted as plain text by pypdf."""
    raw_cleaned = [ln.strip() for ln in lines if ln.strip()]
    if not raw_cleaned:
        return [], []
    rows = [
        [normalize_pdf_text(cell) for cell in re.split(r"\s{2,}|\t|\|", ln) if cell.strip()]
        for ln in raw_cleaned
    ]
    rows = [r for r in rows if r]
    if not rows:
        return [], []
    max_cols = max((len(r) for r in rows), default=1)
    if max_cols == 1:
        return ["Extracted content"], [[r[0]] for r in rows[:25]]
    padded = [r + [""] * (max_cols - len(r)) for r in rows]
    return padded[0], padded[1:]


class LightweightPdfParser:
    """Fast pure-Python PDF parser for GPU-less development and CI verification."""

    def parse(self, pdf_path: Path, asset_output_dir: Path) -> ParsedDocument:
        asset_output_dir.mkdir(parents=True, exist_ok=True)
        reader = PdfReader(str(pdf_path))
        page_count = max(1, len(reader.pages))

        all_images = _extract_valid_page_images(reader, asset_output_dir)
        img_cursor = 0

        # Collect cleaned lines across pages while keeping page numbers
        page_lines: list[tuple[int, str]] = []
        for page_idx, page in enumerate(reader.pages, start=1):
            raw_text = page.extract_text() or ""
            for raw_line in raw_text.splitlines():
                norm = normalize_pdf_text(raw_line)
                if not norm or is_running_header_or_footer(norm):
                    continue
                page_lines.append((page_idx, norm))

        # Detect multi-line title at the top of page 1 before author/affiliation block
        title_parts: list[str] = []
        start_idx = 0
        for i, (pg, ln) in enumerate(page_lines):
            if pg != 1:
                break
            if not title_parts:
                title_parts.append(ln)
                start_idx = i + 1
                continue
            # Stop collecting title lines once we hit a heading, short author line, or affiliation
            words = ln.split()
            if (
                HEADING_RE.match(ln)
                or AFFILIATION_HINT_RE.search(ln)
                or len(" ".join(title_parts)) > 180
                or (
                    len(words) <= 3
                    and ln[0].isupper()
                    and title_parts[-1][-1:].islower()
                    and not ln.endswith((".", "speech", "learning", "model", "data"))
                )
            ):
                break
            # Heuristic: single-line title followed immediately by capitalized 2-word author name
            if (
                len(words) == 2
                and all(w[:1].isupper() and w[1:].islower() for w in words)
                and i + 1 < len(page_lines)
                and AFFILIATION_HINT_RE.search(page_lines[i + 1][1])
            ):
                break
            title_parts.append(ln)
            start_idx = i + 1

        title_en = " ".join(title_parts).strip() or pdf_path.stem

        blocks: list[DocumentBlock] = []
        assets: list[DocumentAsset] = []
        abstract_en = ""
        in_abstract = False
        in_tables_section = False
        in_figures_section = False
        last_block_id: str | None = None
        fig_count = 0
        tab_count = 0

        idx = start_idx
        buf: list[str] = []
        buf_page = 1

        def flush_buf() -> None:
            nonlocal last_block_id, abstract_en
            if not buf:
                return
            joined = normalize_pdf_text(" ".join(buf))
            page_no = buf_page
            buf.clear()
            if not joined:
                return
            if in_abstract:
                abstract_en = f"{abstract_en} {joined}".strip() if abstract_en else joined
                return
            block_id = f"b_{len(blocks) + 1:04d}"
            blocks.append(
                DocumentBlock(
                    id=block_id,
                    order=len(blocks),
                    kind="paragraph",
                    page=page_no,
                    source_en=joined,
                )
            )
            last_block_id = block_id

        while idx < len(page_lines):
            pg, line = page_lines[idx]

            fig_match = FIG_CAPTION_RE.match(line)
            if fig_match and (in_figures_section or ":" in line or line.rstrip().endswith(".")):
                flush_buf()
                num = fig_match.group(1)
                cap_rest = (fig_match.group(2) or "").strip()
                cap_parts = [line]
                idx += 1
                if not cap_rest:
                    # Collect description lines following bare "Figure N" (allowing page break)
                    while idx < len(page_lines) and len(cap_parts) < 4:
                        nxt_pg, nxt_ln = page_lines[idx]
                        if nxt_pg > pg + 1:
                            break
                        if (
                            FIG_CAPTION_RE.match(nxt_ln)
                            or TAB_CAPTION_RE.match(nxt_ln)
                            or (len(nxt_ln) <= 60 and HEADING_RE.match(nxt_ln))
                        ):
                            break
                        cap_parts.append(nxt_ln)
                        idx += 1
                caption = normalize_pdf_text(" ".join(cap_parts))
                fig_count += 1
                img_name: str | None = None
                if img_cursor < len(all_images):
                    img_name = all_images[img_cursor][1]
                    img_cursor += 1
                else:
                    img_name = f"fig_{fig_count}.png"
                    _create_fallback_figure_png(asset_output_dir / img_name, f"Fig. {num}", caption)
                assets.append(
                    DocumentAsset(
                        id=f"fig_{fig_count}",
                        kind="figure",
                        label=f"Fig. {num}",
                        canonical_key=f"figure:{num.lower()}",
                        original_after_block_id=last_block_id,
                        page=pg,
                        caption_en=caption,
                        image_path=img_name,
                    )
                )
                continue

            tab_match = TAB_CAPTION_RE.match(line)
            if tab_match and (in_tables_section or not line.lower().startswith("table 2 presents")):
                flush_buf()
                num = tab_match.group(1)
                cap = line
                idx += 1
                raw_rows: list[str] = []
                while idx < len(page_lines):
                    nxt_pg, nxt_ln = page_lines[idx]
                    if nxt_pg > pg + 1:
                        break
                    if (
                        TAB_CAPTION_RE.match(nxt_ln)
                        or FIG_CAPTION_RE.match(nxt_ln)
                        or (CONTAINER_HEADING_RE.match(nxt_ln))
                        or (len(nxt_ln) <= 45 and HEADING_RE.match(nxt_ln))
                    ):
                        break
                    raw_rows.append(nxt_ln)
                    idx += 1
                    if len(raw_rows) >= 35:
                        break
                headers, rows = _parse_simple_table_lines(raw_rows)
                tab_count += 1
                assets.append(
                    DocumentAsset(
                        id=f"tab_{tab_count}",
                        kind="table",
                        label=f"Table {num}",
                        canonical_key=f"table:{num.lower()}",
                        original_after_block_id=last_block_id,
                        page=pg,
                        caption_en=cap,
                        table_headers_en=headers,
                        table_rows_en=rows,
                    )
                )
                continue

            math_match = DISPLAY_MATH_RE.match(line)
            if math_match:
                flush_buf()
                block_id = f"b_{len(blocks) + 1:04d}"
                latex = math_match.group(1).strip()
                blocks.append(
                    DocumentBlock(
                        id=block_id,
                        order=len(blocks),
                        kind="formula",
                        page=pg,
                        source_en=latex,
                        latex=latex,
                        skip_translation=True,
                    )
                )
                last_block_id = block_id
                idx += 1
                continue

            if len(line) <= 85 and not line.endswith(".") and HEADING_RE.match(line):
                flush_buf()
                if re.match(r"^(?:\d+\.?\s*)?abstract$", line, re.IGNORECASE):
                    in_abstract = True
                    in_tables_section = False
                    in_figures_section = False
                    idx += 1
                    continue
                if re.match(r"^tables?$", line, re.IGNORECASE):
                    in_abstract = False
                    in_tables_section = True
                    in_figures_section = False
                    idx += 1
                    continue
                if re.match(r"^figures?$", line, re.IGNORECASE):
                    in_abstract = False
                    in_tables_section = False
                    in_figures_section = True
                    idx += 1
                    continue

                in_abstract = False
                in_tables_section = False
                in_figures_section = False
                depth = 2 if re.match(r"^\d+\.\d+", line) else 1
                block_id = f"b_{len(blocks) + 1:04d}"
                blocks.append(
                    DocumentBlock(
                        id=block_id,
                        order=len(blocks),
                        kind="heading",
                        level=depth,
                        page=pg,
                        source_en=line,
                    )
                )
                last_block_id = block_id
                idx += 1
                continue

            if re.match(r"^(?:\[\d+\]|\d+\.)\s+[A-Z]", line) and not buf:
                buf_page = pg
                buf.append(line)
                flush_buf()
                idx += 1
                continue

            if not buf:
                buf_page = pg
            elif pg != buf_page and len(" ".join(buf)) > 200:
                flush_buf()
                buf_page = pg

            buf.append(line)
            if line.endswith((".", "!", "?")) and len(" ".join(buf).split()) >= 110:
                flush_buf()
            idx += 1

        flush_buf()

        return ParsedDocument(
            title_en=title_en,
            abstract_en=abstract_en,
            page_count=page_count,
            parser_backend="lightweight",
            blocks=blocks,
            assets=assets,
        )
