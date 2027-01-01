from __future__ import annotations

import re

from paper2jp_worker.models import DocumentBlock, DocumentSection
from paper2jp_worker.pipeline.text_cleanup import normalize_pdf_text

REFERENCES_HEADING_RE = re.compile(
    r"^(?:\d+(?:\.\d+)*\.?\s*)?(references|bibliography|works cited)\s*$",
    re.IGNORECASE,
)
POST_REFERENCES_HEADING_RE = re.compile(
    r"^(?:[A-Z\d]+(?:\.\d+)*\.?\s*)?"
    r"(tables?|figures?|figure\s+legends?|figure\s+captions?"
    r"|appendix|supplementary(?:\s+(?:files?|materials?|information|tables?|figures?))?"
    r"|declarations?|acknowledg(?:e)?ments?"
    r"|author\s+contributions?|competing\s+interests?"
    r"|data\s+availability|code\s+availability)\b",
    re.IGNORECASE,
)


def detect_sections_and_references(
    blocks: list[DocumentBlock],
) -> tuple[list[DocumentSection], list[DocumentBlock]]:
    """Assign section IDs and mark References blocks as skip_translation=True."""
    sections: list[DocumentSection] = []
    updated_blocks: list[DocumentBlock] = []
    current_section_id: str | None = None
    in_references = False

    for block in blocks:
        if block.kind == "heading":
            heading_norm = normalize_pdf_text(block.source_en)
            is_ref = bool(REFERENCES_HEADING_RE.match(heading_norm))
            is_after_ref = bool(POST_REFERENCES_HEADING_RE.match(heading_norm))
            if is_ref:
                in_references = True
            elif is_after_ref:
                in_references = False

            sec_id = f"sec_{len(sections) + 1:02d}"
            current_section_id = sec_id
            sections.append(
                DocumentSection(
                    id=sec_id,
                    level=block.level or 1,
                    title_en=heading_norm,
                    title_ja=heading_norm if is_ref else "",
                    block_id=block.id,
                    is_references=is_ref,
                )
            )
            updated_blocks.append(
                block.model_copy(
                    update={
                        "source_en": heading_norm,
                        "section_id": sec_id,
                        "skip_translation": True if is_ref else block.skip_translation,
                        "target_ja": heading_norm if is_ref else block.target_ja,
                    }
                )
            )
            continue

        if in_references:
            updated_blocks.append(
                block.model_copy(
                    update={
                        "kind": "reference",
                        "section_id": current_section_id,
                        "skip_translation": True,
                    }
                )
            )
        else:
            updated_blocks.append(block.model_copy(update={"section_id": current_section_id}))

    return sections, updated_blocks
