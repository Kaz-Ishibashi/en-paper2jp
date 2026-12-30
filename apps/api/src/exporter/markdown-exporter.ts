import type { BlockAnnotation, DocumentAsset, DocumentIR } from "@en-paper2jp/schema";
import { extractPaperCitationMetadata } from "./bibtex.js";

const COLOR_LABEL: Record<BlockAnnotation["color"], string> = {
  none: "",
  yellow: "重要",
  teal: "新規性",
  rose: "疑問・課題",
  blue: "手法・結果",
};

function escapeGfmCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

function buildFrontmatter(
  doc: DocumentIR,
  options: { tags: string[]; originalFilename: string; mode: "full" | "notes" },
): string {
  const cite = extractPaperCitationMetadata(doc);
  const lines: string[] = [
    "---",
    `title: ${JSON.stringify(doc.metadata.title_en)}`,
  ];
  if (doc.metadata.title_ja) {
    lines.push(`title_ja: ${JSON.stringify(doc.metadata.title_ja)}`);
  }
  if (cite.doi) {
    lines.push(`doi: ${JSON.stringify(cite.doi)}`);
  }
  if (cite.arxivId) {
    lines.push(`arxiv: ${JSON.stringify(cite.arxivId)}`);
  }
  lines.push(`pages: ${doc.metadata.page_count}`);
  lines.push(`mode: ${JSON.stringify(options.mode)}`);
  lines.push(`source_file: ${JSON.stringify(options.originalFilename)}`);
  if (options.tags.length > 0) {
    lines.push(`tags: [${options.tags.map((t) => JSON.stringify(t)).join(", ")}]`);
  }
  lines.push(`exported_at: ${JSON.stringify(new Date().toISOString())}`);
  lines.push("---");
  return lines.join("\n");
}

function formatAnnotationCallout(ann: BlockAnnotation | undefined): string {
  if (!ann) return "";
  const parts: string[] = [];
  if (ann.color !== "none") {
    parts.push(`**ハイライト:** ${COLOR_LABEL[ann.color]}`);
  }
  if (ann.noteMd.trim()) {
    const quotedNote = ann.noteMd
      .trim()
      .split(/\r?\n/)
      .map((l) => `> ${l}`)
      .join("\n");
    parts.push(`> [!note] 研究メモ\n${quotedNote}`);
  }
  return parts.join("\n\n");
}

function renderAssetMarkdown(asset: DocumentAsset): string {
  const lines: string[] = [`#### ${asset.label} (p.${asset.page})`];
  if (asset.kind === "table") {
    const headersEn = asset.table_headers_en;
    const headersJa = asset.table_headers_ja;
    const maxCols = Math.max(
      headersEn.length,
      headersJa.length,
      ...asset.table_rows_en.map((r) => r.length),
      ...asset.table_rows_ja.map((r) => r.length),
      0,
    );
    if (maxCols > 0) {
      const hdr = Array.from({ length: maxCols }, (_, i) => {
        const en = headersEn[i] ?? "";
        const ja = headersJa[i] ?? "";
        return escapeGfmCell(ja && ja !== en ? `${en} / ${ja}` : en || ja);
      });
      lines.push(`| ${hdr.join(" | ")} |`);
      lines.push(`| ${Array.from({ length: maxCols }, () => "---").join(" | ")} |`);
      const rowCount = Math.max(asset.table_rows_en.length, asset.table_rows_ja.length);
      for (let r = 0; r < rowCount; r++) {
        const rowEn = asset.table_rows_en[r] ?? [];
        const rowJa = asset.table_rows_ja[r] ?? [];
        const cells = Array.from({ length: maxCols }, (_, c) => {
          const en = rowEn[c] ?? "";
          const ja = rowJa[c] ?? "";
          return escapeGfmCell(ja && ja !== en ? `${en} / ${ja}` : en || ja);
        });
        lines.push(`| ${cells.join(" | ")} |`);
      }
      lines.push("");
    }
  }
  if (asset.caption_en) {
    lines.push(`- **EN:** ${asset.caption_en}`);
  }
  if (asset.caption_ja && asset.caption_ja !== asset.caption_en) {
    lines.push(`- **JA:** ${asset.caption_ja}`);
  }
  return lines.join("\n");
}

