from __future__ import annotations

import json
import os
import sys
import types
from pathlib import Path
from typing import Any

import jsonschema
import psycopg
import pytest
from PIL import Image
from reportlab.lib.pagesizes import letter
from reportlab.pdfgen import canvas

from paper2jp_worker.db import (
    JobCancelledError,
    build_paper_search_text,
    clear_translation_memory,
    load_translation_memory,
    save_translation_memory_batch,
)
from paper2jp_worker.models import (
    DocumentAsset,
    DocumentBlock,
    DocumentIR,
    DocumentMetadata,
    DocumentSection,
    GlossaryTerm,
)
from paper2jp_worker.parser.docling_parser import (
    DoclingPdfParser,
    _looks_garbled_formula,
    convert_docling_document,
    detect_needs_ocr,
)
from paper2jp_worker.pipeline.runner import translate_document_ir


class _FakeProv:
    def __init__(self, page_no: int) -> None:
        self.page_no = page_no
        self.bbox = None


class _FakeFormulaItem:
    def __init__(self, text: str, page_no: int, img: Image.Image | None = None) -> None:
        self.label = "formula"
        self.text = text
        self.prov = [_FakeProv(page_no)]
        self._img = img

    def get_image(self, _doc: Any) -> Image.Image | None:
        return self._img


class _FakeTextItem:
    def __init__(self, label: str, text: str, page_no: int) -> None:
        self.label = label
        self.text = text
        self.prov = [_FakeProv(page_no)]


class _FakeDoc:
    def __init__(self, items: list[tuple[Any, int]]) -> None:
        self._items = items
        self.pages = {1: object()}

    def iterate_items(self) -> list[tuple[Any, int]]:
        return self._items


def test_formula_crop_fallback_when_empty_or_garbled(tmp_path: Path) -> None:
    assert _looks_garbled_formula("") is True
    assert _looks_garbled_formula("<!-- formula-not-decoded -->") is True
    assert _looks_garbled_formula("a + \ufffdb") is True
    assert _looks_garbled_formula("a + \ue001") is True
    assert _looks_garbled_formula("E = mc^2") is False
    assert _looks_garbled_formula(r"\alpha + \beta = 1") is False

    img1 = Image.new("RGB", (120, 40), color=(255, 255, 255))
    img2 = Image.new("RGB", (140, 42), color=(240, 240, 240))
    doc = _FakeDoc(
        [
            (_FakeTextItem("title", "Formula Crop Test Paper", 1), 0),
            (_FakeFormulaItem("", 1, img=img1), 0),
            (_FakeFormulaItem("x + \ufffd", 1, img=img2), 0),
            (_FakeFormulaItem(r"E = mc^2", 1, img=None), 0),
            (_FakeFormulaItem("", 1, img=None), 0),
        ]
    )

    parsed = convert_docling_document(doc, tmp_path)
    formulas = [b for b in parsed.blocks if b.kind == "formula"]
    assert len(formulas) == 3

    assert formulas[0].image_path == "formula_1.png"
    assert formulas[0].latex is None
    assert (tmp_path / "formula_1.png").exists()

    assert formulas[1].image_path == "formula_2.png"
    assert formulas[1].latex is None
    assert (tmp_path / "formula_2.png").exists()

    assert formulas[2].image_path is None
    assert formulas[2].latex == r"E = mc^2"

    doc_ir = DocumentIR(
        schema_version="1.0",
        paper_id="p-formula",
        metadata=DocumentMetadata(title_en=parsed.title_en, page_count=parsed.page_count),
        sections=[],
        blocks=parsed.blocks,
        assets=parsed.assets,
    )
    schema_path = (
        Path(__file__).resolve().parents[3] / "packages" / "schema" / "document_ir.v1.json"
    )
    schema = json.loads(schema_path.read_text(encoding="utf-8"))
    jsonschema.validate(instance=doc_ir.model_dump(mode="json"), schema=schema)


