from __future__ import annotations

import re

UNICODE_SPACES_RE = re.compile(r"[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]")
ZERO_WIDTH_RE = re.compile(r"[\u200b-\u200d\ufeff]")
MULTI_SPACE_RE = re.compile(r"[ \t]{2,}")

RUNNING_PAGE_RE = re.compile(
    r"^\s*(?:page\s+\d+\s*(?:/|of)\s*\d+|\d+\s*/\s*\d+)\s*$",
    re.IGNORECASE,
)


def normalize_pdf_text(text: str) -> str:
    """Normalize PDF Unicode whitespace and zero-width characters."""
    if not text:
        return ""
    cleaned = ZERO_WIDTH_RE.sub("", text)
    cleaned = UNICODE_SPACES_RE.sub(" ", cleaned)
    cleaned = MULTI_SPACE_RE.sub(" ", cleaned)
    return cleaned.strip()


def is_running_header_or_footer(line: str) -> bool:
    """Detect common running page counters such as 'Page 1/25' or 'Page 2 of 25'."""
    stripped = normalize_pdf_text(line)
    if not stripped:
        return True
    return bool(RUNNING_PAGE_RE.match(stripped))
