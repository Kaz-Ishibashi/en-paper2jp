from __future__ import annotations

import re

from paper2jp_worker.models import GlossaryTerm, TranslationStyle

PHRASE_MAP: dict[str, str] = {
    "Introduction": "はじめに",
    "Abstract": "要旨",
    "Methods": "手法",
    "Method": "手法",
    "Results": "結果",
    "Discussion": "考察",
    "Conclusion": "結論",
    "Conclusions": "結論",
    "Background": "背景",
    "Proposed Method": "提案手法",
    "Baseline": "ベースライン",
    "Accuracy": "精度",
}


class MockTranslator:
    """Deterministic translator for GPU-less dev/CI verification.

    Preserves `<code data-math="N">M_N</code>` tags, applies glossary mappings visibly,
    and switches ending style between plain (だ・である) and polite (です・ます).
    """

    backend_name = "mock"
    model_name = "mock-plamo-3-translate"

    def translate(
        self,
        text: str,
        *,
        style: TranslationStyle,
        context: str | None = None,
        history: list[tuple[str, str]] | None = None,
        glossary: list[GlossaryTerm] | None = None,
    ) -> str:
        stripped = text.strip()
        if not stripped:
            return ""

        seg_full_re = re.compile(r'^\s*(?:<div\s+data-seg="\d+">[\s\S]*?</div>\s*)+$')
        seg_item_re = re.compile(r'<div\s+data-seg="(\d+)">([\s\S]*?)</div>')
        if seg_full_re.match(stripped):
            out_segs: list[str] = []
            for m in seg_item_re.finditer(stripped):
                seg_idx, inner = m.group(1), m.group(2)
                inner_ja = self._translate_single(inner, style=style, glossary=glossary)
                out_segs.append(f'<div data-seg="{seg_idx}">{inner_ja}</div>')
            return "\n".join(out_segs)

        return self._translate_single(stripped, style=style, glossary=glossary)

    def _translate_single(
        self,
        text: str,
        *,
        style: TranslationStyle,
        glossary: list[GlossaryTerm] | None = None,
    ) -> str:
        stripped = text.strip()
        if not stripped:
            return ""

        # Translate common short headings/table labels cleanly
        heading_match = re.match(r"^(\d+(?:\.\d+)*\.?\s*)(.+)$", stripped)
        if heading_match and heading_match.group(2).strip() in PHRASE_MAP:
            return f"{heading_match.group(1)}{PHRASE_MAP[heading_match.group(2).strip()]}"
        if stripped in PHRASE_MAP:
            return PHRASE_MAP[stripped]

        result = stripped
        # Preserve protected math tags while applying glossary substitutions outside tags
        tag_pattern = re.compile(r'(<code\s+data-math="\d+">M_\d+</code>)')
        parts = tag_pattern.split(result)
        applied_terms: list[str] = []

        out_parts: list[str] = []
        for idx, part in enumerate(parts):
            if idx % 2 == 1:
                out_parts.append(part)
                continue
            segment = part
            if glossary:
                for entry in glossary:
                    if entry.source and entry.source.lower() in segment.lower():
                        segment = re.sub(
                            re.escape(entry.source),
                            entry.target,
                            segment,
                            flags=re.IGNORECASE,
                        )
                        if entry.target not in applied_terms:
                            applied_terms.append(entry.target)
            out_parts.append(segment)

        transformed = "".join(out_parts)
        ending = "である。" if style == "plain" else "です。"
        glossary_note = f"（用語適用: {', '.join(applied_terms)}）" if applied_terms else ""
        return f"【仮訳】{transformed} {glossary_note}を示す{ending}".replace("  ", " ").strip()
