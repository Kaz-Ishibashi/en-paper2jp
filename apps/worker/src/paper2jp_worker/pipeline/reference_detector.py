from __future__ import annotations

import re

from paper2jp_worker.models import DocumentBlock, DocumentSection

REFERENCES_HEADING_RE = re.compile(
    r"^(?:\d+(?:\.\d+)*\.?\s*)?(references|bibliography|works cited)\s*$",
    re.IGNORECASE,
)
APPENDIX_HEADING_RE = re.compile(
    r"^(?:[A-Z\d]+(?:\.\d+)*\.?\s*)?(appendix|supplementary|acknowledg(?:e)?ments)\b",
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
            is_ref = bool(REFERENCES_HEADING_RE.match(block.source_en.strip()))
            is_after_ref = bool(APPENDIX_HEADING_RE.match(block.source_en.strip()))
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
                    title_en=block.source_en,
                    title_ja=block.source_en if is_ref else "",
                    block_id=block.id,
                    is_references=is_ref,
                )
            )
            updated_blocks.append(
                block.model_copy(
                    update={
                        "section_id": sec_id,
                        "skip_translation": True if is_ref else block.skip_translation,
                        "target_ja": block.source_en if is_ref else block.target_ja,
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