export function exportPaperToMarkdown(
  doc: DocumentIR,
  options: {
    mode: "full" | "notes";
    annotations: BlockAnnotation[];
    tags: string[];
    originalFilename: string;
    includeNotes: boolean;
  },
): string {
  const annMap = new Map<string, BlockAnnotation>();
  for (const ann of options.annotations) {
    if (ann.color !== "none" || ann.noteMd.trim()) {
      annMap.set(ann.blockId, ann);
    }
  }
  const sectionById = new Map(doc.sections.map((s) => [s.id, s]));

  const out: string[] = [buildFrontmatter(doc, options), ""];
  out.push(`# ${doc.metadata.title_en}`);
  if (doc.metadata.title_ja) {
    out.push("");
    out.push(`**${doc.metadata.title_ja}**`);
  }

  if (options.mode === "notes") {
    out.push("");
    out.push("## ハイライト・研究メモ抜粋");
    const annotatedBlocks = doc.blocks.filter((b) => annMap.has(b.id));
    if (annotatedBlocks.length === 0) {
      out.push("");
      out.push("保存されたハイライト・研究メモはありません。");
      return out.join("\n") + "\n";
    }

    let lastSectionId: string | null | undefined;
    for (const block of annotatedBlocks) {
      const ann = annMap.get(block.id)!;
      if (block.section_id !== lastSectionId) {
        const sec = block.section_id ? sectionById.get(block.section_id) : undefined;
        out.push("");
        out.push(`### ${sec ? sec.title_ja || sec.title_en : "その他"}`);
        lastSectionId = block.section_id;
      }
      out.push("");
      const badge = ann.color !== "none" ? `[${COLOR_LABEL[ann.color]}] ` : "";
      out.push(`- **${badge}p.${block.page}** (\`${block.id}\`)`);
      out.push(`  > ${block.source_en.replace(/\r?\n/g, "\n  > ")}`);
      if (block.target_ja && block.target_ja !== block.source_en) {
        out.push("");
        out.push(`  > ${block.target_ja.replace(/\r?\n/g, "\n  > ")}`);
      }
      if (ann.noteMd.trim()) {
        out.push("");
        out.push(
          ann.noteMd
            .trim()
            .split(/\r?\n/)
            .map((l) => `  > ${l}`)
            .join("\n")
            .replace(/^ {2}> /, "  > [!note] 研究メモ\n  > "),
        );
      }
    }
    return out.join("\n") + "\n";
  }

  if (doc.metadata.abstract_en || doc.metadata.abstract_ja) {
    out.push("");
    out.push("## Abstract / 要旨");
    if (doc.metadata.abstract_en) {
      out.push("");
      out.push(`> ${doc.metadata.abstract_en.replace(/\r?\n/g, "\n> ")}`);
    }
    if (doc.metadata.abstract_ja) {
      out.push("");
      out.push(doc.metadata.abstract_ja);
    }
  }

  const assetsAfter = new Map<string, DocumentAsset[]>();
  const trailingAssets: DocumentAsset[] = [];
  const bodyIds = new Set(doc.blocks.filter((b) => b.kind !== "reference").map((b) => b.id));
  for (const asset of doc.assets) {
    if (asset.original_after_block_id && bodyIds.has(asset.original_after_block_id)) {
      const list = assetsAfter.get(asset.original_after_block_id) ?? [];
      list.push(asset);
      assetsAfter.set(asset.original_after_block_id, list);
    } else {
      trailingAssets.push(asset);
    }
  }

  const bodyBlocks = doc.blocks.filter((b) => b.kind !== "reference");
  const refBlocks = doc.blocks.filter((b) => b.kind === "reference");

  for (const block of bodyBlocks) {
    if (block.id === "b_front") continue;
    out.push("");
    if (block.kind === "heading") {
      const hashes = "#".repeat(Math.min(6, Math.max(2, (block.level ?? 1) + 1)));
      const label =
        block.target_ja && block.target_ja !== block.source_en
          ? `${block.source_en} — ${block.target_ja}`
          : block.source_en;
      out.push(`${hashes} ${label}`);
    } else if (block.kind === "formula") {
      if (block.latex) {
        out.push(`$$\n${block.latex}\n$$`);
      } else {
        out.push(`> [Formula p.${block.page}] ${block.source_en}`);
      }
    } else if (block.kind === "code") {
      out.push("```\n" + block.source_en + "\n```");
    } else if (block.kind === "list_item") {
      out.push(`- ${block.source_en}`);
      if (block.target_ja && block.target_ja !== block.source_en) {
        out.push(`  - ${block.target_ja}`);
      }
    } else {
      out.push(block.source_en);
      if (block.target_ja && block.target_ja !== block.source_en) {
        out.push("");
        out.push(block.target_ja);
      }
    }

    if (options.includeNotes) {
      const noteText = formatAnnotationCallout(annMap.get(block.id));
      if (noteText) {
        out.push("");
        out.push(noteText);
      }
    }

    for (const asset of assetsAfter.get(block.id) ?? []) {
      out.push("");
      out.push(renderAssetMarkdown(asset));
    }
  }

  for (const asset of trailingAssets) {
    out.push("");
    out.push(renderAssetMarkdown(asset));
  }

  if (refBlocks.length > 0) {
    out.push("");
    out.push("## References");
    for (const ref of refBlocks) {
      out.push(`- ${ref.source_en}`);
    }
  }

  return out.join("\n") + "\n";
}
