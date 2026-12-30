import katex from "katex";
import type {
  AssetMention,
  BlockAnnotation,
  DocumentAsset,
  DocumentBlock,
  DocumentIR,
} from "@en-paper2jp/schema";
import type { StorageAdapter } from "../storage/interface.js";

const SAFE_ASSET_NAME_RE = /^[a-zA-Z0-9._-]+$/;

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeJsonForScript(obj: unknown): string {
  return JSON.stringify(obj)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function formatInlineNoteMarkdown(raw: string): string {
  const tokenRe =
    /(`[^`\n]+`|\*\*[^*\n]+\*\*|(?<![a-zA-Z0-9*])\*[^*\s](?:[^*\n]*[^*\s])?\*(?![a-zA-Z0-9*]))/g;
  let out = "";
  let lastIndex = 0;
  for (const match of raw.matchAll(tokenRe)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      out += escapeHtml(raw.slice(lastIndex, start));
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      out += `<code>${escapeHtml(token.slice(1, -1))}</code>`;
    } else if (token.startsWith("**") && token.endsWith("**")) {
      out += `<strong>${escapeHtml(token.slice(2, -2))}</strong>`;
    } else if (token.startsWith("*") && token.endsWith("*")) {
      out += `<em>${escapeHtml(token.slice(1, -1))}</em>`;
    } else {
      out += escapeHtml(token);
    }
    lastIndex = start + token.length;
  }
  if (lastIndex < raw.length) {
    out += escapeHtml(raw.slice(lastIndex));
  }
  return out;
}

export function renderSafeNoteMarkdown(md: string): string {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inList = false;

  for (const rawLine of lines) {
    const bulletMatch = /^[-*]\s+(.*)$/.exec(rawLine);
    if (bulletMatch) {
      if (!inList) {
        out.push("<ul>");
        inList = true;
      }
      out.push(`<li>${formatInlineNoteMarkdown(bulletMatch[1] ?? "")}</li>`);
      continue;
    }

    if (inList) {
      out.push("</ul>");
      inList = false;
    }
    if (rawLine.trim() === "") {
      out.push('<div class="note-gap"></div>');
    } else {
      out.push(`<p>${formatInlineNoteMarkdown(rawLine)}</p>`);
    }
  }
  if (inList) out.push("</ul>");
  return out.join("");
}

function renderLatexToMathML(latex: string, displayMode: boolean): string {
  try {
    return katex.renderToString(latex, {
      output: "mathml",
      displayMode,
      throwOnError: false,
      strict: "ignore",
      trust: false,
      maxSize: 10,
      maxExpand: 1000,
    });
  } catch {
    return `<code class="math-fallback">${escapeHtml(latex)}</code>`;
  }
}

// Exclude escaped \$ and obvious currency pairs like "$100-$200" or "$10 per sample and $20".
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

export function renderMathAndText(text: string): string {
  let out = "";
  let lastIndex = 0;
  for (const match of text.matchAll(MATH_TOKEN_RE)) {
    const idx = match.index ?? 0;
    const raw = match[0];
    if (looksLikeCurrencyPair(raw)) {
      continue;
    }
    if (idx > lastIndex) {
      out += escapeHtml(text.slice(lastIndex, idx));
    }
    if (raw.startsWith("$$") && raw.endsWith("$$")) {
      out += `<span class="math-display">${renderLatexToMathML(raw.slice(2, -2).trim(), true)}</span>`;
    } else if (raw.startsWith("\\[") && raw.endsWith("\\]")) {
      out += `<span class="math-display">${renderLatexToMathML(raw.slice(2, -2).trim(), true)}</span>`;
    } else if (raw.startsWith("\\(") && raw.endsWith("\\)")) {
      out += `<span class="math-inline">${renderLatexToMathML(raw.slice(2, -2).trim(), false)}</span>`;
    } else {
      out += `<span class="math-inline">${renderLatexToMathML(raw.slice(1, -1).trim(), false)}</span>`;
    }
    lastIndex = idx + raw.length;
  }
  if (lastIndex < text.length) {
    out += escapeHtml(text.slice(lastIndex));
  }
  return out;
}

function renderEnWithMentions(text: string, mentions: AssetMention[]): string {
  if (!mentions || mentions.length === 0) {
    return renderMathAndText(text);
  }
  const sorted = [...mentions]
    .filter((m) => m.start >= 0 && m.end > m.start && m.end <= text.length)
    .sort((a, b) => a.start - b.start);

  let out = "";
  let cursor = 0;
  for (const m of sorted) {
    if (m.start < cursor) continue;
    if (m.start > cursor) {
      out += renderMathAndText(text.slice(cursor, m.start));
    }
    const labelText = text.slice(m.start, m.end);
    out += `<button type="button" class="cite-chip" data-open-asset="${escapeHtml(m.asset_id)}">${escapeHtml(labelText)}</button>`;
    cursor = m.end;
  }
  if (cursor < text.length) {
    out += renderMathAndText(text.slice(cursor));
  }
  return out;
}

function renderJaWithMentions(text: string, mentions: AssetMention[]): string {
  let rendered = renderMathAndText(text);
  if (!mentions || mentions.length === 0) return rendered;

  const seen = new Set<string>();
  const chips: string[] = [];
  for (const m of mentions) {
    if (seen.has(m.asset_id)) continue;
    seen.add(m.asset_id);
    chips.push(
      `<button type="button" class="cite-chip" data-open-asset="${escapeHtml(m.asset_id)}">${escapeHtml(m.label)}</button>`,
    );
  }
  if (chips.length > 0) {
    rendered += ` <span class="cite-chip-group">${chips.join("")}</span>`;
  }
  return rendered;
}

async function loadAssetPathDataUri(
  storage: StorageAdapter,
  paperId: string,
  imagePath: string | null | undefined,
): Promise<string | null> {
  if (!imagePath) return null;
  const baseName = imagePath.replace(/^\/+/, "");
  if (!SAFE_ASSET_NAME_RE.test(baseName) || baseName.includes("..")) return null;
  const key = `papers/${paperId}/assets/${baseName}`;
  const exists = await storage.exists(key);
  if (!exists) return null;
  const buf = await storage.getBuffer(key);
  const ext =
    baseName.toLowerCase().endsWith(".jpg") || baseName.toLowerCase().endsWith(".jpeg")
      ? "image/jpeg"
      : "image/png";
  return `data:${ext};base64,${buf.toString("base64")}`;
}

async function loadImageDataUri(
  storage: StorageAdapter,
  paperId: string,
  asset: DocumentAsset,
): Promise<string | null> {
  return loadAssetPathDataUri(storage, paperId, asset.image_path);
}

function renderTableCellContent(en: string, ja: string): string {
  // Keep numeric/untranslated cells visible across both, English-only, and Japanese-only modes.
  if (!ja || ja === en) {
    return `<div class="cell-neutral">${renderMathAndText(en)}</div>`;
  }
  return `<div class="lang-en">${renderMathAndText(en)}</div><div class="lang-ja cell-ja">${renderMathAndText(ja)}</div>`;
}

function renderTableHtml(asset: DocumentAsset): string {
  const headersEn = asset.table_headers_en;
  const headersJa = asset.table_headers_ja;
  const maxCols = Math.max(
    headersEn.length,
    headersJa.length,
    ...asset.table_rows_en.map((r) => r.length),
    ...asset.table_rows_ja.map((r) => r.length),
    0,
  );
  if (maxCols === 0) {
    return `<div class="figure-empty">表データが空です</div>`;
  }

  let thead = "";
  if (headersEn.length > 0 || headersJa.length > 0) {
    thead += "<thead><tr>";
    for (let i = 0; i < maxCols; i++) {
      thead += `<th scope="col">${renderTableCellContent(headersEn[i] ?? "", headersJa[i] ?? "")}</th>`;
    }
    thead += "</tr></thead>";
  }

  let tbody = "<tbody>";
  const rowCount = Math.max(asset.table_rows_en.length, asset.table_rows_ja.length);
  for (let r = 0; r < rowCount; r++) {
    const rowEn = asset.table_rows_en[r] ?? [];
    const rowJa = asset.table_rows_ja[r] ?? [];
    tbody += "<tr>";
    for (let c = 0; c < maxCols; c++) {
      tbody += `<td>${renderTableCellContent(rowEn[c] ?? "", rowJa[c] ?? "")}</td>`;
    }
    tbody += "</tr>";
  }
  tbody += "</tbody>";

  return `<div class="table-scroll"><table class="paper-table">${thead}${tbody}</table></div>`;
}

function renderAssetHtml(
  asset: DocumentAsset,
  imageDataUri: string | null,
  placementClass: string,
  originHint: string,
  isPrimaryImageCopy: boolean,
): string {
  const headerHtml = `
    <div class="asset-head">
      <span class="asset-badge">${escapeHtml(asset.kind === "figure" ? "FIGURE" : "TABLE")}</span>
      <span class="asset-label">${escapeHtml(asset.label)}</span>
      <span class="asset-page">p.${asset.page}</span>
      <span class="asset-origin">${escapeHtml(originHint)}</span>
    </div>
  `;

  const imgAttrs = isPrimaryImageCopy
    ? `src="${imageDataUri}" data-img-source="${escapeHtml(asset.id)}"`
    : `data-img-clone="${escapeHtml(asset.id)}"`;

  const bodyHtml =
    asset.kind === "figure"
      ? imageDataUri
        ? `<div class="figure-frame"><button type="button" class="figure-zoom-btn" data-open-asset="${escapeHtml(asset.id)}" aria-label="${escapeHtml(asset.label)} を拡大表示"><img ${imgAttrs} alt="${escapeHtml(asset.label)}" /></button></div>`
        : `<div class="figure-empty">画像データなし（${escapeHtml(asset.label)}）</div>`
      : renderTableHtml(asset);

  const captionJa = asset.caption_ja || asset.caption_en;
  const captionHtml = `
    <figcaption class="asset-caption">
      <div class="lang-en">${renderMathAndText(asset.caption_en)}</div>
      <div class="lang-ja">${renderMathAndText(captionJa)}</div>
    </figcaption>
  `;

  return `<figure class="asset-card ${placementClass}" data-asset-card="${escapeHtml(asset.id)}">${headerHtml}${bodyHtml}${captionHtml}</figure>`;
}

function renderBlockHtml(
  block: DocumentBlock,
  annotation?: BlockAnnotation,
  formulaImageUri?: string | null,
): string {
  const hlAttr =
    annotation && annotation.color !== "none"
      ? ` data-highlight="${escapeHtml(annotation.color)}"`
      : "";
  const noteHtml =
    annotation && annotation.noteMd.trim()
      ? `<aside class="block-note-card"><div class="block-note-label">研究メモ</div><div class="block-note-body">${renderSafeNoteMarkdown(annotation.noteMd)}</div></aside>`
      : "";

  if (block.id === "b_front") {
    return `
      <details class="references-panel" style="margin: 0 0 1.25rem;" id="b_front"${hlAttr}>
        <summary>著者・所属・書誌情報（原文）</summary>
        <div style="margin-top: 0.65rem; font-family: var(--font-serif); font-size: 0.85rem; color: var(--ink-muted); white-space: pre-line; line-height: 1.6;">${escapeHtml(block.source_en)}</div>
        ${noteHtml}
      </details>
    `;
  }

  if (block.kind === "heading") {
    const lvl = Math.min(4, Math.max(2, block.level ?? 2));
    return `
      <section class="block block-heading" id="${escapeHtml(block.id)}" data-page="${block.page}"${hlAttr}>
        <div class="bilingual-pair">
          <div class="lang-en"><h${lvl}>${renderMathAndText(block.source_en)}</h${lvl}></div>
          <div class="lang-ja"><h${lvl}>${renderMathAndText(block.target_ja || block.source_en)}</h${lvl}></div>
        </div>
        ${noteHtml}
      </section>
    `;
  }

  if (block.kind === "formula") {
    const formulaBody = formulaImageUri
      ? `<img class="formula-crop-img" src="${formulaImageUri}" alt="Formula p.${block.page}" />`
      : block.latex
        ? renderLatexToMathML(block.latex, true)
        : `<pre class="formula-fallback"><code>${escapeHtml(block.source_en)}</code></pre>`;
    return `
      <div class="block block-formula" id="${escapeHtml(block.id)}" data-page="${block.page}"${hlAttr}>
        ${formulaBody}
        ${noteHtml}
      </div>
    `;
  }

  if (block.kind === "code") {
    return `
      <div class="block block-code" id="${escapeHtml(block.id)}" data-page="${block.page}"${hlAttr}>
        <pre><code>${escapeHtml(block.source_en)}</code></pre>
        ${noteHtml}
      </div>
    `;
  }

  const cls = block.kind === "list_item" ? "block block-list-item" : "block block-paragraph";
  return `
    <div class="${cls}" id="${escapeHtml(block.id)}" data-page="${block.page}"${hlAttr}>
      <div class="bilingual-pair">
        <div class="lang-en"><p>${renderEnWithMentions(block.source_en, block.mentions)}</p></div>
        <div class="lang-ja"><p>${renderJaWithMentions(block.target_ja || block.source_en, block.mentions)}</p></div>
      </div>
      ${noteHtml}
    </div>
  `;
}

export async function exportPaperToStandaloneHtml(
  doc: DocumentIR,
  storage: StorageAdapter,
  annotations: BlockAnnotation[] = [],
): Promise<string> {
  const imageUriMap = new Map<string, string | null>();
  for (const asset of doc.assets) {
    imageUriMap.set(asset.id, await loadImageDataUri(storage, doc.paper_id, asset));
  }
  const formulaImageMap = new Map<string, string | null>();
  for (const block of doc.blocks) {
    if (block.kind === "formula" && block.image_path) {
      formulaImageMap.set(
        block.id,
        await loadAssetPathDataUri(storage, doc.paper_id, block.image_path),
      );
    }
  }

  const annotationByBlock = new Map<string, BlockAnnotation>();
  for (const ann of annotations) {
    if (ann.color !== "none" || ann.noteMd.trim() !== "") {
      annotationByBlock.set(ann.blockId, ann);
    }
  }
  const hasAnnotations = annotationByBlock.size > 0;

  const bodyBlocks = doc.blocks.filter((b) => b.kind !== "reference");
  const refBlocks = doc.blocks.filter((b) => b.kind === "reference");
  const bodyBlockIds = new Set(bodyBlocks.map((b) => b.id));

  const anchoredAfter = new Map<string, DocumentAsset[]>();
  const originalAfter = new Map<string, DocumentAsset[]>();
  const unplacedAnchoredAssets: DocumentAsset[] = [];
  const unplacedOriginalAssets: DocumentAsset[] = [];

  for (const asset of doc.assets) {
    const anchoredKey =
      asset.first_mention_block_id && bodyBlockIds.has(asset.first_mention_block_id)
        ? asset.first_mention_block_id
        : asset.original_after_block_id && bodyBlockIds.has(asset.original_after_block_id)
          ? asset.original_after_block_id
          : null;
    if (anchoredKey) {
      const list = anchoredAfter.get(anchoredKey) ?? [];
      list.push(asset);
      anchoredAfter.set(anchoredKey, list);
    } else {
      unplacedAnchoredAssets.push(asset);
    }

    if (asset.original_after_block_id && bodyBlockIds.has(asset.original_after_block_id)) {
      const origList = originalAfter.get(asset.original_after_block_id) ?? [];
      origList.push(asset);
      originalAfter.set(asset.original_after_block_id, origList);
    } else {
      unplacedOriginalAssets.push(asset);
    }
  }

  const tocHtml = doc.sections
    .filter((s) => !s.is_references)
    .map(
      (s) =>
        `<a class="toc-link toc-l${Math.min(3, s.level)}" href="#${escapeHtml(s.block_id)}"><span class="lang-en">${renderMathAndText(s.title_en)}</span><span class="lang-ja">${renderMathAndText(s.title_ja || s.title_en)}</span></a>`,
    )
    .join("");

  const renderedBlocks: string[] = [];
  for (const block of bodyBlocks) {
    renderedBlocks.push(
      renderBlockHtml(
        block,
        annotationByBlock.get(block.id),
        formulaImageMap.get(block.id) ?? null,
      ),
    );

    for (const asset of anchoredAfter.get(block.id) ?? []) {
      const hint =
        asset.first_mention_block_id === block.id ? "言及箇所の直下に配置" : "元の出現順";
      renderedBlocks.push(
        renderAssetHtml(
          asset,
          imageUriMap.get(asset.id) ?? null,
          "placement-anchored",
          hint,
          true,
        ),
      );
    }

    for (const asset of originalAfter.get(block.id) ?? []) {
      renderedBlocks.push(
        renderAssetHtml(
          asset,
          imageUriMap.get(asset.id) ?? null,
          "placement-original",
          "元の出現順",
          false,
        ),
      );
    }
  }

  for (const asset of unplacedAnchoredAssets) {
    renderedBlocks.push(
      renderAssetHtml(
        asset,
        imageUriMap.get(asset.id) ?? null,
        "placement-anchored",
        "末尾に配置",
        true,
      ),
    );
  }
  for (const asset of unplacedOriginalAssets) {
    const origHint = asset.original_after_block_id
      ? "元の出現順（参考文献後）"
      : "元の出現順（末尾）";
    renderedBlocks.push(
      renderAssetHtml(
        asset,
        imageUriMap.get(asset.id) ?? null,
        "placement-original",
        origHint,
        false,
      ),
    );
  }

  const referencesHtml =
    refBlocks.length > 0
      ? `
      <details class="references-panel" id="references">
        <summary>References（原文・翻訳対象外 / ${refBlocks.length} 件）</summary>
        <ol class="references-list">
          ${refBlocks.map((r) => `<li>${escapeHtml(r.source_en)}</li>`).join("")}
        </ol>
      </details>
    `
      : "";

  // Single-copy Base64 images in DOM + pre-rendered MathML captions in modal metadata.
  const modalAssetsPayload = escapeJsonForScript(
    doc.assets.map((asset) => ({
      id: asset.id,
      kind: asset.kind,
      label: asset.label,
      page: asset.page,
      hasImage: Boolean(imageUriMap.get(asset.id)),
      captionEnHtml: renderMathAndText(asset.caption_en),
      captionJaHtml: renderMathAndText(asset.caption_ja || asset.caption_en),
      tableHtml: asset.kind === "table" ? renderTableHtml(asset) : "",
    })),
  );

  const titleText = escapeHtml(doc.metadata.title_en || "Untitled Paper");
  const titleEnHtml = renderMathAndText(doc.metadata.title_en || "Untitled Paper");
  const titleJaHtml = doc.metadata.title_ja
    ? renderMathAndText(doc.metadata.title_ja)
    : "";
  const abstractHtml =
    doc.metadata.abstract_en || doc.metadata.abstract_ja
      ? `
      <section class="abstract-card">
        <div class="abstract-label">ABSTRACT / 要旨</div>
        <div class="bilingual-pair">
          <div class="lang-en"><p>${renderMathAndText(doc.metadata.abstract_en)}</p></div>
          <div class="lang-ja"><p>${renderMathAndText(doc.metadata.abstract_ja || doc.metadata.abstract_en)}</p></div>
        </div>
      </section>
    `
      : "";

  return `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
  <title>${titleText} — en-paper2jp 対訳HTML</title>
  <style>
    :root {
      --bg: #f8f7f4;
      --surface: #ffffff;
      --surface-soft: #f2efe9;
      --border: #e5e2da;
      --ink: #1c1917;
      --ink-muted: #57534e;
      --accent: #14535a;
      --accent-soft: #e6f0f1;
      --cite: #9a5b13;
      --cite-soft: #f8efe2;
      --font-sans: "Hiragino Kaku Gothic ProN", "Yu Gothic", "Noto Sans CJK JP", system-ui, sans-serif;
      --font-serif: Georgia, "Times New Roman", serif;
      --font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    * { box-sizing: border-box; }
    html { scroll-behavior: smooth; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--ink);
      font-family: var(--font-sans);
      line-height: 1.7;
    }
    .toolbar {
      position: sticky;
      top: 0;
      z-index: 30;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      padding: 0.7rem 1.25rem;
      background: rgba(248, 247, 244, 0.96);
      backdrop-filter: blur(8px);
      border-bottom: 1px solid var(--border);
    }
    .brand {
      font-weight: 700;
      font-size: 0.92rem;
      color: var(--accent);
      letter-spacing: 0.02em;
    }
    .controls {
      display: flex;
      flex-wrap: wrap;
      gap: 0.5rem;
      align-items: center;
    }
    .seg {
      display: inline-flex;
      border: 1px solid var(--border);
      background: var(--surface);
      border-radius: 7px;
      overflow: hidden;
    }
    .seg button {
      border: 0;
      background: transparent;
      color: var(--ink-muted);
      font: inherit;
      font-size: 0.78rem;
      padding: 0.36rem 0.65rem;
      cursor: pointer;
    }
    .seg button + button { border-left: 1px solid var(--border); }
    .seg button.active {
      background: var(--accent);
      color: #fff;
      font-weight: 600;
    }
    .page-shell {
      max-width: 1280px;
      margin: 0 auto;
      padding: 1.5rem 1.25rem 4rem;
      display: grid;
      grid-template-columns: 230px minmax(0, 1fr);
      gap: 1.5rem;
      align-items: start;
    }
    .toc {
      position: sticky;
      top: 4.5rem;
      max-height: calc(100vh - 6rem);
      overflow: auto;
      padding: 1rem;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
    }
    .toc-title {
      font-size: 0.75rem;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--ink-muted);
      margin-bottom: 0.6rem;
    }
    .toc-link {
      display: block;
      text-decoration: none;
      color: var(--ink-muted);
      font-size: 0.82rem;
      padding: 0.28rem 0.35rem;
      border-radius: 5px;
      line-height: 1.4;
    }
    .toc-link .lang-en { display: none; }
    body[data-lang="en"] .toc-link .lang-en { display: inline; }
    body[data-lang="en"] .toc-link .lang-ja { display: none; }
    .toc-link:hover { background: var(--surface-soft); color: var(--accent); }
    .toc-l2 { padding-left: 0.9rem; }
    .toc-l3 { padding-left: 1.45rem; font-size: 0.78rem; }
    main.paper { min-width: 0; }
    .paper-header {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 1.75rem 2rem;
      margin-bottom: 1.25rem;
    }
    .paper-meta {
      font-size: 0.78rem;
      color: var(--ink-muted);
      margin-bottom: 0.65rem;
    }
    .paper-header h1 {
      font-family: var(--font-serif);
      font-size: 1.65rem;
      line-height: 1.3;
      margin: 0 0 0.5rem;
      letter-spacing: -0.015em;
    }
    .paper-title-ja {
      font-size: 1.15rem;
      font-weight: 600;
      color: var(--accent);
      margin: 0;
    }
    .abstract-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 1.25rem 1.5rem;
      margin-bottom: 1.25rem;
    }
    .abstract-label {
      font-size: 0.72rem;
      letter-spacing: 0.1em;
      font-weight: 700;
      color: var(--accent);
      margin-bottom: 0.6rem;
    }
    .block {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 1rem 1.35rem;
      margin-bottom: 0.75rem;
      scroll-margin-top: 4.5rem;
    }
    .block-heading {
      background: transparent;
      border: 0;
      border-bottom: 1px solid var(--border);
      border-radius: 0;
      padding: 1.2rem 0.25rem 0.5rem;
      margin: 1rem 0 0.75rem;
    }
    .block-heading h2, .block-heading h3, .block-heading h4 {
      margin: 0;
      line-height: 1.35;
    }
    .bilingual-pair {
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
      gap: 1.5rem;
    }
    body[data-layout="interleaved"] .bilingual-pair {
      grid-template-columns: minmax(0, 1fr);
      gap: 0.55rem;
    }
    body[data-lang="en"] .lang-ja { display: none; }
    body[data-lang="ja"] .lang-en { display: none; }
    body[data-lang="en"] .bilingual-pair,
    body[data-lang="ja"] .bilingual-pair {
      grid-template-columns: minmax(0, 1fr);
    }
    .lang-en {
      font-family: var(--font-serif);
      font-size: 0.98rem;
      line-height: 1.68;
      color: #262320;
    }
    .lang-ja {
      font-family: var(--font-sans);
      font-size: 0.94rem;
      line-height: 1.82;
      color: var(--ink);
    }
    .cell-neutral {
      font-family: var(--font-sans);
      font-variant-numeric: tabular-nums;
      color: var(--ink);
    }
    .lang-en p, .lang-ja p { margin: 0; }
    .math-display { display: block; overflow-x: auto; margin: 0.45rem 0; text-align: center; }
    math annotation { display: none; }
    .block-formula {
      overflow-x: auto;
      text-align: center;
      padding: 1.15rem;
      font-size: 1.05rem;
    }
    .block-code pre {
      margin: 0;
      overflow-x: auto;
      font-family: var(--font-mono);
      font-size: 0.85rem;
      background: var(--surface-soft);
      padding: 0.9rem;
      border-radius: 6px;
    }
    .cite-chip {
      display: inline-flex;
      align-items: center;
      border: 1px solid rgba(154, 91, 19, 0.3);
      background: var(--cite-soft);
      color: var(--cite);
      border-radius: 4px;
      padding: 0.02rem 0.36rem;
      font: 600 0.82em var(--font-sans);
      cursor: pointer;
      vertical-align: baseline;
      margin: 0 0.1em;
    }
    .cite-chip:hover { background: #efd9bc; }
    .cite-chip-group { display: inline-flex; flex-wrap: wrap; gap: 0.25rem; margin-left: 0.25rem; }
    .asset-card {
      margin: 0.95rem 0 1.2rem;
      padding: 1.1rem 1.25rem;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      box-shadow: 0 2px 10px rgba(28, 25, 23, 0.04);
    }
    body[data-figures="anchored"] .placement-original { display: none; }
    body[data-figures="original"] .placement-anchored { display: none; }
    .asset-head {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.5rem;
      margin-bottom: 0.7rem;
      font-size: 0.8rem;
    }
    .asset-badge {
      background: var(--accent-soft);
      color: var(--accent);
      font-weight: 700;
      font-size: 0.7rem;
      padding: 0.16rem 0.45rem;
      border-radius: 4px;
      letter-spacing: 0.06em;
    }
    .asset-label { font-weight: 700; }
    .asset-page { color: var(--ink-muted); }
    .asset-origin { margin-left: auto; color: var(--cite); font-size: 0.74rem; }
    .figure-frame {
      text-align: center;
      background: #fff;
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 0.65rem;
    }
    .figure-zoom-btn {
      border: 0;
      background: transparent;
      padding: 0;
      margin: 0;
      cursor: zoom-in;
      display: inline-block;
      max-width: 100%;
    }
    .figure-frame img {
      max-width: 100%;
      max-height: 520px;
      height: auto;
      display: block;
      border-radius: 4px;
    }
    .figure-empty {
      padding: 1rem;
      background: var(--surface-soft);
      border-radius: 6px;
      color: var(--ink-muted);
      font-size: 0.85rem;
      text-align: center;
    }
    .asset-caption {
      margin-top: 0.75rem;
      display: grid;
      gap: 0.35rem;
      font-size: 0.86rem;
      color: var(--ink-muted);
    }
    .table-scroll { overflow-x: auto; }
    .paper-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 0.84rem;
    }
    .paper-table th, .paper-table td {
      border: 1px solid var(--border);
      padding: 0.45rem 0.65rem;
      text-align: left;
      vertical-align: top;
    }
    .paper-table th { background: var(--surface-soft); font-weight: 600; }
    .cell-ja { font-size: 0.82rem; color: var(--ink-muted); margin-top: 0.2rem; }
    .references-panel {
      margin-top: 1.5rem;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 0.9rem 1.25rem;
    }
    .references-panel summary {
      cursor: pointer;
      font-weight: 600;
      color: var(--ink-muted);
      font-size: 0.9rem;
    }
    .references-list {
      margin: 0.85rem 0 0;
      padding-left: 1.35rem;
      font-family: var(--font-serif);
      font-size: 0.85rem;
      color: var(--ink-muted);
      line-height: 1.55;
    }
    .modal-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(28, 25, 23, 0.62);
      display: none;
      align-items: center;
      justify-content: center;
      padding: 1.25rem;
      z-index: 60;
    }
    .modal-backdrop.open { display: flex; }
    .modal-card {
      background: var(--surface);
      border-radius: 12px;
      max-width: 960px;
      width: 100%;
      max-height: 90vh;
      overflow: auto;
      padding: 1.25rem 1.5rem;
    }
    .modal-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 0.75rem;
    }
    .modal-close {
      border: 1px solid var(--border);
      background: var(--surface-soft);
      border-radius: 6px;
      padding: 0.3rem 0.65rem;
      cursor: pointer;
      font: inherit;
      font-size: 0.82rem;
    }
    .modal-body img { max-width: 100%; height: auto; display: block; margin: 0 auto 0.75rem; }
    .toggle-btn {
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--ink-muted);
      font: inherit;
      font-size: 0.78rem;
      padding: 0.36rem 0.7rem;
      border-radius: 7px;
      cursor: pointer;
    }
    .toggle-btn.active {
      background: var(--accent-soft);
      border-color: rgba(20, 83, 90, 0.3);
      color: var(--accent);
      font-weight: 600;
    }
    .block[data-highlight="yellow"] { background: #fdf6dc; border-color: #e4cc73; }
    .block[data-highlight="teal"] { background: #e8f3f2; border-color: #8ebcb9; }
    .block[data-highlight="rose"] { background: #faecec; border-color: #dfb0b0; }
    .block[data-highlight="blue"] { background: #ebf2fa; border-color: #a6c1e0; }
    .block-note-card {
      margin-top: 0.85rem;
      padding: 0.65rem 0.9rem;
      background: rgba(255, 255, 255, 0.76);
      border-left: 3px solid var(--accent);
      border-radius: 0 6px 6px 0;
      font-size: 0.86rem;
      color: var(--ink);
    }
    .block-note-label {
      font-size: 0.7rem;
      font-weight: 700;
      letter-spacing: 0.06em;
      color: var(--accent);
      margin-bottom: 0.25rem;
    }
    .block-note-body p { margin: 0 0 0.25rem; }
    .block-note-body p:last-child { margin-bottom: 0; }
    .block-note-body ul { margin: 0.25rem 0; padding-left: 1.25rem; }
    .block-note-body code {
      font-family: var(--font-mono);
      font-size: 0.82em;
      background: var(--surface-soft);
      padding: 0.05rem 0.28rem;
      border-radius: 4px;
    }
    .note-gap { height: 0.35rem; }
    body.hide-annotations .block[data-highlight] {
      background: var(--surface);
      border-color: var(--border);
    }
    body.hide-annotations .block-heading[data-highlight] {
      background: transparent;
      border-color: transparent;
      border-bottom-color: var(--border);
    }
    body.hide-annotations .block-note-card { display: none; }
    body.filter-annotations .block:not([data-highlight]):not(:has(.block-note-card)) { display: none; }
    .formula-crop-img { max-width: 100%; height: auto; display: block; margin: 0 auto; }
    .formula-fallback { margin: 0; font-family: var(--font-mono); font-size: 0.86rem; overflow-x: auto; }
    .toolbar-search {
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--ink);
      font: inherit;
      font-size: 0.78rem;
      padding: 0.32rem 0.55rem;
      border-radius: 7px;
      width: 165px;
    }
    .toolbar-search-count { font-size: 0.74rem; color: var(--ink-muted); white-space: nowrap; }
    .block.search-dim { opacity: 0.38; }
    .block.search-hit { border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent-soft); }
    @media (max-width: 920px) {
      .page-shell { grid-template-columns: 1fr; }
      .toc { position: static; max-height: none; }
      .bilingual-pair { grid-template-columns: 1fr; gap: 0.55rem; }
    }
    @media print {
      .toolbar, .toc, .modal-backdrop { display: none !important; }
      body {
        background: #fff;
        print-color-adjust: exact;
        -webkit-print-color-adjust: exact;
      }
      .page-shell { display: block; padding: 0; }
      .paper-header, .abstract-card { border-color: #d6d3cd; box-shadow: none; }
      .block, .asset-card { border-color: #d6d3cd; box-shadow: none; }
    }
  </style>
</head>
<body data-layout="side-by-side" data-lang="both" data-figures="anchored">
  <header class="toolbar">
    <div class="brand">en-paper2jp · オフライン対訳HTML</div>
    <div class="controls">
      <div class="seg" role="group" aria-label="レイアウト">
        <button type="button" class="active" aria-pressed="true" data-set-layout="side-by-side">左右並列</button>
        <button type="button" aria-pressed="false" data-set-layout="interleaved">上下交互</button>
      </div>
      <div class="seg" role="group" aria-label="表示言語">
        <button type="button" class="active" aria-pressed="true" data-set-lang="both">日英対訳</button>
        <button type="button" aria-pressed="false" data-set-lang="en">英語のみ</button>
        <button type="button" aria-pressed="false" data-set-lang="ja">日本語のみ</button>
      </div>
      <div class="seg" role="group" aria-label="図表配置">
        <button type="button" class="active" aria-pressed="true" data-set-figures="anchored">言及箇所付近</button>
        <button type="button" aria-pressed="false" data-set-figures="original">元の出現順</button>
      </div>
      <input type="search" class="toolbar-search" id="doc-search" placeholder="本文内を検索..." aria-label="本文内を検索" />
      <span class="toolbar-search-count" id="doc-search-count"></span>
      ${hasAnnotations ? '<button type="button" class="toggle-btn active" aria-pressed="true" data-toggle-annotations="true">メモ・ハイライト</button><button type="button" class="toggle-btn" aria-pressed="false" data-filter-annotations="true">注釈のみ</button>' : ""}
    </div>
  </header>

  <div class="page-shell">
    <aside class="toc" aria-label="目次">
      <div class="toc-title">Contents</div>
      ${tocHtml || '<div class="toc-link">目次なし</div>'}
    </aside>
    <main class="paper">
      <header class="paper-header">
        <div class="paper-meta">
          ${doc.metadata.page_count} pages · Parser: ${escapeHtml(doc.metadata.parser_backend)} · Translator: ${escapeHtml(doc.metadata.translation_model)} (${doc.metadata.translation_style === "plain" ? "だ・である調" : "です・ます調"})
        </div>
        <h1>${titleEnHtml}</h1>
        ${titleJaHtml ? `<p class="paper-title-ja">${titleJaHtml}</p>` : ""}
      </header>
      ${abstractHtml}
      ${renderedBlocks.join("\n")}
      ${referencesHtml}
    </main>
  </div>

  <div class="modal-backdrop" id="asset-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
    <div class="modal-card">
      <div class="modal-head">
        <strong id="modal-title">図表プレビュー</strong>
        <button type="button" class="modal-close" id="modal-close">閉じる</button>
      </div>
      <div class="modal-body" id="modal-body"></div>
    </div>
  </div>

  <script>
    (function () {
      var assets = ${modalAssetsPayload};
      var assetMap = Object.create(null);
      for (var i = 0; i < assets.length; i++) assetMap[assets[i].id] = assets[i];

      function findSourceImage(id) {
        var imgs = document.querySelectorAll('img[data-img-source]');
        for (var j = 0; j < imgs.length; j++) {
          if (imgs[j].getAttribute('data-img-source') === id) return imgs[j];
        }
        return null;
      }

      // Hydrate secondary original-order figure slots from single-copy anchored Base64 images.
      var clones = document.querySelectorAll('img[data-img-clone]');
      for (var k = 0; k < clones.length; k++) {
        var cloneId = clones[k].getAttribute('data-img-clone');
        var srcImg = findSourceImage(cloneId);
        if (srcImg && srcImg.src) clones[k].src = srcImg.src;
      }

      function bindGroup(attr, bodyAttr) {
        var buttons = document.querySelectorAll('[' + attr + ']');
        buttons.forEach(function (btn) {
          btn.addEventListener('click', function () {
            var val = btn.getAttribute(attr);
            document.body.setAttribute(bodyAttr, val);
            buttons.forEach(function (b) {
              var active = b === btn;
              b.classList.toggle('active', active);
              b.setAttribute('aria-pressed', active ? 'true' : 'false');
            });
          });
        });
      }
      bindGroup('data-set-layout', 'data-layout');
      bindGroup('data-set-lang', 'data-lang');
      bindGroup('data-set-figures', 'data-figures');

      var notesBtn = document.querySelector('[data-toggle-annotations]');
      if (notesBtn) {
        notesBtn.addEventListener('click', function () {
          var hidden = document.body.classList.toggle('hide-annotations');
          notesBtn.classList.toggle('active', !hidden);
          notesBtn.setAttribute('aria-pressed', hidden ? 'false' : 'true');
        });
      }

      var filterBtn = document.querySelector('[data-filter-annotations]');
      if (filterBtn) {
        filterBtn.addEventListener('click', function () {
          var active = document.body.classList.toggle('filter-annotations');
          filterBtn.classList.toggle('active', active);
          filterBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
        });
      }

      var searchInput = document.getElementById('doc-search');
      var searchCount = document.getElementById('doc-search-count');
      if (searchInput && searchCount) {
        var allBlocks = Array.prototype.slice.call(document.querySelectorAll('main.paper .block'));
        var matches = [];
        var matchIdx = -1;
        function applySearch() {
          var q = (searchInput.value || '').trim().toLowerCase();
          matches = [];
          matchIdx = -1;
          for (var i = 0; i < allBlocks.length; i++) {
            var el = allBlocks[i];
            el.classList.remove('search-hit');
            if (!q) {
              el.classList.remove('search-dim');
              continue;
            }
            var txt = (el.textContent || '').toLowerCase();
            if (txt.indexOf(q) !== -1) {
              el.classList.remove('search-dim');
              matches.push(el);
            } else {
              el.classList.add('search-dim');
            }
          }
          if (!q) {
            searchCount.textContent = '';
            return;
          }
          if (matches.length === 0) {
            searchCount.textContent = '0件';
            return;
          }
          matchIdx = 0;
          matches[0].classList.add('search-hit');
          searchCount.textContent = '1/' + matches.length;
        }
        searchInput.addEventListener('input', applySearch);
        searchInput.addEventListener('keydown', function (ev) {
          if (ev.key === 'Enter' && matches.length > 0) {
            ev.preventDefault();
            matches[matchIdx].classList.remove('search-hit');
            matchIdx = (matchIdx + (ev.shiftKey ? -1 : 1) + matches.length) % matches.length;
            matches[matchIdx].classList.add('search-hit');
            matches[matchIdx].scrollIntoView({ behavior: 'smooth', block: 'center' });
            searchCount.textContent = (matchIdx + 1) + '/' + matches.length;
          } else if (ev.key === 'Escape') {
            searchInput.value = '';
            applySearch();
          }
        });
      }

      var modal = document.getElementById('asset-modal');
      var modalTitle = document.getElementById('modal-title');
      var modalBody = document.getElementById('modal-body');
      var modalClose = document.getElementById('modal-close');
      var lastFocused = null;

      function closeModal() {
        modal.classList.remove('open');
        if (lastFocused && lastFocused.focus) lastFocused.focus();
        lastFocused = null;
      }

      function openAsset(id) {
        var asset = assetMap[id];
        if (!asset) return;
        lastFocused = document.activeElement;
        modalTitle.textContent = asset.label + ' (p.' + asset.page + ')';
        modalBody.innerHTML = '';
        if (asset.kind === 'figure') {
          var sourceImg = findSourceImage(id);
          if (sourceImg && sourceImg.src) {
            var img = document.createElement('img');
            img.src = sourceImg.src;
            img.alt = asset.label;
            modalBody.appendChild(img);
          } else {
            var empty = document.createElement('div');
            empty.className = 'figure-empty';
            empty.textContent = '画像データなし（' + asset.label + '）';
            modalBody.appendChild(empty);
          }
        } else if (asset.kind === 'table' && asset.tableHtml) {
          var wrap = document.createElement('div');
          wrap.innerHTML = asset.tableHtml;
          modalBody.appendChild(wrap);
        }
        var capWrap = document.createElement('div');
        capWrap.className = 'asset-caption';
        var capEn = document.createElement('div');
        capEn.className = 'lang-en';
        capEn.innerHTML = asset.captionEnHtml;
        var capJa = document.createElement('div');
        capJa.className = 'lang-ja';
        capJa.innerHTML = asset.captionJaHtml;
        capWrap.appendChild(capEn);
        capWrap.appendChild(capJa);
        modalBody.appendChild(capWrap);
        modal.classList.add('open');
        modalClose.focus();
      }

      document.addEventListener('click', function (ev) {
        var target = ev.target.closest ? ev.target.closest('[data-open-asset]') : null;
        if (target) openAsset(target.getAttribute('data-open-asset'));
      });
      modalClose.addEventListener('click', closeModal);
      modal.addEventListener('click', function (ev) {
        if (ev.target === modal) closeModal();
      });
      document.addEventListener('keydown', function (ev) {
        if (ev.key === 'Escape' && modal.classList.contains('open')) closeModal();
      });
    })();
  </script>
</body>
</html>`;
}
