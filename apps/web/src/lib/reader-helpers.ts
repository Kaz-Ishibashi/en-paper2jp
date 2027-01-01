import type { AssetMention, DocumentAsset } from "@en-paper2jp/schema";

export type FigurePlacementMode = "anchored" | "original";

export interface TextSegment {
  type: "text" | "inline-math" | "display-math";
  value: string;
}

const MATH_TOKEN_RE =
  /(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|(?<!\\)\$(?!\s)(?:\\.|[^$\\])+?(?<!\s)(?<!\\)\$)/g;

function looksLikeCurrencyPair(raw: string): boolean {
  if (!raw.startsWith("$") || raw.startsWith("$$")) return false;
  const inner = raw.slice(1, -1);
  if (/^\d[\d.,\s]*$/.test(inner)) return true;
  if (/^\d[\d.,]*\s*(?:[-–—/,]|to|and|or|per)\s*$/i.test(inner)) return true;
  if (/\d[\d.,]*\s+[a-zA-Z]{2,}\s+.*\s+(?:and|or|to|vs\.?)\s*$/i.test(inner)) return true;
  return false;
}

export function splitMathSegments(text: string): TextSegment[] {
  const segments: TextSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(MATH_TOKEN_RE)) {
    const idx = match.index ?? 0;
    const raw = match[0];
    if (looksLikeCurrencyPair(raw)) {
      continue;
    }
    if (idx > cursor) {
      segments.push({ type: "text", value: text.slice(cursor, idx) });
    }
    if (raw.startsWith("$$") && raw.endsWith("$$")) {
      segments.push({ type: "display-math", value: raw.slice(2, -2).trim() });
    } else if (raw.startsWith("\\[") && raw.endsWith("\\]")) {
      segments.push({ type: "display-math", value: raw.slice(2, -2).trim() });
    } else if (raw.startsWith("\\(") && raw.endsWith("\\)")) {
      segments.push({ type: "inline-math", value: raw.slice(2, -2).trim() });
    } else if (raw.startsWith("$") && raw.endsWith("$")) {
      segments.push({ type: "inline-math", value: raw.slice(1, -1).trim() });
    } else {
      segments.push({ type: "text", value: raw });
    }
    cursor = idx + raw.length;
  }
  if (cursor < text.length) {
    segments.push({ type: "text", value: text.slice(cursor) });
  }
  return segments;
}

export interface CitationChunk {
  kind: "text" | "mention";
  text: string;
  mention?: AssetMention;
}

export function splitWithMentions(
  text: string,
  mentions: AssetMention[],
): CitationChunk[] {
  if (!mentions || mentions.length === 0) {
    return [{ kind: "text", text }];
  }
  const sorted = [...mentions]
    .filter((m) => m.start >= 0 && m.end > m.start && m.end <= text.length)
    .sort((a, b) => a.start - b.start);

  const chunks: CitationChunk[] = [];
  let cursor = 0;
  for (const m of sorted) {
    if (m.start < cursor) continue;
    if (m.start > cursor) {
      chunks.push({ kind: "text", text: text.slice(cursor, m.start) });
    }
    chunks.push({
      kind: "mention",
      text: text.slice(m.start, m.end),
      mention: m,
    });
    cursor = m.end;
  }
  if (cursor < text.length) {
    chunks.push({ kind: "text", text: text.slice(cursor) });
  }
  return chunks;
}

export function buildAssetPlacementMap(
  assets: DocumentAsset[],
  mode: FigurePlacementMode,
  visibleBlockIds?: Set<string>,
): {
  afterBlock: Map<string, DocumentAsset[]>;
  trailing: DocumentAsset[];
} {
  const afterBlock = new Map<string, DocumentAsset[]>();
  const trailing: DocumentAsset[] = [];

  const isVisible = (id: string | null): id is string =>
    Boolean(id && (!visibleBlockIds || visibleBlockIds.has(id)));

  for (const asset of assets) {
    const anchor =
      mode === "anchored"
        ? isVisible(asset.first_mention_block_id)
          ? asset.first_mention_block_id
          : isVisible(asset.original_after_block_id)
            ? asset.original_after_block_id
            : null
        : isVisible(asset.original_after_block_id)
          ? asset.original_after_block_id
          : null;
    if (anchor) {
      const list = afterBlock.get(anchor) ?? [];
      list.push(asset);
      afterBlock.set(anchor, list);
    } else {
      trailing.push(asset);
    }
  }
  return { afterBlock, trailing };
}
