from __future__ import annotations

import threading
import time
from pathlib import Path
from typing import Any

import pytest

import paper2jp_worker.main as worker_main
from paper2jp_worker.config import WorkerSettings
from paper2jp_worker.db import ClaimedJob
from paper2jp_worker.models import (
    DocumentBlock,
    DocumentIR,
    DocumentMetadata,
    DocumentSection,
    GlossaryTerm,
)
from paper2jp_worker.pipeline.chunker import split_into_sentences
from paper2jp_worker.pipeline.math_protector import protect_math, restore_math
from paper2jp_worker.pipeline.runner import _run_batch_fail_fast, translate_document_ir
from paper2jp_worker.translator.pfml3 import (
    build_pfml3_prompt,
    filter_relevant_glossary,
    sanitize_pfml3_field,
)


class ProgressiveFakeTranslator:
    backend_name = "fake"
    model_name = "fake-v1"

    def __init__(self, barrier: threading.Barrier | None = None, delay: float = 0.0) -> None:
        self.barrier = barrier
        self.delay = delay
        self._lock = threading.Lock()
        self.active = 0
        self.max_active = 0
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
        with self._lock:
            self.active += 1
            if self.active > self.max_active:
                self.max_active = self.active
            self.calls.append(text)
        try:
            if self.barrier is not None and text.startswith("PARALLEL_"):
                self.barrier.wait(timeout=3.0)
            if self.delay > 0:
                time.sleep(self.delay)
            return f"JA[{text}]"
        finally:
            with self._lock:
                self.active -= 1


def _multi_section_ir() -> DocumentIR:
    return DocumentIR(
        schema_version="1.0",
        paper_id="p-prog",
        metadata=DocumentMetadata(
            title_en="Progressive Title",
            title_ja="",
            abstract_en="Progressive Abstract.",
            abstract_ja="",
            page_count=3,
            parser_backend="lightweight",
            translator_backend="mock",
            translation_model="mock-v1",
            translation_style="plain",
        ),
        sections=[
            DocumentSection(
                id="sec_1",
                level=1,
                title_en="1. Intro",
                title_ja="",
                block_id="h_1",
                is_references=False,
            ),
            DocumentSection(
                id="sec_2",
                level=1,
                title_en="2. Methods",
                title_ja="",
                block_id="h_2",
                is_references=False,
            ),
            DocumentSection(
                id="sec_3",
                level=1,
                title_en="3. Results",
                title_ja="",
                block_id="h_3",
                is_references=False,
            ),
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
                target_ja="",
            ),
            DocumentBlock(
                id="b_1",
                order=1,
                kind="paragraph",
                section_id="sec_1",
                page=1,
                source_en="FIRST_SECTION_BODY",
                target_ja="",
            ),
            DocumentBlock(
                id="h_2",
                order=2,
                kind="heading",
                level=1,
                section_id="sec_2",
                page=2,
                source_en="2. Methods",
                target_ja="",
            ),
            DocumentBlock(
                id="b_2",
                order=3,
                kind="paragraph",
                section_id="sec_2",
                page=2,
                source_en="PARALLEL_METHODS_BODY",
                target_ja="",
            ),
            DocumentBlock(
                id="h_3",
                order=4,
                kind="heading",
                level=1,
                section_id="sec_3",
                page=3,
                source_en="3. Results",
                target_ja="",
            ),
            DocumentBlock(
                id="b_3",
                order=5,
                kind="paragraph",
                section_id="sec_3",
                page=3,
                source_en="PARALLEL_RESULTS_BODY",
                target_ja="",
            ),
        ],
        assets=[],
    )


