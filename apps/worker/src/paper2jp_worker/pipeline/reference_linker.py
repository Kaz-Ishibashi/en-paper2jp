from __future__ import annotations

import re

from paper2jp_worker.models import AssetMention, DocumentAsset, DocumentBlock
from paper2jp_worker.pipeline.text_cleanup import normalize_pdf_text

# Matches Figure 1, Fig. 2a, Figs. 1-2, Table 4A, Tab. 3, Table S1, Supplementary Fig. 2, etc.
# Uses [\s\u00a0\u2009]+ to tolerate any stray non-breaking or thin spaces.
MENTION_RE = re.compile(
    r"\b(?P<supp>Supplementary[\s\u00a0\u2009]+|Supp\.[\s\u00a0\u2009]+)?"
    r"(?P<kind>Figures?|Figs?\.|Tables?|Tabs?\.)"
    r"[\s\u00a0\u2009]*"
    r"(?P<s_prefix>S)?"
    r"(?P<num>\d+)"
    r"(?P<subpanel>[a-zA-Z])?"
    r"(?:\s*(?:[–\-]|and)\s*(?:(?P<s_prefix_end>S)?(?P<num_end>\d+)(?P<sub_end>[a-zA-Z])?))?",
    re.IGNORECASE,
)


def _canonical_key(kind_token: str, label_id: str, is_supp: bool = False) -> str:
    norm_kind = "figure" if kind_token.lower().startswith("fig") else "table"
    suffix = label_id.lower()
    if is_supp and not suffix.startswith("s"):
        suffix = f"s{suffix}"
    return f"{norm_kind}:{suffix}"


def _lookup_asset(
    kind_token: str,
    num: str,
    sub: str,
    is_supp: bool,
    asset_by_key: dict[str, DocumentAsset],
    asset_by_base_key: dict[str, DocumentAsset],
) -> tuple[DocumentAsset | None, list[str]]:
    full_key = _canonical_key(kind_token, f"{num}{sub}", is_supp=is_supp)
    base_key = _canonical_key(kind_token, num, is_supp=is_supp)
    matched = asset_by_key.get(full_key)
    if matched:
        return matched, [full_key]
    # Only fall back to base numeric key for non-supplementary assets (never Table S1 -> Table 1!)
    if not sub:
        matched = asset_by_base_key.get(base_key)
    else:
        matched = asset_by_key.get(base_key)
    return matched, [full_key, base_key]


def link_asset_references(
    blocks: list[DocumentBlock],
    assets: list[DocumentAsset],
) -> tuple[list[DocumentBlock], list[DocumentAsset]]:
    """Detect figure/table citations in text blocks and set first_mention_block_id on assets."""
    asset_by_key: dict[str, DocumentAsset] = {}
    asset_by_base_key: dict[str, DocumentAsset] = {}

    for asset in assets:
        key = asset.canonical_key.lower()
        asset_by_key[key] = asset
        # Keep supplementary keys (e.g., table:s1) strictly separate from table:1
        base_match = re.match(r"^(figure|table):(s?\d+)", key)
        if base_match:
            base_key = f"{base_match.group(1)}:{base_match.group(2)}"
            asset_by_base_key.setdefault(base_key, asset)

    first_mention_map: dict[str, str] = {}
    linked_blocks: list[DocumentBlock] = []

    block_ids = {b.id for b in blocks}

    for block in blocks:
        # Ensure source_en has normalized Unicode spaces before computing character offsets
        norm_text = normalize_pdf_text(block.source_en)
        if block.kind not in {"paragraph", "list_item"}:
            linked_blocks.append(block.model_copy(update={"source_en": norm_text}))
            continue

        mentions: list[AssetMention] = []
        for match in MENTION_RE.finditer(norm_text):
            kind_tok = match.group("kind")
            is_supp = bool(match.group("supp") or match.group("s_prefix"))
            num = match.group("num")
            sub = match.group("subpanel") or ""
            num_end = match.group("num_end")
            sub_end = match.group("sub_end") or ""
            is_supp_end = bool(match.group("supp") or match.group("s_prefix_end") or is_supp)

            matched_asset, _ = _lookup_asset(
                kind_tok, num, sub, is_supp, asset_by_key, asset_by_base_key
            )

            if matched_asset:
                mentions.append(
                    AssetMention(
                        asset_id=matched_asset.id,
                        label=matched_asset.label,
                        start=match.start(),
                        end=match.end(),
                    )
                )
                first_mention_map.setdefault(matched_asset.id, block.id)

            # Register additional assets for ranges like "Figs. 1-2" or "Tables 4A and 4B"
            if num_end:
                end_asset, _ = _lookup_asset(
                    kind_tok, num_end, sub_end, is_supp_end, asset_by_key, asset_by_base_key
                )
                if end_asset:
                    first_mention_map.setdefault(end_asset.id, block.id)
                if (
                    not sub
                    and not sub_end
                    and num.isdigit()
                    and num_end.isdigit()
                    and int(num) < int(num_end) <= int(num) + 6
                ):
                    for n in range(int(num) + 1, int(num_end)):
                        mid_asset, _ = _lookup_asset(
                            kind_tok, str(n), "", is_supp, asset_by_key, asset_by_base_key
                        )
                        if mid_asset:
                            first_mention_map.setdefault(mid_asset.id, block.id)

        linked_blocks.append(
            block.model_copy(update={"source_en": norm_text, "mentions": mentions})
        )

    updated_assets: list[DocumentAsset] = []
    for asset in assets:
        orig_after = asset.original_after_block_id
        if orig_after and orig_after not in block_ids:
            candidate = f"{orig_after}_p1"
            orig_after = candidate if candidate in block_ids else None
        updated_assets.append(
            asset.model_copy(
                update={
                    "original_after_block_id": orig_after,
                    "first_mention_block_id": first_mention_map.get(asset.id),
                }
            )
        )

    return linked_blocks, updated_assets
