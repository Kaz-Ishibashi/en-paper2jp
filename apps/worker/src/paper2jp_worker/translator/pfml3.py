from __future__ import annotations

import re

from paper2jp_worker.models import GlossaryTerm, TranslationStyle

PLAMO_TAG = "<|plamo:tag|>"
PLAMO_BOS = "<|plamo:bos|>"
STOP_TOKENS = [PLAMO_TAG, PLAMO_BOS]


def filter_relevant_glossary(
    text: str,
    glossary: list[GlossaryTerm] | None,
    max_terms: int = 30,
) -> list[GlossaryTerm]:
    """Keep glossary entries whose source term appears in the current source text."""
    if not glossary:
        return []
    text_lower = text.lower()
    matched: list[GlossaryTerm] = []
    for item in glossary:
        src = item.source.strip()
        if not src:
            continue
        if src.lower() in text_lower:
            matched.append(item)
            if len(matched) >= max_terms:
                break
    return matched


def build_pfml3_prompt(
    text: str,
    *,
    source_lang: str = "en",
    target_lang: str = "ja",
    style: TranslationStyle = "plain",
    context: str | None = None,
    history: list[tuple[str, str]] | None = None,
    glossary: list[GlossaryTerm] | None = None,
    max_prompt_chars: int = 24000,
) -> str:
    """Build exact PFML3 prompt per official pfnet/plamo-3-translate-8b Hugging Face card.

    Element order:
    dataset -> [context] -> [previous input/output pairs] -> [glossary] -> input -> output
    """
    relevant_glossary = filter_relevant_glossary(text, glossary)

    def assemble(hist_pairs: list[tuple[str, str]]) -> str:
        parts: list[str] = ["<|plamo:tag|>dataset<|plamo:msg|>translation"]
        if context and context.strip():
            parts.append(f"<|plamo:tag|>context<|plamo:msg|>{context.strip()}")
        for prev_src, prev_tgt in hist_pairs:
            parts.append(
                f"<|plamo:tag|>input<|plamo:key|>lang<|plamo:val|>{source_lang}"
                f"<|plamo:msg|>{prev_src}"
            )
            form_attr = f"<|plamo:key|>form<|plamo:val|>{style}" if target_lang == "ja" else ""
            parts.append(
                f"<|plamo:tag|>output<|plamo:key|>lang<|plamo:val|>{target_lang}"
                f"{form_attr}<|plamo:msg|>{prev_tgt}"
            )
        if relevant_glossary:
            g_body = "".join(
                f"<|plamo:index|>{item.source}<|plamo:item|>{item.target}"
                for item in relevant_glossary
            )
            parts.append(f"<|plamo:tag|>glossary{g_body}")

        parts.append(
            f"<|plamo:tag|>input<|plamo:key|>lang<|plamo:val|>{source_lang}<|plamo:msg|>{text}"
        )
        form_attr = f"<|plamo:key|>form<|plamo:val|>{style}" if target_lang == "ja" else ""
        parts.append(
            f"<|plamo:tag|>output<|plamo:key|>lang<|plamo:val|>{target_lang}"
            f"{form_attr}<|plamo:msg|>"
        )
        return "".join(parts)

    trimmed_history = list(history or [])
    prompt = assemble(trimmed_history)
    # Drop oldest history pairs first until within character budget
    while trimmed_history and len(prompt) > max_prompt_chars:
        trimmed_history.pop(0)
        prompt = assemble(trimmed_history)
    return prompt


def clean_pfml3_output(raw: str) -> str:
    """Strip any trailing special PFML3 stop tokens emitted by the model."""
    cleaned = re.sub(r"(?:<\|plamo:tag\|>|<\|plamo:bos\|>).*$", "", raw, flags=re.DOTALL)
    return cleaned.strip()
