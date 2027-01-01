from __future__ import annotations

import re

MATH_PATTERN = re.compile(
    r"(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|"
    r"(?<!\\)\$(?!\s)(?:\\.|[^$\\])+?(?<!\s)(?<!\\)\$)"
)

PURE_NUMERIC_CELL_RE = re.compile(
    r"^\s*(?:[<>≤≥=~±+\-−]|\d|[.,:/%()\[\]]|\s|"
    r"p\s*[<≤=>]|n\s*=|N\s*=|CI|SD|OR|HR|NA|N/A|NS|—|-)+\s*$",
    re.IGNORECASE,
)

# Currency heuristics to avoid mangling "$100-$200" or "$10 per sample and $20" as LaTeX math.
CURRENCY_NUM_ONLY_RE = re.compile(r"^\d[\d.,\s]*$")
CURRENCY_RANGE_RE = re.compile(r"^\d[\d.,]*\s*(?:[-–—/,]|to|and|or|per)\s*$", re.IGNORECASE)
CURRENCY_SPAN_RE = re.compile(
    r"\d[\d.,]*\s+[a-zA-Z]{2,}\s+.*\s+(?:and|or|to|vs\.?)\s*$", re.IGNORECASE
)


def _looks_like_currency(raw: str) -> bool:
    if not raw.startswith("$") or raw.startswith("$$"):
        return False
    inner = raw[1:-1]
    return bool(
        CURRENCY_NUM_ONLY_RE.match(inner)
        or CURRENCY_RANGE_RE.match(inner)
        or CURRENCY_SPAN_RE.match(inner)
    )


def protect_math(text: str) -> tuple[str, dict[str, str]]:
    """Replace LaTeX expressions with HTML tags preserved by PLaMo 3 Translate."""
    tokens: dict[str, str] = {}

    def _replace(match: re.Match[str]) -> str:
        raw = match.group(0)
        if _looks_like_currency(raw):
            return raw
        idx = len(tokens)
        key = f"M_{idx}"
        tokens[key] = raw
        return f'<code data-math="{idx}">{key}</code>'

    protected = MATH_PATTERN.sub(_replace, text)
    return protected, tokens


def restore_math(text: str, tokens: dict[str, str]) -> str:
    """Restore original LaTeX expressions in a single pass to prevent cross-token collisions."""
    if not tokens:
        return text

    # Single-pass replacement matching tagged form first, then bare code tag, then bare M_N.
    tagged_re = re.compile(
        r'<code\s+data-math="(\d+)"\s*>\s*(M_\1)\s*</code>|'
        r"<code>\s*(M_\d+)\s*</code>|"
        r"\b(M_\d+)\b"
    )

    def _repl(match: re.Match[str]) -> str:
        key = match.group(2) or match.group(3) or match.group(4)
        if key and key in tokens:
            return tokens[key]
        return match.group(0)

    return tagged_re.sub(_repl, text)


def is_numeric_only_cell(text: str) -> bool:
    """Return True if a table cell only contains numbers, stats notation, or punctuation."""
    stripped = text.strip()
    if not stripped:
        return True
    if not re.search(r"\d", stripped) and stripped.upper() not in {"NA", "N/A", "NS", "-", "—"}:
        return False
    return bool(PURE_NUMERIC_CELL_RE.match(stripped))
