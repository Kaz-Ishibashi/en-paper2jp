from __future__ import annotations

import re

from paper2jp_worker.models import DocumentBlock

ABBREVIATIONS = (
    "Fig.",
    "Figs.",
    "Eq.",
    "Eqs.",
    "Ref.",
    "Refs.",
    "Tab.",
    "Tabs.",
    "Sec.",
    "No.",
    "Vol.",
    "Dr.",
    "Prof.",
    "Mr.",
    "Ms.",
    "St.",
    "vs.",
    "cf.",
    "e.g.",
    "i.e.",
    "et al.",
    "p.",
    "pp.",
)

SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+(?=[A-Z0-9(\[\"'$])")


def split_into_sentences(text: str) -> list[str]:
    """Split English academic prose into sentences while preserving common abbreviations."""
    protected = text
    placeholders: list[tuple[str, str]] = []
    for idx, abbr in enumerate(ABBREVIATIONS):
        token = f"__ABBR_{idx}__"
        if re.search(re.escape(abbr), protected, re.IGNORECASE):
            protected = re.sub(
                re.escape(abbr),
                lambda m, tok=token: placeholders.append((tok, m.group(0))) or tok,
                protected,
                flags=re.IGNORECASE,
            )

    raw_parts = [p.strip() for p in SENTENCE_SPLIT_RE.split(protected) if p.strip()]
    sentences: list[str] = []
    for part in raw_parts:
        restored = part
        for token, orig in reversed(placeholders):
            restored = restored.replace(token, orig)
        sentences.append(restored)
    return sentences if sentences else [text]


def chunk_long_blocks(
    blocks: list[DocumentBlock],
    max_words: int = 160,
    max_sentences: int = 4,
) -> list[DocumentBlock]:
    """Split overly long paragraph blocks into readable bilingual chunks."""
    out: list[DocumentBlock] = []
    for block in blocks:
        if block.kind != "paragraph" or block.skip_translation:
            out.append(block.model_copy(update={"order": len(out)}))
            continue

        words = block.source_en.split()
        sentences = split_into_sentences(block.source_en)

        if len(words) <= max_words and len(sentences) <= max_sentences:
            out.append(block.model_copy(update={"order": len(out)}))
            continue

        current_sents: list[str] = []
        current_words = 0
        part_idx = 0

        def emit() -> None:
            nonlocal part_idx, current_words
            if not current_sents:
                return
            part_idx += 1
            new_id = (
                f"{block.id}_p{part_idx}"
                if len(sentences) > max_sentences or len(words) > max_words
                else block.id
            )
            out.append(
                block.model_copy(
                    update={
                        "id": new_id,
                        "order": len(out),
                        "source_en": " ".join(current_sents),
                        "mentions": [],
                    }
                )
            )
            current_sents.clear()
            current_words = 0

        for sent in sentences:
            sent_words = len(sent.split())
            if current_sents and (
                len(current_sents) >= max_sentences or current_words + sent_words > max_words
            ):
                emit()
            current_sents.append(sent)
            current_words += sent_words
        emit()

    return out
