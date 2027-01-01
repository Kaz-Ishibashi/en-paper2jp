import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { DocumentIR } from "@en-paper2jp/schema";
import {
  exportPaperToStandaloneHtml,
  renderMathAndText,
  renderSafeNoteMarkdown,
} from "../src/exporter/html-exporter.js";
import { LocalVolumeStorage } from "../src/storage/local.js";

// Minimal 1x1 PNG buffer
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

describe("exportPaperToStandaloneHtml", () => {
  it("produces self-contained offline HTML with Base64 PNG, MathML, toggles, and XSS escaping", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paper2jp-exp-"));
    try {
      const storage = new LocalVolumeStorage(tmpDir);
      await storage.putBuffer("papers/p1/assets/fig_1.png", TINY_PNG);

      const doc: DocumentIR = {
        schema_version: "1.0",
        paper_id: "p1",
        metadata: {
          title_en: "Test Paper <script>alert(1)</script>",
          title_ja: "テスト論文",
          abstract_en: "Abstract with inline math $E = mc^2$.",
          abstract_ja: "インライン数式 $E = mc^2$ を含む要旨である。",
          page_count: 2,
          parser_backend: "lightweight",
          translator_backend: "mock",
          translation_model: "mock-plamo-3",
          translation_style: "plain",
        },
        sections: [
          {
            id: "sec_1",
            level: 1,
            title_en: "1. Introduction",
            title_ja: "1. はじめに",
            block_id: "b_1",
            is_references: false,
          },
          {
            id: "sec_ref",
            level: 1,
            title_en: "References",
            title_ja: "References",
            block_id: "b_ref_head",
            is_references: true,
          },
        ],
        blocks: [
          {
            id: "b_1",
            order: 0,
            kind: "heading",
            level: 1,
            section_id: "sec_1",
            page: 1,
            source_en: "1. Introduction",
            target_ja: "1. はじめに",
            latex: null,
            skip_translation: false,
            mentions: [],
          },
          {
            id: "b_2",
            order: 1,
            kind: "paragraph",
            level: null,
            section_id: "sec_1",
            page: 1,
            source_en: "As shown in Fig. 1 and <img src=x onerror=alert(1)>.",
            target_ja: "図1に示すとおりである。",
            latex: null,
            skip_translation: false,
            mentions: [{ asset_id: "fig_1", label: "Fig. 1", start: 12, end: 18 }],
          },
          {
            id: "b_3",
            order: 2,
            kind: "formula",
            level: null,
            section_id: "sec_1",
            page: 1,
            source_en: "a^2 + b^2 = c^2",
            target_ja: "",
            latex: "a^2 + b^2 = c^2",
            skip_translation: true,
            mentions: [],
          },
          {
            id: "b_ref_head",
            order: 3,
            kind: "heading",
            level: 1,
            section_id: "sec_ref",
            page: 2,
            source_en: "References",
            target_ja: "References",
            latex: null,
            skip_translation: true,
            mentions: [],
          },
          {
            id: "b_ref_1",
            order: 4,
            kind: "reference",
            level: null,
            section_id: "sec_ref",
            page: 2,
            source_en: "[1] Vaswani et al., Attention Is All You Need, 2017.",
            target_ja: "",
            latex: null,
            skip_translation: true,
            mentions: [],
          },
        ],
        assets: [
          {
            id: "fig_1",
            kind: "figure",
            label: "Fig. 1",
            canonical_key: "figure:1",
            original_after_block_id: "b_3",
            first_mention_block_id: "b_2",
            page: 2,
            caption_en: "Fig. 1: Architecture overview.",
            caption_ja: "図1: アーキテクチャ概要。",
            image_path: "fig_1.png",
            table_headers_en: [],
            table_headers_ja: [],
            table_rows_en: [],
            table_rows_ja: [],
          },
        ],
      };

      const html = await exportPaperToStandaloneHtml(doc, storage);

      expect(html).toContain("data:image/png;base64,");
      expect(html).toContain("<math");
      expect(html).toContain("言及箇所の直下に配置");
      expect(html).toContain("placement-original");
      expect(html).not.toContain('"imageDataUri"');
      expect(html).toContain("data-set-figures");
      expect(html).toContain("References（原文・翻訳対象外 / 1 件）");
      expect(html).not.toContain("<script>alert(1)</script>");
      expect(html).not.toContain("<img src=x onerror=alert(1)>");
      expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
      // Zero external CDN script or stylesheet tags
      expect(html).not.toMatch(/<script[^>]+src=["']https?:\/\//i);
      expect(html).not.toMatch(/<link[^>]+href=["']https?:\/\//i);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("renders collapsed b_front block as a details element", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paper2jp-front-"));
    try {
      const storage = new LocalVolumeStorage(tmpDir);
      const doc: DocumentIR = {
        schema_version: "1.0",
        paper_id: "p_front",
        metadata: {
          title_en: "Front Matter Test",
          title_ja: "前付けテスト",
          abstract_en: "Abstract.",
          abstract_ja: "要旨。",
          page_count: 1,
          parser_backend: "docling",
          translator_backend: "mock",
          translation_model: "mock-plamo-3",
          translation_style: "plain",
        },
        sections: [],
        blocks: [
          {
            id: "b_front",
            order: 0,
            kind: "paragraph",
            level: null,
            section_id: null,
            page: 1,
            source_en: "Jane Doe\nUniversity Hospital",
            target_ja: "Jane Doe\nUniversity Hospital",
            latex: null,
            skip_translation: true,
            mentions: [],
          },
        ],
        assets: [],
      };
      const html = await exportPaperToStandaloneHtml(doc, storage);
      expect(html).toContain('<details class="references-panel"');
      expect(html).toContain('id="b_front"');
      expect(html).toContain("著者・所属・書誌情報（原文）");
      expect(html).toContain("Jane Doe\nUniversity Hospital");
      expect(html).not.toContain('data-toggle-annotations="true"');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("embeds highlight colors, XSS-safe Markdown notes, and annotation toggle", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paper2jp-notes-"));
    try {
      const storage = new LocalVolumeStorage(tmpDir);
      const doc: DocumentIR = {
        schema_version: "1.0",
        paper_id: "p_notes",
        metadata: {
          title_en: "Annotated Paper",
          title_ja: "注釈付き論文",
          abstract_en: "",
          abstract_ja: "",
          page_count: 1,
          parser_backend: "lightweight",
          translator_backend: "mock",
          translation_model: "mock-plamo-3",
          translation_style: "plain",
        },
        sections: [],
        blocks: [
          {
            id: "b_1",
            order: 0,
            kind: "paragraph",
            level: null,
            section_id: null,
            page: 1,
            source_en: "Key finding.",
            target_ja: "主要な発見である。",
            latex: null,
            skip_translation: false,
            mentions: [],
          },
        ],
        assets: [],
      };
      const html = await exportPaperToStandaloneHtml(doc, storage, [
        {
          id: "00000000-0000-0000-0000-000000000001",
          paperId: "p_notes",
          userId: "00000000-0000-0000-0000-000000000002",
          blockId: "b_1",
          color: "yellow",
          noteMd: "**重要**な点\n- `AUC = 0.92`\n- <script>alert(1)</script>",
          createdAt: "2026-12-29T00:00:00.000Z",
          updatedAt: "2026-12-29T00:00:00.000Z",
        },
      ]);
      expect(html).toContain('data-highlight="yellow"');
      expect(html).toContain("block-note-card");
      expect(html).toContain("<strong>重要</strong>な点");
      expect(html).toContain("<li><code>AUC = 0.92</code></li>");
      expect(html).not.toContain("<script>alert(1)</script>");
      expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
      expect(html).toContain('data-toggle-annotations="true"');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("renders numeric/untranslated table cells as cell-neutral, deduplicates Base64 images, and sets CSP", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paper2jp-p25-"));
    try {
      const storage = new LocalVolumeStorage(tmpDir);
      await storage.putBuffer("papers/p25/assets/fig_1.png", TINY_PNG);

      const doc: DocumentIR = {
        schema_version: "1.0",
        paper_id: "p25",
        metadata: {
          title_en: "Phase 2.5 Export",
          title_ja: "Phase 2.5 出力",
          abstract_en: "",
          abstract_ja: "",
          page_count: 1,
          parser_backend: "docling",
          translator_backend: "mock",
          translation_model: "mock-plamo-3",
          translation_style: "plain",
        },
        sections: [],
        blocks: [
          {
            id: "b_1",
            order: 0,
            kind: "paragraph",
            level: null,
            section_id: null,
            page: 1,
            source_en: "See Fig. 1 and Table 1.",
            target_ja: "図1および表1を参照。",
            latex: null,
            skip_translation: false,
            mentions: [
              { asset_id: "fig_1", label: "Fig. 1", start: 4, end: 10 },
              { asset_id: "tab_1", label: "Table 1", start: 15, end: 22 },
            ],
          },
          {
            id: "b_2",
            order: 1,
            kind: "paragraph",
            level: null,
            section_id: null,
            page: 1,
            source_en: "Following paragraph.",
            target_ja: "後続段落である。",
            latex: null,
            skip_translation: false,
            mentions: [],
          },
        ],
        assets: [
          {
            id: "fig_1",
            kind: "figure",
            label: "Fig. 1",
            canonical_key: "figure:1",
            original_after_block_id: "b_2",
            first_mention_block_id: "b_1",
            page: 1,
            caption_en: "Fig. 1: Diagram.",
            caption_ja: "図1: 図解。",
            image_path: "fig_1.png",
            table_headers_en: [],
            table_headers_ja: [],
            table_rows_en: [],
            table_rows_ja: [],
          },
          {
            id: "tab_1",
            kind: "table",
            label: "Table 1",
            canonical_key: "table:1",
            original_after_block_id: "b_2",
            first_mention_block_id: "b_1",
            page: 1,
            caption_en: "Table 1: Scores.",
            caption_ja: "表1: スコア。",
            image_path: null,
            table_headers_en: ["Method", "Score"],
            table_headers_ja: ["手法", "Score"],
            table_rows_en: [
              ["Baseline", "0.92"],
              ["Proposed", "p < 0.001"],
              ["Other", "NA"],
            ],
            table_rows_ja: [
              ["ベースライン", "0.92"],
              ["提案手法", ""],
              ["その他", "NA"],
            ],
          },
        ],
      };

      const html = await exportPaperToStandaloneHtml(doc, storage);
      expect(html).toContain('<meta http-equiv="Content-Security-Policy"');

      // Single-copy Base64 figure: source has data URI once, duplicate placement uses data-img-clone
      const dataUriMatches = html.match(/data:image\/png;base64,/g) ?? [];
      expect(dataUriMatches).toHaveLength(1);
      expect(html).toContain("data-img-source=");
      expect(html).toContain("data-img-clone=");

      // Numeric / untranslated cells use .cell-neutral; translated cells use .lang-en + .lang-ja
      expect(html).toContain('<div class="cell-neutral">0.92</div>');
      expect(html).toContain('<div class="cell-neutral">p &lt; 0.001</div>');
      expect(html).toContain('<div class="cell-neutral">NA</div>');
      expect(html).toContain('<div class="lang-en">Baseline</div><div class="lang-ja cell-ja">ベースライン</div>');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("renders single-pass Markdown and skips currency or escaped dollars in math", () => {
    const mdHtml = renderSafeNoteMarkdown("`a **b` c** and a*b*c");
    expect(mdHtml).toContain("<code>a **b</code> c**");
    expect(mdHtml).not.toContain("<strong>");
    expect(mdHtml).toContain("a*b*c");
    expect(mdHtml).not.toContain("<em>");

    const mathHtml = renderMathAndText(
      "Cost is $100-$200, or $10 per sample and $20, escaped \\$5, math $E = mc^2$.",
    );
    expect(mathHtml).toContain("$100-$200");
    expect(mathHtml).toContain("$10 per sample and $20");
    expect(mathHtml).toContain("\\$5");
    expect(mathHtml).toContain("<math");
  });
});

describe("LocalVolumeStorage traversal protection", () => {
  it("rejects path traversal keys", () => {
    const storage = new LocalVolumeStorage("/tmp/safe-root");
    expect(() => storage.resolveSafePath("../etc/passwd")).toThrow();
    expect(() => storage.resolveSafePath("papers/../../secret")).toThrow();
    expect(storage.resolveSafePath("papers/abc/source.pdf")).toBe(
      "/tmp/safe-root/papers/abc/source.pdf",
    );
  });
});
