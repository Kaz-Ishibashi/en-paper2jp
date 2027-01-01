import json
from pathlib import Path

import jsonschema
from reportlab.lib.pagesizes import letter
from reportlab.pdfgen import canvas

from paper2jp_worker.models import GlossaryTerm
from paper2jp_worker.parser.lightweight_parser import LightweightPdfParser
from paper2jp_worker.pipeline.runner import run_paper_pipeline
from paper2jp_worker.translator.mock_translator import MockTranslator


def _generate_sample_pdf(path: Path) -> None:
    c = canvas.Canvas(str(path), pagesize=letter)
    y = 740
    lines = [
        "Efficient Self-Attention for Clinical Diagnostics",
        "",
        "Abstract",
        (
            "We propose a compact self-attention architecture achieving "
            "high generalization with low latency."
        ),
        "",
        "1. Introduction",
        (
            "Modern clinical trials require reliable models. "
            "As illustrated in Fig. 1, our pipeline restructures documents."
        ),
        "Moreover, Table 1 compares our baseline and proposed method using p-value evaluation.",
        "The scaling rule satisfies $E = mc^2$ across all regimes.",
        "",
        "$$L(\\theta) = -\\sum_i y_i \\log p_i$$",
        "",
        "2. Results",
        (
            "Our randomized controlled trial shows strong performance. "
            "Again see Fig. 1 for the diagram."
        ),
        "",
        "Fig. 1: Architecture overview of the proposed clinical diagnostic pipeline.",
        "",
        "Table 1: Quantitative comparison between baseline and proposed method.",
        "Method | Accuracy (%) | p-value",
        "Baseline | 84.2 ± 1.5 | 0.042",
        "Proposed | 93.8 ± 0.7 | < 0.001",
        "",
        "References",
        "[1] Vaswani et al., Attention Is All You Need, NeurIPS 2017.",
        "[2] IBM Research, Docling Technical Report, 2024.",
    ]
    for line in lines:
        c.drawString(54, y, line)
        y -= 24
    c.save()


def test_full_pipeline_validates_against_canonical_json_schema(tmp_path: Path) -> None:
    pdf_path = tmp_path / "sample.pdf"
    _generate_sample_pdf(pdf_path)

    asset_dir = tmp_path / "assets"
    doc_ir = run_paper_pipeline(
        paper_id="paper-test-001",
        pdf_path=pdf_path,
        asset_output_dir=asset_dir,
        parser=LightweightPdfParser(),
        translator=MockTranslator(),
        translation_style="plain",
        glossary=[
            GlossaryTerm(source="self-attention", target="自己注意機構"),
            GlossaryTerm(source="randomized controlled trial", target="ランダム化比較試験"),
        ],
    )

    payload = doc_ir.model_dump(mode="json")
    schema_path = (
        Path(__file__).resolve().parents[3] / "packages" / "schema" / "document_ir.v1.json"
    )
    schema = json.loads(schema_path.read_text(encoding="utf-8"))
    jsonschema.validate(instance=payload, schema=schema)

    assert doc_ir.metadata.title_en == "Efficient Self-Attention for Clinical Diagnostics"
    assert "自己注意機構" in doc_ir.metadata.title_ja
    assert any(b.kind == "formula" for b in doc_ir.blocks)
    assert any(b.kind == "reference" and b.skip_translation for b in doc_ir.blocks)
    assert any("ランダム化比較試験" in b.target_ja for b in doc_ir.blocks)
    assert any("$E = mc^2$" in b.target_ja for b in doc_ir.blocks)

    fig_asset = next(a for a in doc_ir.assets if a.kind == "figure")
    assert fig_asset.first_mention_block_id is not None
    assert fig_asset.image_path is not None
    assert (asset_dir / fig_asset.image_path).exists()

    tab_asset = next(a for a in doc_ir.assets if a.kind == "table")
    assert tab_asset.first_mention_block_id is not None
    # Pure numeric cell stays unchanged
    assert tab_asset.table_rows_ja[0][1] == "84.2 ± 1.5"