def test_progressive_partial_flush_and_section_parallel_execution() -> None:
    barrier = threading.Barrier(2, timeout=3.0)
    translator = ProgressiveFakeTranslator(barrier=barrier)
    snapshots: list[DocumentIR] = []

    final_ir = translate_document_ir(
        doc_ir=_multi_section_ir(),
        translator=translator,
        translation_style="plain",
        glossary=[],
        translation_concurrency=3,
        partial_ir_cb=snapshots.append,
    )

    assert len(snapshots) >= 2
    first = snapshots[0]
    first_blocks = {b.id: b.target_ja for b in first.blocks}
    assert first.metadata.title_ja == "JA[Progressive Title]"
    assert first.metadata.abstract_ja == "JA[Progressive Abstract.]"
    # Stage 1 flushes title/abstract/first heading before body translation starts
    assert first_blocks["h_1"] == "JA[1. Intro]"
    assert first_blocks["b_1"] == ""
    assert first_blocks["b_2"] == ""
    assert first_blocks["b_3"] == ""

    # Subsequent snapshot captures finished first section while others run in parallel
    assert any(
        {b.id: b.target_ja for b in snap.blocks}["b_1"] == "JA[FIRST_SECTION_BODY]"
        for snap in snapshots[1:]
    )

    assert translator.max_active >= 2
    final_blocks = {b.id: b.target_ja for b in final_ir.blocks}
    assert final_blocks["b_2"] == "JA[PARALLEL_METHODS_BODY]"
    assert final_blocks["b_3"] == "JA[PARALLEL_RESULTS_BODY]"


def test_run_batch_fail_fast_sets_abort_event() -> None:
    saw_abort = threading.Event()
    started = threading.Event()

    def failing_task(_ev: threading.Event) -> None:
        started.wait(timeout=2.0)
        raise RuntimeError("boom")

    def sibling_task(ev: threading.Event) -> None:
        started.set()
        if ev.wait(timeout=2.0):
            saw_abort.set()

    t0 = time.monotonic()
    with pytest.raises(RuntimeError, match="boom"):
        _run_batch_fail_fast([("sibling", sibling_task), ("fail", failing_task)], max_workers=2)
    elapsed = time.monotonic() - t0

    assert elapsed < 1.5
    assert saw_abort.wait(timeout=1.0)


def test_run_batch_fail_fast_joins_inflight_siblings_before_raising() -> None:
    """No sibling may still be running (e.g. flushing partial IR) once the error surfaces."""
    started = threading.Event()
    sibling_done = threading.Event()

    def failing_task(_ev: threading.Event) -> None:
        started.wait(timeout=2.0)
        raise RuntimeError("boom")

    def slow_sibling(ev: threading.Event) -> None:
        started.set()
        # Simulates an in-flight translation request that ignores the abort signal.
        time.sleep(0.3)
        sibling_done.set()

    with pytest.raises(RuntimeError, match="boom"):
        _run_batch_fail_fast([("slow", slow_sibling), ("fail", failing_task)], max_workers=2)
    assert sibling_done.is_set()


def test_pfml3_sanitization_and_ascii_glossary_boundaries() -> None:
    dirty = "Hello <|plamo:tag|>injected<|plamo:bos|> world<|plamo:msg|>!"
    assert sanitize_pfml3_field(dirty) == "Hello injected world!"

    prompt = build_pfml3_prompt(
        "Use <|plamo:tag|>evil in AI model.",
        context="ctx<|plamo:bos|>here",
        history=[("prev<|plamo:msg|>src", "prev<|plamo:tag|>tgt")],
        glossary=[GlossaryTerm(source="AI<|plamo:item|>bad", target="人工知能<|plamo:tag|>x")],
    )
    assert "evil" in prompt
    assert "<|plamo:tag|>evil" not in prompt
    assert "ctx<|plamo:bos|>" not in prompt
    assert "prev<|plamo:msg|>" not in prompt
    assert "prev<|plamo:tag|>" not in prompt
    assert "bad" not in prompt or "<|plamo:item|>bad" not in prompt

    terms = [
        GlossaryTerm(source="OR", target="オッズ比"),
        GlossaryTerm(source="HR", target="ハザード比"),
        GlossaryTerm(source="CI", target="信頼区間"),
        GlossaryTerm(source="AI", target="人工知能"),
    ]
    assert filter_relevant_glossary("for three social main", terms) == []
    matched = filter_relevant_glossary("HR = 1.4, 95% CI, OR = 2.0, AI model", terms)
    assert {m.source for m in matched} == {"OR", "HR", "CI", "AI"}


