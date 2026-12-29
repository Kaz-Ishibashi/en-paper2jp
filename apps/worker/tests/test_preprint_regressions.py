from pathlib import Path
from types import SimpleNamespace

from PIL import Image

from paper2jp_worker.models import DocumentAsset, DocumentBlock
from paper2jp_worker.parser.docling_parser import convert_docling_document
from paper2jp_worker.pipeline.reference_detector import detect_sections_and_references
from paper2jp_worker.pipeline.reference_linker import link_asset_references
from paper2jp_worker.pipeline.text_cleanup import (
    is_running_header_or_footer,
    normalize_pdf_text,
)


def test_normalize_pdf_text_and_running_headers() -> None:
    assert normalize_pdf_text("Figure\u00a03\u2009shows\u200b results") == "Figure 3 shows results"
    assert is_running_header_or_footer("Page 1/25") is True
    assert is_running_header_or_footer("Page 4 of 12") is True
    assert is_running_header_or_footer("1. Introduction") is False


def test_post_references_tables_figures_and_supplementary_exit_references() -> None:
    blocks = [
        DocumentBlock(id="h1", order=0, kind="heading", level=1, page=1, source_en="References"),
        DocumentBlock(id="r1", order=1, kind="paragraph", page=1, source_en="1. Doe et al., 2024."),
        DocumentBlock(id="h2", order=2, kind="heading", level=1, page=2, source_en="Tables"),
        DocumentBlock(id="t1", order=3, kind="paragraph", page=2, source_en="Table footnote."),
        DocumentBlock(
            id="h3", order=4, kind="heading", level=1, page=3, source_en="Supplementary Files"
        ),
        DocumentBlock(id="s1", order=5, kind="paragraph", page=3, source_en="Download link."),
    ]
    sections, updated = detect_sections_and_references(blocks)
    assert sections[0].is_references is True
    assert updated[1].kind == "reference"
    assert updated[1].skip_translation is True
    assert updated[3].kind == "paragraph"
    assert updated[3].skip_translation is False
    assert updated[5].kind == "paragraph"
    assert updated[5].skip_translation is False


def test_reference_linker_handles_nbsp_suffixes_and_non_colliding_supp() -> None:
    blocks = [
        DocumentBlock(
            id="b1",
            order=0,
            kind="paragraph",
            page=4,
            source_en="See Figure\u00a03, Fig.\u00a04, Table 4A, and Table S1 for details.",
        ),
    ]
    assets = [
        DocumentAsset(
            id="tab_1",
            kind="table",
            label="Table 1",
            canonical_key="table:1",
            page=18,
            caption_en="Table 1.",
        ),
        DocumentAsset(
            id="tab_4a",
            kind="table",
            label="Table 4A",
            canonical_key="table:4a",
            page=21,
            caption_en="Table 4A.",
        ),
        DocumentAsset(
            id="fig_3",
            kind="figure",
            label="Fig. 3",
            canonical_key="figure:3",
            page=23,
            caption_en="Figure 3.",
        ),
        DocumentAsset(
            id="fig_4",
            kind="figure",
            label="Fig. 4",
            canonical_key="figure:4",
            page=24,
            caption_en="Figure 4.",
        ),
    ]
    linked_blocks, linked_assets = link_asset_references(blocks, assets)
    matched_ids = {m.asset_id for m in linked_blocks[0].mentions}
    assert matched_ids == {"fig_3", "fig_4", "tab_4a"}
    # Table S1 must NEVER collide with Table 1
    assert "tab_1" not in matched_ids
    by_id = {a.id: a for a in linked_assets}
    assert by_id["tab_1"].first_mention_block_id is None
    assert by_id["tab_4a"].first_mention_block_id == "b1"
    assert by_id["fig_3"].first_mention_block_id == "b1"
    assert by_id["fig_4"].first_mention_block_id == "b1"