def test_detect_needs_ocr_and_auto_ocr_converter_switch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    text_pdf = tmp_path / "text.pdf"
    c = canvas.Canvas(str(text_pdf), pagesize=letter)
    c.drawString(54, 720, "This is a native digital research paper with plenty of embedded text.")
    c.drawString(54, 696, "It contains far more than sixty non-whitespace characters per page.")
    c.save()

    scanned_pdf = tmp_path / "scanned.pdf"
    c2 = canvas.Canvas(str(scanned_pdf), pagesize=letter)
    c2.rect(50, 50, 200, 200)  # Graphics only, no embedded text
    c2.save()

    assert detect_needs_ocr(text_pdf) is False
    assert detect_needs_ocr(scanned_pdf) is True

    seen_ocr_flags: list[bool] = []
    docling_pkg = types.ModuleType("docling")
    datamodel_pkg = types.ModuleType("docling.datamodel")
    accel_mod = types.ModuleType("docling.datamodel.accelerator_options")
    accel_mod.AcceleratorOptions = lambda **kw: kw  # type: ignore[attr-defined]
    base_mod = types.ModuleType("docling.datamodel.base_models")

    class FakeInputFormat:
        PDF = "pdf"

    base_mod.InputFormat = FakeInputFormat  # type: ignore[attr-defined]
    pipe_mod = types.ModuleType("docling.datamodel.pipeline_options")

    class FakeTableFormerMode:
        FAST = "fast"
        ACCURATE = "accurate"

    class FakePdfPipelineOptions:
        def __init__(self, **kw: Any) -> None:
            self.kw = kw
            seen_ocr_flags.append(bool(kw.get("do_ocr")))

    pipe_mod.TableFormerMode = FakeTableFormerMode  # type: ignore[attr-defined]
    pipe_mod.TableStructureOptions = lambda **kw: kw  # type: ignore[attr-defined]
    pipe_mod.PdfPipelineOptions = FakePdfPipelineOptions  # type: ignore[attr-defined]
    conv_mod = types.ModuleType("docling.document_converter")

    class FakeResult:
        document = _FakeDoc([(_FakeTextItem("title", "OCR Switch Paper", 1), 0)])

    class FakeDocumentConverter:
        def __init__(self, **_kw: Any) -> None:
            pass

        def convert(self, _path: str) -> FakeResult:
            return FakeResult()

    conv_mod.PdfFormatOption = lambda **kw: kw  # type: ignore[attr-defined]
    conv_mod.DocumentConverter = FakeDocumentConverter  # type: ignore[attr-defined]

    for name, obj in {
        "docling": docling_pkg,
        "docling.datamodel": datamodel_pkg,
        "docling.datamodel.accelerator_options": accel_mod,
        "docling.datamodel.base_models": base_mod,
        "docling.datamodel.pipeline_options": pipe_mod,
        "docling.document_converter": conv_mod,
    }.items():
        monkeypatch.setitem(sys.modules, name, obj)

    parser = DoclingPdfParser(device="cpu", do_ocr=False, auto_ocr=True)
    parser.parse(text_pdf, tmp_path / "assets1")
    parser.parse(scanned_pdf, tmp_path / "assets2")
    assert seen_ocr_flags == [False, True]


def test_translation_memory_mid_run_resume_and_glossary_invalidation() -> None:
    doc_ir = DocumentIR(
        schema_version="1.0",
        paper_id="p-tm",
        metadata=DocumentMetadata(
            title_en="Memory Title",
            abstract_en="Memory abstract.",
            page_count=1,
            parser_backend="lightweight",
            translator_backend="fake",
            translation_model="fake-v1",
            translation_style="plain",
        ),
        sections=[
            DocumentSection(
                id="sec_1",
                level=1,
                title_en="1. Intro",
                block_id="h_1",
                is_references=False,
            )
        ],
        blocks=[
            DocumentBlock(
                id="h_1",
                order=0,
                kind="heading",
                level=1,
                section_id="sec_1",
                page=1,
                source_en="1. Intro",
            ),
            DocumentBlock(
                id="b_1",
                order=1,
                kind="paragraph",
                section_id="sec_1",
                page=1,
                source_en="First paragraph about latency.",
            ),
            DocumentBlock(
                id="b_2",
                order=2,
                kind="paragraph",
                section_id="sec_1",
                page=1,
                source_en="Second paragraph with no special term.",
            ),
        ],
        assets=[],
    )

    persisted: dict[tuple[str, str], str] = {}

    def save_cb(entries: list[tuple[str, str, str, str]]) -> None:
        for u_hash, g_hash, _src, tgt in entries:
            persisted[(u_hash, g_hash)] = tgt

    class FailingTranslator:
        backend_name = "fake"
        model_name = "fake-v1"

        def __init__(self) -> None:
            self.calls: list[str] = []

        def translate(
            self,
            text: str,
            *,
            style: str = "plain",
            context: str | None = None,
            history: list[tuple[str, str]] | None = None,
            glossary: list[GlossaryTerm] | None = None,
        ) -> str:
            self.calls.append(text)
            if "Second paragraph" in text:
                raise RuntimeError("transient outage")
            return f"JA[{text}]"

    # Attempt 1 fails on b_2, after persisting title, abstract, h_1, and b_1
    with pytest.raises(RuntimeError, match="transient outage"):
        translate_document_ir(
            doc_ir=doc_ir,
            translator=FailingTranslator(),
            translation_style="plain",
            glossary=[],
            translation_concurrency=1,
            tm_save_cb=save_cb,
        )
    assert len(persisted) >= 3

    class RecordingTranslator:
        backend_name = "fake"
        model_name = "fake-v1"

        def __init__(self) -> None:
            self.calls: list[tuple[str, list[tuple[str, str]] | None]] = []

        def translate(
            self,
            text: str,
            *,
            style: str = "plain",
            context: str | None = None,
            history: list[tuple[str, str]] | None = None,
            glossary: list[GlossaryTerm] | None = None,
        ) -> str:
            self.calls.append((text, history))
            return f"JA[{text}]"

    # Attempt 2 resumes: only b_2 should hit the translator, WITH b_1 in history
    resume_tx = RecordingTranslator()
    resumed = translate_document_ir(
        doc_ir=doc_ir,
        translator=resume_tx,
        translation_style="plain",
        glossary=[],
        translation_concurrency=1,
        translation_memory=dict(persisted),
        tm_save_cb=save_cb,
    )
    assert [c[0] for c in resume_tx.calls] == ["Second paragraph with no special term."]
    assert resume_tx.calls[0][1] == [
        ("First paragraph about latency.", "JA[First paragraph about latency.]")
    ]
    assert resumed.blocks[2].target_ja == "JA[Second paragraph with no special term.]"

    # Adding a glossary term matching ONLY b_1 invalidates ONLY b_1
    glossary_tx = RecordingTranslator()
    translate_document_ir(
        doc_ir=doc_ir,
        translator=glossary_tx,
        translation_style="plain",
        glossary=[GlossaryTerm(source="latency", target="レイテンシ")],
        translation_concurrency=1,
        translation_memory=dict(persisted),
    )
    assert [c[0] for c in glossary_tx.calls] == ["First paragraph about latency."]