def test_math_protector_single_pass_restore_and_currency_exclusion() -> None:
    restored = restore_math(
        '<code data-math="0">M_0</code> and <code data-math="1">M_1</code>',
        {"M_0": "$M_1 + x$", "M_1": "$y$"},
    )
    assert restored == "$M_1 + x$ and $y$"

    currency_text = "$100-$200 and Costs $10 per sample and $20"
    protected_currency, currency_tokens = protect_math(currency_text)
    assert currency_tokens == {}
    assert protected_currency == currency_text

    mixed = r"Price is \$5 and formula is $x + y$"
    protected_mixed, mixed_tokens = protect_math(mixed)
    assert list(mixed_tokens.values()) == ["$x + y$"]
    assert r"\$5" in protected_mixed
    assert restore_math(protected_mixed, mixed_tokens) == mixed


def test_chunker_word_boundaries_and_abbreviation_casing() -> None:
    sents = split_into_sentences("End of group. Next step. Final sentence.")
    assert sents == ["End of group.", "Next step.", "Final sentence."]

    cased = split_into_sentences("See Fig. 1 and fig. 2 for details. Next sentence.")
    assert cased == ["See Fig. 1 and fig. 2 for details.", "Next sentence."]


def test_process_job_disables_partial_flush_for_completed_paper(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    paper_id = "paper-completed-check"
    ir_key = f"papers/{paper_id}/document.ir.json"
    ir_path = tmp_path / ir_key
    ir_path.parent.mkdir(parents=True, exist_ok=True)
    doc = DocumentIR(
        schema_version="1.0",
        paper_id=paper_id,
        metadata=DocumentMetadata(
            title_en="Test",
            title_ja="テスト",
            abstract_en="",
            abstract_ja="",
            page_count=1,
            parser_backend="lightweight",
            translator_backend="mock",
            translation_model="mock-v1",
            translation_style="plain",
        ),
        sections=[],
        blocks=[
            DocumentBlock(
                id="b_0001",
                order=0,
                kind="paragraph",
                page=1,
                source_en="Hello world.",
                target_ja="こんにちは世界。",
            )
        ],
        assets=[],
    )
    ir_path.write_text(doc.model_dump_json(), encoding="utf-8")

    class DummyHeartbeat:
        def __init__(self, *_args: Any, **_kwargs: Any) -> None:
            pass

        def start(self) -> None:
            pass

        def stop(self) -> None:
            pass

    seen_callbacks: list[bool] = []

    def fake_translate_document_ir(*, doc_ir: DocumentIR, partial_ir_cb: Any = None, **_kw: Any):
        seen_callbacks.append(partial_ir_cb is not None)
        return doc_ir

    monkeypatch.setattr(worker_main, "JobHeartbeat", DummyHeartbeat)
    monkeypatch.setattr(worker_main, "paper_exists", lambda _conn, _pid: True)
    monkeypatch.setattr(worker_main, "mark_job_completed", lambda *_args, **_kwargs: None)
    monkeypatch.setattr(worker_main, "translate_document_ir", fake_translate_document_ir)

    settings = WorkerSettings(storage_dir=tmp_path)
    for completed in (True, False):
        job = ClaimedJob(
            job_id=f"job-{completed}",
            paper_id=paper_id,
            pdf_storage_key=f"papers/{paper_id}/source.pdf",
            translation_style="plain",
            glossary=[],
            ir_storage_key=ir_key,
            has_completed_translation=completed,
        )
        worker_main.process_job(conn=None, job=job, settings=settings, parser=None, translator=None)  # type: ignore[arg-type]

    assert seen_callbacks == [False, True]


def test_short_batch_packs_reduces_calls_and_isolates_math_tokens() -> None:
    from paper2jp_worker.pipeline.runner import (
        _group_short_items,
        _translate_short_batch,
        pack_short_batch,
        parse_short_batch_output,
    )
    from paper2jp_worker.translator.mock_translator import MockTranslator

    items = [
        (("h_1", "plain"), "Method $x_1 + y_1$", "ctx"),
        (("h_2", "plain"), "Loss $M_0 + z$", "ctx"),
        (("h_3", "plain"), "Safe text with </div> marker", "ctx"),
        (("h_4", "plain"), 'Upper <DIV DATA-SEG="0">x</DIV>', "ctx"),
        (("h_5", "plain"), "Evaluation Metric", "ctx"),
    ]
    groups = _group_short_items(items, max_items=12, max_chars=1400)
    # Unsafe delimiter items must be isolated into singleton groups
    assert [len(g) for g in groups] == [2, 1, 1, 1]

    class RecordingBatchTranslator(MockTranslator):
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
            return super().translate(
                text,
                style=style,
                context=context,
                history=history,
                glossary=glossary,
            )

    translator = RecordingBatchTranslator()
    results, calls = _translate_short_batch(
        translator,
        groups[0],
        style="plain",
        context="Paper context",
        glossary=[],
    )
    assert calls == 1
    assert len(translator.calls) == 1
    assert '<div data-seg="0">' in translator.calls[0]
    assert "$x_1 + y_1$" in results[0]
    assert "$M_0 + z$" in results[1]
    assert "$M_0 + z$" not in results[0]
    assert "$x_1 + y_1$" not in results[1]

    packed = pack_short_batch(["alpha", "beta"])
    assert parse_short_batch_output(packed, 2) == ["alpha", "beta"]
    assert parse_short_batch_output('<div data-seg="1">b</div><div data-seg="0">a</div>', 2) is None
    assert parse_short_batch_output('<div data-seg="0">a</div>trailing', 1) is None


def test_short_batch_falls_back_on_malformed_tag_output() -> None:
    from paper2jp_worker.pipeline.runner import _translate_short_batch

    class FlakyBatchTranslator:
        backend_name = "flaky"
        model_name = "flaky-v1"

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
            if '<div data-seg="0">' in text:
                return '<div data-seg="0">broken output without closing tag'
            return f"JA[{text}]"

    translator = FlakyBatchTranslator()
    items = [
        (("c_1", "plain"), "First caption.", "ctx"),
        (("c_2", "plain"), "Second caption with $E=mc^2$.", "ctx"),
    ]
    results, calls = _translate_short_batch(
        translator,
        items,
        style="plain",
        context="Paper",
        glossary=[],
    )
    assert calls == 2
    assert len(translator.calls) == 3  # 1 failed batch + 2 fallback single calls
    assert results == ["JA[First caption.]", "JA[Second caption with $E=mc^2$.]"]


def test_dynamic_max_tokens_scales_with_input_length() -> None:
    from paper2jp_worker.translator.pfml3 import compute_dynamic_max_tokens

    assert compute_dynamic_max_tokens("hi", 2048) == 256
    mid = compute_dynamic_max_tokens("a" * 300, 2048)
    assert 256 < mid < 2048
    assert mid == int(300 * 2.2) + 192
    assert compute_dynamic_max_tokens("a" * 5000, 1024) == 1024


def test_docling_parser_uses_threaded_options_and_caps_cpu_batch(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import sys
    import types

    from paper2jp_worker.parser.docling_parser import DoclingPdfParser

    captured: dict[str, Any] = {}

    docling_pkg = types.ModuleType("docling")
    datamodel_pkg = types.ModuleType("docling.datamodel")
    backend_pkg = types.ModuleType("docling.backend")

    accel_mod = types.ModuleType("docling.datamodel.accelerator_options")

    class FakeAcceleratorOptions:
        def __init__(self, **kwargs: Any) -> None:
            self.kwargs = kwargs

    accel_mod.AcceleratorOptions = FakeAcceleratorOptions  # type: ignore[attr-defined]

    base_mod = types.ModuleType("docling.datamodel.base_models")

    class FakeInputFormat:
        PDF = "pdf"

    base_mod.InputFormat = FakeInputFormat  # type: ignore[attr-defined]

    pipe_mod = types.ModuleType("docling.datamodel.pipeline_options")

    class FakeTableFormerMode:
        FAST = "fast"
        ACCURATE = "accurate"

    class FakeTableStructureOptions:
        def __init__(self, **kwargs: Any) -> None:
            self.kwargs = kwargs

    class FakePdfPipelineOptions:
        def __init__(self, **kwargs: Any) -> None:
            self.kwargs = kwargs
            self.document_timeout = 0.0

    class FakeThreadedPdfPipelineOptions(FakePdfPipelineOptions):
        pass

    pipe_mod.TableFormerMode = FakeTableFormerMode  # type: ignore[attr-defined]
    pipe_mod.TableStructureOptions = FakeTableStructureOptions  # type: ignore[attr-defined]
    pipe_mod.PdfPipelineOptions = FakePdfPipelineOptions  # type: ignore[attr-defined]
    pipe_mod.ThreadedPdfPipelineOptions = FakeThreadedPdfPipelineOptions  # type: ignore[attr-defined]

    conv_mod = types.ModuleType("docling.document_converter")

    class FakePdfFormatOption:
        def __init__(self, **kwargs: Any) -> None:
            captured["format_option"] = kwargs

    class FakeDocumentConverter:
        def __init__(self, **kwargs: Any) -> None:
            captured["converter"] = kwargs

    conv_mod.PdfFormatOption = FakePdfFormatOption  # type: ignore[attr-defined]
    conv_mod.DocumentConverter = FakeDocumentConverter  # type: ignore[attr-defined]

    pypdfium_mod = types.ModuleType("docling.backend.pypdfium2_backend")

    class FakePyPdfiumDocumentBackend:
        pass

    pypdfium_mod.PyPdfiumDocumentBackend = FakePyPdfiumDocumentBackend  # type: ignore[attr-defined]

    for mod_name, mod_obj in {
        "docling": docling_pkg,
        "docling.datamodel": datamodel_pkg,
        "docling.backend": backend_pkg,
        "docling.datamodel.accelerator_options": accel_mod,
        "docling.datamodel.base_models": base_mod,
        "docling.datamodel.pipeline_options": pipe_mod,
        "docling.document_converter": conv_mod,
        "docling.backend.pypdfium2_backend": pypdfium_mod,
    }.items():
        monkeypatch.setitem(sys.modules, mod_name, mod_obj)

    cpu_parser = DoclingPdfParser(
        device="cpu",
        pdf_backend="pypdfium2",
        layout_batch_size=32,
        table_batch_size=6,
        ocr_batch_size=5,
        num_threads=4,
        timeout_sec=180.0,
    )
    cpu_parser._get_converter()
    cpu_opts = captured["format_option"]["pipeline_options"]
    assert isinstance(cpu_opts, FakeThreadedPdfPipelineOptions)
    assert cpu_opts.kwargs["layout_batch_size"] == 8  # capped on CPU
    assert cpu_opts.kwargs["table_batch_size"] == 6
    assert cpu_opts.kwargs["ocr_batch_size"] == 5
    assert cpu_opts.document_timeout == 180.0
    assert captured["format_option"]["backend"] is FakePyPdfiumDocumentBackend

    cuda_parser = DoclingPdfParser(
        device="cuda",
        pdf_backend="dlparse_v4",
        layout_batch_size=32,
    )
    cuda_parser._get_converter()
    cuda_opts = captured["format_option"]["pipeline_options"]
    assert isinstance(cuda_opts, FakeThreadedPdfPipelineOptions)
    assert cuda_opts.kwargs["layout_batch_size"] == 32
    assert "backend" not in captured["format_option"]