def test_docling_converter_handles_logo_title_table_banner_stitch_and_crosspage_caption(
    tmp_path: Path,
) -> None:
    class PictureItem:
        label = "picture"

        def __init__(self, page_no: int, bbox: tuple[float, float, float, float], size, cap=""):
            self.prov = [
                SimpleNamespace(page_no=page_no, bbox=SimpleNamespace(as_tuple=lambda: bbox))
            ]
            self._size = size
            self._cap = cap

        def caption_text(self, _doc: object) -> str:
            return self._cap

        def get_image(self, _doc: object) -> Image.Image:
            return Image.new("RGB", self._size, color=(20, 83, 90))

    class SectionHeaderItem:
        label = "section_header"

        def __init__(self, page_no: int, text: str):
            self.prov = [SimpleNamespace(page_no=page_no)]
            self.text = text

    class TextItem:
        def __init__(self, page_no: int, text: str, label: str = "text"):
            self.prov = [SimpleNamespace(page_no=page_no)]
            self.text = text
            self.label = label

    class TableItem:
        label = "table"
        prov = [SimpleNamespace(page_no=21)]
        data = SimpleNamespace(
            grid=[
                [
                    SimpleNamespace(text="Table 4A. Low-level descriptors."),
                    SimpleNamespace(text="Table 4A. Low-level descriptors."),
                ],
                [SimpleNamespace(text="LLD"), SimpleNamespace(text="Description")],
                [SimpleNamespace(text="RMSenergy"), SimpleNamespace(text="Frame energy")],
            ]
        )

        def caption_text(self, _doc: object) -> str:
            return ""

    class FakeDoc:
        pages = {1: object(), 3: object(), 21: object(), 22: object(), 23: object(), 24: object()}

        def iterate_items(self):
            return [
                (PictureItem(1, (20, 740, 335, 789), (315, 49), ""), 1),  # decorative logo
                (SectionHeaderItem(1, "A Novel Preprint Title for Clinical Speech"), 1),
                (SectionHeaderItem(1, "Jane Doe"), 1),
                (TextItem(1, "University Hospital Department of Neurology"), 1),
                (SectionHeaderItem(3, "Abstract"), 1),
                (TextItem(3, "Abstract body text."), 1),
                (SectionHeaderItem(3, "Introduction"), 1),
                (TextItem(3, "See Fig. 1, Fig. 2, and Table 4A."), 1),
                (TableItem(), 1),
                (SectionHeaderItem(22, "Figures"), 1),
                (PictureItem(22, (30, 90, 300, 290), (200, 150), "Figure 1"), 1),
                (TextItem(22, "Figure 1", label="caption"), 2),
                (PictureItem(22, (310, 90, 580, 290), (200, 150), ""), 1),  # companion panel
                (TextItem(23, "Left and right ROC curves."), 1),
                (PictureItem(23, (30, 50, 580, 180), (400, 160), ""), 1),  # cross-page caption
                (TextItem(24, "Figure 2", label="caption"), 1),
                (TextItem(24, "Overview diagram."), 1),
            ]

    parsed = convert_docling_document(FakeDoc(), tmp_path / "assets")
    assert parsed.title_en == "A Novel Preprint Title for Clinical Speech"
    assert parsed.abstract_en == "Abstract body text."
    # Author header and affiliation before Abstract collapse into a single b_front block
    front_blocks = [b for b in parsed.blocks if b.id == "b_front"]
    assert len(front_blocks) == 1
    assert front_blocks[0].skip_translation is True
    assert "Jane Doe" in front_blocks[0].source_en
    assert "University Hospital Department of Neurology" in front_blocks[0].source_en
    # Author header before Abstract must NOT become a heading block
    headings = [b.source_en for b in parsed.blocks if b.kind == "heading"]
    assert headings == ["Introduction"]
    # 1 table + 2 figures (logo dropped, companion panel stitched into Fig. 1)
    assert len(parsed.assets) == 3
    tab = next(a for a in parsed.assets if a.kind == "table")
    assert tab.canonical_key == "table:4a"
    assert tab.table_headers_en == ["LLD", "Description"]
    assert tab.table_rows_en == [["RMSenergy", "Frame energy"]]
    figs = [a for a in parsed.assets if a.kind == "figure"]
    assert len(figs) == 2
    stitched = Image.open(tmp_path / "assets" / figs[0].image_path)
    assert stitched.width > 400
    assert "Left and right ROC curves." in figs[0].caption_en
    assert figs[1].canonical_key == "figure:2"
    assert "Overview diagram." in figs[1].caption_en


def test_runner_deduplicates_repeated_table_cells(tmp_path: Path) -> None:
    import threading

    from paper2jp_worker.parser import ParsedDocument
    from paper2jp_worker.pipeline.runner import run_paper_pipeline

    class StubParser:
        def parse(self, _pdf_path: Path, _asset_dir: Path) -> ParsedDocument:
            return ParsedDocument(
                title_en="Dedup Test",
                abstract_en="",
                page_count=1,
                parser_backend="stub",
                blocks=[
                    DocumentBlock(
                        id="b_1", order=0, kind="paragraph", page=1, source_en="Hello world."
                    )
                ],
                assets=[
                    DocumentAsset(
                        id="tab_1",
                        kind="table",
                        label="Table 1",
                        canonical_key="table:1",
                        page=1,
                        caption_en="Table 1.",
                        table_headers_en=["FTD & ALS", "FTD & ALS", "FTD & ALS"],
                        table_rows_en=[["Method", "0.85", "Sen for each disease"]],
                    ),
                    DocumentAsset(
                        id="tab_2",
                        kind="table",
                        label="Table 2",
                        canonical_key="table:2",
                        page=1,
                        caption_en="Table 2.",
                        table_headers_en=["FTD & ALS", "Sen for each disease"],
                        table_rows_en=[["Method", "0.90"]],
                    ),
                ],
            )

    lock = threading.Lock()
    calls: list[str] = []

    class CountingTranslator:
        backend_name = "counting"
        model_name = "counting-mock"

        def translate(self, text: str, **kwargs) -> str:
            with lock:
                calls.append(text)
            return f"JA:{text}"

    pdf_file = tmp_path / "dummy.pdf"
    pdf_file.write_bytes(b"%PDF-1.4\n%%EOF\n")

    ir = run_paper_pipeline(
        paper_id="dedup-test",
        pdf_path=pdf_file,
        asset_output_dir=tmp_path / "assets",
        parser=StubParser(),
        translator=CountingTranslator(),
        translation_style="plain",
        glossary=[],
        translation_concurrency=3,
    )

    # "FTD & ALS" appears 4 times, "Sen for each disease" twice, "Method" twice -> each called ONCE!
    assert calls.count("FTD & ALS") == 1
    assert calls.count("Sen for each disease") == 1
    assert calls.count("Method") == 1
    assert ir.assets[0].table_headers_ja == [
        "JA:FTD & ALS",
        "JA:FTD & ALS",
        "JA:FTD & ALS",
    ]
    assert ir.assets[1].table_headers_ja == ["JA:FTD & ALS", "JA:Sen for each disease"]
