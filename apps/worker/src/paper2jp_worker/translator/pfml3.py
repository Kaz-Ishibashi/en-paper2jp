from __future__ import annotations

import re

from paper2jp_worker.models import GlossaryTerm, TranslationStyle

PLAMO_TAG = "<|plamo:tag|>"
PLAMO_BOS = "<|plamo:bos|>"
STOP_TOKENS = [PLAMO_TAG, PLAMO_BOS]

PFML3_CONTROL_RE = re.compile(r"<\|plamo:[^|>]+\|>")
ASCII_TERM_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9\s\-_./+]*[A-Za-z0-9]$|^[A-Za-z0-9]+$")


def sanitize_pfml3_field(value: str) -> str:
    """Strip PFML3 control tokens from untrusted PDF, glossary, or context inputs."""
    return PFML3_CONTROL_RE.sub("", value)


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
        src = sanitize_pfml3_field(item.source).strip()
        if not src:
            continue
        # Use word boundaries for ASCII terms so short abbreviations (OR/HR/CI/AI)
        # do not falsely match substrings like "for", "three", "social", or "main".
        if ASCII_TERM_RE.match(src):
            pattern = re.compile(rf"(?<![A-Za-z0-9]){re.escape(src)}(?![A-Za-z0-9])", re.IGNORECASE)
            if pattern.search(text):
                matched.append(
                    GlossaryTerm(source=src, target=sanitize_pfml3_field(item.target).strip())
                )
        elif src.lower() in text_lower:
            matched.append(
                GlossaryTerm(source=src, target=sanitize_pfml3_field(item.target).strip())
            )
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
    safe_text = sanitize_pfml3_field(text)
    safe_context = sanitize_pfml3_field(context).strip() if context else ""
    relevant_glossary = filter_relevant_glossary(safe_text, glossary)

    def assemble(hist_pairs: list[tuple[str, str]]) -> str:
        parts: list[str] = ["<|plamo:tag|>dataset<|plamo:msg|>translation"]
        if safe_context:
            parts.append(f"<|plamo:tag|>context<|plamo:msg|>{safe_context}")
        for prev_src, prev_tgt in hist_pairs:
            parts.append(
                f"<|plamo:tag|>input<|plamo:key|>lang<|plamo:val|>{source_lang}"
                f"<|plamo:msg|>{sanitize_pfml3_field(prev_src)}"
            )
            form_attr = f"<|plamo:key|>form<|plamo:val|>{style}" if target_lang == "ja" else ""
            parts.append(
                f"<|plamo:tag|>output<|plamo:key|>lang<|plamo:val|>{target_lang}"
                f"{form_attr}<|plamo:msg|>{sanitize_pfml3_field(prev_tgt)}"
            )
        if relevant_glossary:
            g_body = "".join(
                f"<|plamo:index|>{item.source}<|plamo:item|>{item.target}"
                for item in relevant_glossary
            )
            parts.append(f"<|plamo:tag|>glossary{g_body}")

        parts.append(
            f"<|plamo:tag|>input<|plamo:key|>lang<|plamo:val|>{source_lang}<|plamo:msg|>{safe_text}"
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


def compute_dynamic_max_tokens(text: str, configured_max: int) -> int:
    """Scale output token limit to input size while honoring the configured ceiling."""
    return min(configured_max, max(256, int(len(text) * 2.2) + 192))
