from __future__ import annotations

import pytest

from paper2jp_worker.models import (
    AssetMention,
    DocumentAsset,
    DocumentBlock,
    DocumentIR,
    DocumentMetadata,
    DocumentSection,
    GlossaryTerm,
)
from paper2jp_worker.pipeline.runner import retranslate_single_block, translate_document_ir


class RecordingTranslator:
    backend_name = "recording"
    model_name = "recording-v1"

    def __init__(self) -> None:
        self.calls: list[dict] = []

    def translate(
        self,
        text: str,
        *,
        style: str = "plain",
        context: str | None = None,
        history: list[tuple[str, str]] | None = None,
        glossary: list[GlossaryTerm] | None = None,
    ) -> str:
        self.calls.append(
            {
                "text": text,
                "style": style,
                "context": context,
                "history": history,
                "glossary": glossary or [],
            }
        )
        suffix = "です。" if style == "polite" else "である。"
        return f"NEW[{text}]{suffix}"


def _sample_ir() -> DocumentIR:
    return DocumentIR(
        schema_version="1.0",
        paper_id="p-retrans",
        metadata=DocumentMetadata(
            title_en="Sample Paper",
            title_ja="OLD_TITLE",
            abstract_en="Short abstract.",
            abstract_ja="OLD_ABS",
            page_count=2,
            parser_backend="lightweight",
            translator_backend="mock",
            translation_model="mock-v1",
            translation_style="plain",
        ),
        sections=[
            DocumentSection(
                id="sec_1",
                level=1,
                title_en="Introduction",
                title_ja="OLD_INTRO",
                block_id="b_h1",
                is_references=False,
            )
        ],
        blocks=[
            DocumentBlock(
                id="b_h1",
                order=0,
                kind="heading",
                level=1,
                section_id="sec_1",
                page=1,
                source_en="Introduction",
                target_ja="OLD_INTRO",
            ),
            DocumentBlock(
                id="b_p1",
                order=1,
                kind="paragraph",
                section_id="sec_1",
                page=1,
                source_en="First paragraph.",
                target_ja="第一段落である。",
            ),
            DocumentBlock(
                id="b_p2",
                order=2,
                kind="paragraph",
                section_id="sec_1",
                page=1,
                source_en="Second paragraph with Fig. 1.",
                target_ja="第二段落である。",
                mentions=[AssetMention(asset_id="fig_1", label="Fig. 1", start=22, end=28)],
            ),
            DocumentBlock(
                id="b_ref",
                order=3,
                kind="reference",
                page=2,
                source_en="[1] Ref.",
                target_ja="",
                skip_translation=True,
            ),
        ],
        assets=[
            DocumentAsset(
                id="fig_1",
                kind="figure",
                label="Fig. 1",
                canonical_key="figure:1",
                first_mention_block_id="b_p2",
                page=2,
                caption_en="Fig. 1. Architecture.",
                caption_ja="OLD_CAP",
            )
        ],
    )


def test_retranslate_single_block_preserves_other_blocks_and_uses_history_context() -> None:
    ir = _sample_ir()
    tr = RecordingTranslator()
    terms = [GlossaryTerm(source="paragraph", target="段落")]

    updated = retranslate_single_block(
        doc_ir=ir,
        target_block_id="b_p2",
        translator=tr,
        translation_style="plain",
        glossary=terms,
        custom_context="専門用語を厳密に統一すること",
        history_window_size=2,
    )

    assert len(tr.calls) == 1
    call = tr.calls[0]
    assert call["style"] == "plain"
    assert call["history"] == [("First paragraph.", "第一段落である。")]
    assert "専門用語を厳密に統一すること" in (call["context"] or "")
    assert "Introduction" in (call["context"] or "")
    assert call["glossary"] == terms

    assert [b.id for b in updated.blocks] == [b.id for b in ir.blocks]
    assert updated.blocks[1].target_ja == "第一段落である。"
    assert updated.blocks[2].target_ja == "NEW[Second paragraph with Fig. 1.]である。"
    assert updated.blocks[2].mentions == ir.blocks[2].mentions
    assert updated.metadata.title_ja == "OLD_TITLE"

    # Style override (polite on plain IR) must omit old-style history to avoid mixed demos.
    override_tr = RecordingTranslator()
    override_updated = retranslate_single_block(
        doc_ir=ir,
        target_block_id="b_p2",
        translator=override_tr,
        translation_style="polite",
        glossary=terms,
        history_window_size=2,
    )
    assert override_tr.calls[0]["history"] is None
    assert override_updated.blocks[2].target_ja == "NEW[Second paragraph with Fig. 1.]です。"


def test_retranslate_single_block_heading_updates_section_title() -> None:
    ir = _sample_ir()
    tr = RecordingTranslator()

    updated = retranslate_single_block(
        doc_ir=ir,
        target_block_id="b_h1",
        translator=tr,
        translation_style="plain",
        glossary=[],
    )

    assert updated.blocks[0].target_ja == "NEW[Introduction]である。"
    assert updated.sections[0].title_ja == "NEW[Introduction]である。"


def test_retranslate_single_block_rejects_missing_or_skipped() -> None:
    ir = _sample_ir()
    tr = RecordingTranslator()

    with pytest.raises(ValueError, match="not found"):
        retranslate_single_block(
            doc_ir=ir,
            target_block_id="b_missing",
            translator=tr,
            translation_style="plain",
            glossary=[],
        )
    with pytest.raises(ValueError, match="skip_translation"):
        retranslate_single_block(
            doc_ir=ir,
            target_block_id="b_ref",
            translator=tr,
            translation_style="plain",
            glossary=[],
        )


def test_translate_document_ir_preserves_ids_and_updates_style() -> None:
    ir = _sample_ir()
    tr = RecordingTranslator()

    updated = translate_document_ir(
        doc_ir=ir,
        translator=tr,
        translation_style="polite",
        glossary=[GlossaryTerm(source="Sample", target="サンプル")],
        translation_concurrency=2,
    )

    assert [b.id for b in updated.blocks] == [b.id for b in ir.blocks]
    assert updated.metadata.translation_style == "polite"
    assert updated.metadata.title_ja == "NEW[Sample Paper]です。"
    assert updated.metadata.abstract_ja == "NEW[Short abstract.]です。"
    assert updated.blocks[0].target_ja == "NEW[Introduction]です。"
    assert updated.sections[0].title_ja == "NEW[Introduction]です。"
    assert updated.blocks[1].target_ja == "NEW[First paragraph.]です。"
    assert updated.blocks[2].mentions == ir.blocks[2].mentions
    assert updated.blocks[3].target_ja == ""
    assert updated.assets[0].caption_ja == "NEW[Fig. 1. Architecture.]です。"
