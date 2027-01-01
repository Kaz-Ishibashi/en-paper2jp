from pathlib import Path
from types import SimpleNamespace

from PIL import Image

from paper2jp_worker.models import DocumentAsset, DocumentBlock
from paper2jp_worker.parser.docling_parser import convert_docling_document
from paper2jp_worker.pipeline.chunker import chunk_long_blocks, split_into_sentences
from paper2jp_worker.pipeline.math_protector import (
    is_numeric_only_cell,
    protect_math,
    restore_math,
)
from paper2jp_worker.pipeline.reference_detector import detect_sections_and_references
from paper2jp_worker.pipeline.reference_linker import link_asset_references


def test_sentence_splitter_keeps_abbreviations() -> None:
    text = (
        "As shown in Fig. 1, Vaswani et al. introduced attention (e.g., scaled dot-product). "
        "This improves accuracy vs. RNNs. See Eq. 2 for details."
    )
    sents = split_into_sentences(text)
    assert len(sents) == 3
    assert sents[0].startswith("As shown in Fig. 1, Vaswani et al.")


def test_chunk_long_blocks_splits_long_paragraph() -> None:
    long_text = " ".join(
        f"Sentence number {i} evaluates model quality clearly." for i in range(1, 8)
    )
    blocks = [DocumentBlock(id="b_1", order=0, kind="paragraph", page=1, source_en=long_text)]
    chunked = chunk_long_blocks(blocks, max_words=50, max_sentences=3)
    assert len(chunked) >= 3
    assert chunked[0].id == "b_1_p1"
    assert [b.order for b in chunked] == list(range(len(chunked)))


def test_math_protector_roundtrip_and_fallbacks() -> None:
    src = r"Energy obeys $E = mc^2$ and $$\sum_{i=1}^n x_i = 1$$."
    protected, tokens = protect_math(src)
    assert '<code data-math="0">M_0</code>' in protected
    assert '<code data-math="1">M_1</code>' in protected
    # Simulate exact preservation and simplified fallback
    simulated_ja = 'エネルギーは <code data-math="0">M_0</code> と M_1 に従う。'
    restored = restore_math(simulated_ja, tokens)
    assert "$E = mc^2$" in restored
    assert r"$$\sum_{i=1}^n x_i = 1$$" in restored


def test_is_numeric_only_cell() -> None:
    assert is_numeric_only_cell("94.2 ± 1.3") is True
    assert is_numeric_only_cell("p < 0.001") is True
    assert is_numeric_only_cell("N = 120") is True
    assert is_numeric_only_cell("Proposed Method") is False
    assert is_numeric_only_cell("Overall survival (months)") is False


def test_reference_detector_skips_references_only() -> None:
    blocks = [
        DocumentBlock(
            id="h1", order=0, kind="heading", level=1, page=1, source_en="1. Introduction"
        ),
        DocumentBlock(id="p1", order=1, kind="paragraph", page=1, source_en="Body text."),
        DocumentBlock(id="h2", order=2, kind="heading", level=1, page=2, source_en="References"),
        DocumentBlock(
            id="r1", order=3, kind="paragraph", page=2, source_en="[1] Doe et al., 2024."
        ),
        DocumentBlock(id="h3", order=4, kind="heading", level=1, page=3, source_en="Appendix A"),
        DocumentBlock(id="a1", order=5, kind="paragraph", page=3, source_en="Extra details."),
    ]
    sections, updated = detect_sections_and_references(blocks)
    assert len(sections) == 3
    assert sections[1].is_references is True
    assert updated[1].skip_translation is False
    assert updated[3].kind == "reference"
    assert updated[3].skip_translation is True
    assert updated[5].kind == "paragraph"
    assert updated[5].skip_translation is False


def test_reference_linker_sets_first_mention_block() -> None:
    blocks = [
        DocumentBlock(
            id="b1",
            order=0,
            kind="paragraph",
            page=1,
            source_en="Overview is shown in Fig. 1 and metrics appear in Table 2.",
        ),
        DocumentBlock(
            id="b2",
            order=1,
            kind="paragraph",
            page=2,
            source_en="Again, Figure 1 highlights the main bottleneck.",
        ),
    ]
    assets = [
        DocumentAsset(
            id="fig_1",
            kind="figure",
            label="Fig. 1",
            canonical_key="figure:1",
            original_after_block_id="b2",
            page=2,
            caption_en="Fig. 1: System diagram.",
        ),
        DocumentAsset(
            id="tab_2",
            kind="table",
            label="Table 2",
            canonical_key="table:2",
            original_after_block_id="b2",
            page=2,
            caption_en="Table 2: Scores.",
        ),
    ]
    linked_blocks, linked_assets = link_asset_references(blocks, assets)
    assert len(linked_blocks[0].mentions) == 2
    assert len(linked_blocks[1].mentions) == 1
    assert linked_assets[0].first_mention_block_id == "b1"
    assert linked_assets[1].first_mention_block_id == "b1"


def test_convert_docling_document_mapping(tmp_path: Path) -> None:
    class TitleItem:
        label = "title"
        text = "Sample Docling Title"
        prov = [SimpleNamespace(page_no=1)]

    class SectionHeaderItem:
        label = "section_header"
        text = "1. Methods"
        prov = [SimpleNamespace(page_no=1)]

    class TextItem:
        label = "text"
        text = "We depict our workflow in Fig. 1."
        prov = [SimpleNamespace(page_no=1)]

    class FormulaItem:
        label = "formula"
        text = "f(x) = x^2"
        prov = [SimpleNamespace(page_no=1)]

    class PictureItem:
        label = "picture"
        prov = [SimpleNamespace(page_no=1)]

        def caption_text(self, _doc: object) -> str:
            return "Figure 1: Workflow overview."

        def get_image(self, _doc: object) -> Image.Image:
            return Image.new("RGB", (64, 48), color=(20, 83, 90))

    class TableItem:
        label = "table"
        prov = [SimpleNamespace(page_no=2)]
        data = SimpleNamespace(
            grid=[
                [SimpleNamespace(text="Model"), SimpleNamespace(text="F1")],
                [SimpleNamespace(text="Ours"), SimpleNamespace(text="0.92")],
            ]
        )

        def caption_text(self, _doc: object) -> str:
            return "Table 1: Benchmark results."

    class FakeDoc:
        pages = {1: object(), 2: object()}

        def iterate_items(self):
            return [
                (TitleItem(), 0),
                (SectionHeaderItem(), 1),
                (TextItem(), 1),
                (FormulaItem(), 1),
                (PictureItem(), 1),
                (TableItem(), 1),
            ]

    parsed = convert_docling_document(FakeDoc(), tmp_path / "assets")
    assert parsed.title_en == "Sample Docling Title"
    assert parsed.page_count == 2
    assert len(parsed.blocks) == 3
    assert parsed.blocks[2].kind == "formula"
    assert len(parsed.assets) == 2
    assert parsed.assets[0].canonical_key == "figure:1"
    assert (tmp_path / "assets" / "fig_1.png").exists()
    assert parsed.assets[1].table_headers_en == ["Model", "F1"]
    assert parsed.assets[1].table_rows_en == [["Ours", "0.92"]]