def test_build_paper_search_text() -> None:
    doc = DocumentIR(
        schema_version="1.0",
        paper_id="p-search",
        metadata=DocumentMetadata(
            title_en="Alpha Title",
            title_ja="アルファ題名",
            abstract_en="Beta abstract",
            abstract_ja="ベータ要旨",
        ),
        blocks=[
            DocumentBlock(
                id="b_1",
                order=0,
                kind="paragraph",
                page=1,
                source_en="Gamma body",
                target_ja="ガンマ本文",
            ),
            DocumentBlock(
                id="r_1",
                order=1,
                kind="reference",
                page=2,
                source_en="ExcludedRefToken",
                skip_translation=True,
            ),
        ],
        assets=[
            DocumentAsset(
                id="fig_1",
                kind="figure",
                label="Fig. 1",
                canonical_key="figure:1",
                page=1,
                caption_en="Delta caption",
                caption_ja="デルタ説明",
            )
        ],
    )
    text = build_paper_search_text(doc)
    for expected in (
        "Alpha Title",
        "アルファ題名",
        "Beta abstract",
        "ベータ要旨",
        "Gamma body",
        "ガンマ本文",
        "Delta caption",
        "デルタ説明",
    ):
        assert expected in text
    assert "ExcludedRefToken" not in text


@pytest.mark.skipif(not os.environ.get("DATABASE_URL"), reason="DATABASE_URL not set")
def test_translation_memory_live_db_roundtrip() -> None:
    db_url = os.environ["DATABASE_URL"]
    with psycopg.connect(db_url) as conn:
        user_id = ""
        paper_id = ""
        try:
            with conn.cursor() as cur:
                cur.execute(
                    "INSERT INTO users (email, display_name) VALUES (%s, %s) RETURNING id",
                    (f"tm-test-{os.getpid()}@example.local", "TM Tester"),
                )
                user_id = str(cur.fetchone()[0])
                cur.execute(
                    """
                    INSERT INTO papers (
                      user_id, title, original_filename, file_sha256, pdf_storage_key
                    )
                    VALUES (%s, 'TM Paper', 'tm.pdf', 'abc123', 'papers/tm/source.pdf')
                    RETURNING id
                    """,
                    (user_id,),
                )
                paper_id = str(cur.fetchone()[0])
            conn.commit()

            save_translation_memory_batch(
                conn,
                paper_id,
                "plain",
                "plamo-test",
                [("u1", "g1", "Hello", "こんにちは")],
            )
            loaded = load_translation_memory(conn, paper_id, "plain", "plamo-test")
            assert loaded == {("u1", "g1"): "こんにちは"}
            assert load_translation_memory(conn, paper_id, "polite", "plamo-test") == {}

            clear_translation_memory(conn, paper_id)
            assert load_translation_memory(conn, paper_id, "plain", "plamo-test") == {}

            # Deleting paper turns subsequent TM write into JobCancelledError
            with conn.cursor() as cur:
                cur.execute("DELETE FROM papers WHERE id = %s", (paper_id,))
            conn.commit()
            with pytest.raises(JobCancelledError):
                save_translation_memory_batch(
                    conn,
                    paper_id,
                    "plain",
                    "plamo-test",
                    [("u2", "g1", "Bye", "さようなら")],
                )
        finally:
            if user_id:
                with conn.cursor() as cur:
                    cur.execute("DELETE FROM users WHERE id = %s", (user_id,))
                conn.commit()
