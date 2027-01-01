from __future__ import annotations

import re

MATH_PATTERN = re.compile(
    r"(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$(?!\s)(?:\\.|[^$\\])+?(?<!\s)\$)"
)

PURE_NUMERIC_CELL_RE = re.compile(
    r"^\s*(?:[<>≤≥=~±+\-−]|\d|[.,:/%()\[\]]|\s|p\s*[<≤=>]|n\s*=|N\s*=|CI|SD|OR|HR|NA|N/A|NS|—|-)+\s*$",
    re.IGNORECASE,
)


def protect_math(text: str) -> tuple[str, dict[str, str]]:
    """Replace LaTeX expressions with HTML tags preserved by PLaMo 3 Translate."""
    tokens: dict[str, str] = {}

    def _replace(match: re.Match[str]) -> str:
        idx = len(tokens)
        key = f"M_{idx}"
        tokens[key] = match.group(0)
        return f'<code data-math="{idx}">{key}</code>'

    protected = MATH_PATTERN.sub(_replace, text)
    return protected, tokens


def restore_math(text: str, tokens: dict[str, str]) -> str:
    """Restore original LaTeX expressions from <code data-math="N">M_N</code> or plain M_N."""
    if not tokens:
        return text
    restored = text
    for key, original in tokens.items():
        idx = key.split("_", 1)[1]
        patterns = [
            re.compile(rf'<code\s+data-math="{idx}"\s*>\s*{re.escape(key)}\s*</code>'),
            re.compile(rf"<code>\s*{re.escape(key)}\s*</code>"),
            re.compile(rf"\b{re.escape(key)}\b"),
        ]
        for pat in patterns:
            if pat.search(restored):
                restored = pat.sub(lambda _m, orig=original: orig, restored)
                break
    return restored


def is_numeric_only_cell(text: str) -> bool:
    """Return True if a table cell only contains numbers, stats notation, or punctuation."""
    stripped = text.strip()
    if not stripped:
        return True
    if not re.search(r"\d", stripped) and stripped.upper() not in {"NA", "N/A", "NS", "-", "—"}:
        return False
    return bool(PURE_NUMERIC_CELL_RE.match(stripped))
