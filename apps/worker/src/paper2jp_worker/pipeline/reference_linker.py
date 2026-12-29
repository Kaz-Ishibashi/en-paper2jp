from __future__ import annotations

import re

from paper2jp_worker.models import AssetMention, DocumentAsset, DocumentBlock

MENTION_RE = re.compile(
    r"\b(?:Supplementary\s+)?(?P<kind>Figures?|Figs?\.|Tables?|Tabs?\.)\s*(?P<num>\d+)(?P<subpanel>[a-zA-Z])?(?:\s*[–\-]\s*(?P<num_end>\d+))?",
    re.IGNORECASE,
)


def _canonical_key(kind_token: str, num: str) -> str:
    norm_kind = "figure" if kind_token.lower().startswith("fig") else "table"
    return f"{norm_kind}:{num.lower()}"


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
        # Also index numeric-only base key (e.g., figure:2 for figure:2a)
        base_match = re.match(r"^(figure|table):(\d+)", key)
        if base_match:
            base_key = f"{base_match.group(1)}:{base_match.group(2)}"
            asset_by_base_key.setdefault(base_key, asset)

    first_mention_map: dict[str, str] = {}
    linked_blocks: list[DocumentBlock] = []

    # Remap original_after_block_id if chunking split a block id -> id_p1
    block_ids = {b.id for b in blocks}

    for block in blocks:
        if block.kind not in {"paragraph", "list_item"}:
            linked_blocks.append(block)
            continue

        mentions: list[AssetMention] = []
        for match in MENTION_RE.finditer(block.source_en):
            kind_tok = match.group("kind")
            num = match.group("num")
            sub = match.group("subpanel") or ""
            num_end = match.group("num_end")

            keys_to_check = [_canonical_key(kind_tok, f"{num}{sub}"), _canonical_key(kind_tok, num)]
            if num_end and num_end.isdigit() and num.isdigit():
                start_n = int(num)
                end_n = int(num_end)
                if start_n < end_n <= start_n + 6:
                    for n in range(start_n + 1, end_n + 1):
                        keys_to_check.append(_canonical_key(kind_tok, str(n)))

            matched_asset: DocumentAsset | None = None
            for k in keys_to_check[:2]:
                matched_asset = asset_by_key.get(k) or asset_by_base_key.get(k)
                if matched_asset:
                    break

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

            # For ranges like Figs. 1-2, also register first mention for extra assets
            for extra_key in keys_to_check[2:]:
                extra_asset = asset_by_key.get(extra_key) or asset_by_base_key.get(extra_key)
                if extra_asset:
                    first_mention_map.setdefault(extra_asset.id, block.id)

        linked_blocks.append(block.model_copy(update={"mentions": mentions}))

    updated_assets: list[DocumentAsset] = []
    for asset in assets:
        orig_after = asset.original_after_block_id
        if orig_after and orig_after not in block_ids:
            # Map split block id to its first chunk if present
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
