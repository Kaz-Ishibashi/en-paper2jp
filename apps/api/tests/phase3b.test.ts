import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { BlockAnnotation, DocumentIR } from "@en-paper2jp/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { AppConfig } from "../src/config.js";
import { createDatabase } from "../src/db/index.js";
import { runMigrations } from "../src/db/migrate.js";
import { papers, users } from "../src/db/schema.js";
import { generateBibtex } from "../src/exporter/bibtex.js";
import { exportPaperToStandaloneHtml } from "../src/exporter/html-exporter.js";
import { exportPaperToMarkdown } from "../src/exporter/markdown-exporter.js";
import {
  parseGlossaryDelimited,
  serializeGlossaryDelimited,
} from "../src/lib/glossary-csv.js";
import { LocalVolumeStorage } from "../src/storage/local.js";
import { eq } from "drizzle-orm";

function sampleDoc(paperId = "paper-3b"): DocumentIR {
  return {
    schema_version: "1.0",
    paper_id: paperId,
    metadata: {
      title_en: "Ensemble Acoustic Biomarkers & Screening",
      title_ja: "アンサンブル音響バイオマーカーとスクリーニング",
      abstract_en: "We study FTD and ALS detection with arXiv:2501.12345v2.",
      abstract_ja: "本研究では FTD と ALS の検出を検証した。",
      page_count: 4,
      parser_backend: "docling",
      translator_backend: "mock",
      translation_model: "mock-v1",
      translation_style: "plain",
    },
    sections: [
      {
        id: "sec_1",
        level: 1,
        title_en: "1. Introduction",
        title_ja: "1. はじめに",
        block_id: "b_0001",
        is_references: false,
      },
    ],
    blocks: [
      {
        id: "b_front",
        order: 0,
        kind: "paragraph",
        level: null,
        section_id: null,
        page: 1,
        source_en: "Alice Smith, Bob Tanaka\nUniversity of Tokyo\n2026\nDOI: 10.1234/example.2026.99",
        target_ja: "",
        latex: null,
        skip_translation: true,
        mentions: [],
      },
      {
        id: "b_0001",
        order: 1,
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
        id: "b_0002",
        order: 2,
        kind: "paragraph",
        level: null,
        section_id: "sec_1",
        page: 2,
        source_en: "UniqueAlphaToken explains the acoustic feature pipeline.",
        target_ja: "固有アルファトークンは音響特徴パイプラインを説明する。",
        latex: null,
        skip_translation: false,
        mentions: [],
      },
      {
        id: "b_0003",
        order: 3,
        kind: "formula",
        level: null,
        section_id: "sec_1",
        page: 2,
        source_en: "[Formula p.2]",
        target_ja: "",
        latex: null,
        image_path: "formula_1.png",
        skip_translation: true,
        mentions: [],
      },
    ],
    assets: [
      {
        id: "tab_1",
        kind: "table",
        label: "Table 1",
        canonical_key: "table:1",
        original_after_block_id: "b_0002",
        first_mention_block_id: "b_0002",
        page: 2,
        caption_en: "Model comparison",
        caption_ja: "モデル比較",
        image_path: null,
        table_headers_en: ["Model", "A | B"],
        table_headers_ja: ["モデル", "A | B"],
        table_rows_en: [["Ours", "0.95"]],
        table_rows_ja: [["提案手法", "0.95"]],
      },
    ],
  };
}

const sampleAnnotations: BlockAnnotation[] = [
  {
    id: "00000000-0000-0000-0000-000000000001",
    paperId: "paper-3b",
    userId: "00000000-0000-0000-0000-000000000002",
    blockId: "b_0002",
    color: "yellow",
    noteMd: "Important biomarker note",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
];

describe("Sprint 3B unit tests", () => {
  it("parses and serializes glossary CSV/TSV with BOM, quoting, header skip, and dedup", () => {
    const csv =
      '\uFEFFsource,target,note\r\n"self-attention, multi-head","自己注意機構（""MHSA""）",note1\r\nlatency,レイテンシ,old\r\nlatency,遅延時間,new\r\nbad_only_source,\r\n';
    const parsed = parseGlossaryDelimited(csv, "auto");
    expect(parsed.entries).toEqual([
      {
        sourceTerm: "self-attention, multi-head",
        targetTerm: '自己注意機構（"MHSA"）',
        note: "note1",
      },
      { sourceTerm: "latency", targetTerm: "遅延時間", note: "new" },
    ]);
    expect(parsed.skipped).toHaveLength(1);

    const tsv = serializeGlossaryDelimited(parsed.entries, "tsv");
    expect(tsv).toContain("source\ttarget\tnote");
    expect(parseGlossaryDelimited(tsv, "auto").entries).toEqual(parsed.entries);
  });

  it("generates BibTeX with DOI, arXiv, authors, year, and escaping", () => {
    const res = generateBibtex(sampleDoc(), 2025);
    expect(res.doi).toBe("10.1234/example.2026.99");
    expect(res.arxivId).toBe("2501.12345v2");
    expect(res.bibtex).toContain("@article{smith2026ensemble,");
    expect(res.bibtex).toContain("Ensemble Acoustic Biomarkers \\& Screening");
    expect(res.bibtex).toContain("Alice Smith and Bob Tanaka");
    expect(res.bibtex).toContain("doi = {10.1234/example.2026.99}");

    const specialDoc = sampleDoc("paper-3b-special");
    specialDoc.metadata.title_en = "Path A\\B {Test} 100%";
    specialDoc.blocks[0]!.source_en = "DOI: 10.1234/a_b.2026";
    const specialRes = generateBibtex(specialDoc, 2026);
    expect(specialRes.bibtex).toContain("Path A\\textbackslash{}B \\{Test\\} 100\\%");
    expect(specialRes.bibtex).not.toContain("\\textbackslash\\{\\}");
    expect(specialRes.bibtex).toContain("doi = {10.1234/a_b.2026}");
  });

  it("exports bilingual Markdown and notes digest with GFM table escaping", () => {
    const doc = sampleDoc();
    const full = exportPaperToMarkdown(doc, {
      mode: "full",
      annotations: sampleAnnotations,
      tags: ["ftd", "speech"],
      originalFilename: "paper.pdf",
      includeNotes: true,
    });
    expect(full).toContain("---\ntitle:");
    expect(full).toContain('doi: "10.1234/example.2026.99"');
    expect(full).toContain("A \\| B");
    expect(full).toContain("> [!note] 研究メモ");
    expect(full).toContain("Important biomarker note");

    const notesOnly = exportPaperToMarkdown(doc, {
      mode: "notes",
      annotations: sampleAnnotations,
      tags: [],
      originalFilename: "paper.pdf",
      includeNotes: true,
    });
    expect(notesOnly).toContain("ハイライト・研究メモ抜粋");
    expect(notesOnly).toContain("[重要] p.2");
  });

  it("embeds formula PNG crop fallback and in-document search/filter into offline HTML", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paper2jp-3b-html-"));
    try {
      const storage = new LocalVolumeStorage(tmpDir);
      const fakePng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
      await storage.putBuffer("papers/paper-3b/assets/formula_1.png", fakePng);

      const html = await exportPaperToStandaloneHtml(sampleDoc(), storage, sampleAnnotations);
      expect(html).toContain('class="formula-crop-img"');
      expect(html).toContain("data:image/png;base64,iVBORw0KGgo=");
      expect(html).toContain('id="doc-search"');
      expect(html).toContain('data-filter-annotations="true"');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

const dbUrl = process.env.DATABASE_URL;
describe.skipIf(!dbUrl)("Sprint 3B API integration tests", () => {
  let tmpDir = "";
  let pool: ReturnType<typeof createDatabase>["pool"];
  let db: ReturnType<typeof createDatabase>["db"];
  let storage: LocalVolumeStorage;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    await runMigrations(dbUrl!);
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paper2jp-3b-api-"));
    const conn = createDatabase(dbUrl!);
    pool = conn.pool;
    db = conn.db;
    storage = new LocalVolumeStorage(tmpDir);
    const config: AppConfig = {
      databaseUrl: dbUrl!,
      apiPort: 3001,
      webOrigin: "http://localhost:5173",
      cookieSecure: false,
      storageDir: tmpDir,
      maxUploadBytes: 10 * 1024 * 1024,
      sessionTtlDays: 14,
      labInviteCode: "",
      allowedEmailDomains: [],
    };
    app = createApp({ db, storage, config });
  });

  const createdEmails: string[] = [];

  afterAll(async () => {
    if (db && createdEmails.length > 0) {
      for (const email of createdEmails) {
        await db.delete(users).where(eq(users.email, email)).catch(() => undefined);
      }
    }
    if (pool) await pool.end();
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function registerUser(tag: string) {
    const email = `p3b-${tag}-${Date.now()}-${crypto.randomInt(1000, 9999)}@example.local`;
    createdEmails.push(email);
    const res = await app.request("/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email,
        displayName: `User ${tag}`,
        password: "strong-password-123",
      }),
    });
    expect(res.status).toBe(201);
    return (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  }

  async function uploadPdf(cookie: string, title: string, suffix: string) {
    const form = new FormData();
    const pdf = new Blob([`%PDF-1.4\n% ${suffix}\n%%EOF\n`], { type: "application/pdf" });
    form.append("file", pdf, `${suffix}.pdf`);
    form.append("title", title);
    const res = await app.request("/api/papers", {
      method: "POST",
      headers: { Cookie: cookie },
      body: form,
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { paper: { id: string } }).paper.id;
  }

  it("supports full-text search with private-note isolation, LIKE escaping, pagination, md/bibtex export, and glossary CSV/TSV", async () => {
    const runTag = `${Date.now()}-${crypto.randomInt(1000, 9999)}`;
    const bodyToken = `UniqueAlphaToken-${runTag}`;
    const noteTokenA = `SecretNoteOwnerA-${runTag}`;
    const noteTokenB = `SecretNoteViewerB-${runTag}`;

    const cookieA = await registerUser("a");
    const cookieB = await registerUser("b");

    const paper1 = await uploadPdf(cookieA, "Paper One", `p3b-one-${runTag}`);
    const paper2 = await uploadPdf(cookieA, "Paper Two 100%", `p3b-two-${runTag}`);
    const irKey1 = `papers/${paper1}/document.ir.json`;
    await storage.putBuffer(irKey1, Buffer.from(JSON.stringify(sampleDoc(paper1)), "utf-8"));
    await db
      .update(papers)
      .set({
        status: "ready",
        partialReady: true,
        irStorageKey: irKey1,
        visibility: "lab",
        searchText: `${bodyToken} 固有アルファトークン ensemble acoustic`,
      })
      .where(eq(papers.id, paper1));

    // User A and User B add distinct private notes on lab-shared paper1
    const noteA = await app.request(`/api/papers/${paper1}/annotations/b_0002`, {
      method: "PUT",
      headers: { Cookie: cookieA, "Content-Type": "application/json" },
      body: JSON.stringify({ color: "yellow", noteMd: noteTokenA }),
    });
    expect(noteA.status).toBe(200);
    const noteB = await app.request(`/api/papers/${paper1}/annotations/b_0002`, {
      method: "PUT",
      headers: { Cookie: cookieB, "Content-Type": "application/json" },
      body: JSON.stringify({ color: "teal", noteMd: noteTokenB }),
    });
    expect(noteB.status).toBe(200);

    // Search matches search_text (body)
    const bodySearch = await app.request(
      `/api/papers?scope=all&q=${encodeURIComponent(bodyToken)}`,
      { headers: { Cookie: cookieB } },
    );
    expect(bodySearch.status).toBe(200);
    const bodyJson = (await bodySearch.json()) as { papers: Array<{ id: string }>; total: number };
    expect(bodyJson.papers.map((p) => p.id)).toEqual([paper1]);

    // Private note search is strictly isolated per user
    const leakCheck = await app.request(
      `/api/papers?scope=all&q=${encodeURIComponent(noteTokenA)}`,
      { headers: { Cookie: cookieB } },
    );
    expect(((await leakCheck.json()) as { papers: unknown[] }).papers).toEqual([]);
    const ownNoteCheck = await app.request(
      `/api/papers?scope=all&q=${encodeURIComponent(noteTokenB)}`,
      { headers: { Cookie: cookieB } },
    );
    expect(((await ownNoteCheck.json()) as { papers: Array<{ id: string }> }).papers.map((p) => p.id)).toEqual([paper1]);

    // LIKE wildcard escaping: '%' matches literal 100%, not everything
    const pctSearch = await app.request("/api/papers?scope=mine&q=%25", {
      headers: { Cookie: cookieA },
    });
    expect(((await pctSearch.json()) as { papers: Array<{ id: string }> }).papers.map((p) => p.id)).toEqual([paper2]);

    // Pagination total & hasMore
    const page1 = await app.request("/api/papers?scope=mine&limit=1&offset=0", {
      headers: { Cookie: cookieA },
    });
    const page1Json = (await page1.json()) as { papers: unknown[]; total: number; hasMore: boolean };
    expect(page1Json.papers).toHaveLength(1);
    expect(page1Json.total).toBe(2);
    expect(page1Json.hasMore).toBe(true);

    // Markdown & BibTeX export endpoints
    const mdFull = await app.request(`/api/papers/${paper1}/export.md?mode=full&download=true`, {
      headers: { Cookie: cookieA },
    });
    expect(mdFull.status).toBe(200);
    expect(mdFull.headers.get("content-type")).toContain("text/markdown");
    const mdText = await mdFull.text();
    expect(mdText).toContain(noteTokenA);
    expect(mdText).not.toContain(noteTokenB);

    const mdNoNotes = await app.request(`/api/papers/${paper1}/export.md?mode=full&includeNotes=false`, {
      headers: { Cookie: cookieA },
    });
    expect(await mdNoNotes.text()).not.toContain(noteTokenA);

    const bib = await app.request(`/api/papers/${paper1}/bibtex`, {
      headers: { Cookie: cookieB },
    });
    expect(bib.status).toBe(200);
    expect(((await bib.json()) as { bibtex: string }).bibtex).toContain("smith2026ensemble");

    // Glossary CSV/TSV import & export + ACL
    const gCreate = await app.request("/api/glossaries", {
      method: "POST",
      headers: { Cookie: cookieA, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Lab 3B", domain: "stem", visibility: "lab" }),
    });
    expect(gCreate.status).toBe(201);
    const glossaryId = ((await gCreate.json()) as { glossary: { id: string } }).glossary.id;

    const impRes = await app.request(`/api/glossaries/${glossaryId}/import`, {
      method: "POST",
      headers: { Cookie: cookieA, "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "source,target,note\nlatency,レイテンシ,n1\nthroughput,スループット,\n",
        format: "csv",
      }),
    });
    expect(impRes.status).toBe(200);
    expect((await impRes.json()) as { imported: number; updated: number }).toMatchObject({
      imported: 2,
      updated: 0,
    });

    // Non-owner cannot import
    const impForbidden = await app.request(`/api/glossaries/${glossaryId}/import`, {
      method: "POST",
      headers: { Cookie: cookieB, "Content-Type": "application/json" },
      body: JSON.stringify({ content: "a,b,c", format: "csv" }),
    });
    expect(impForbidden.status).toBe(403);

    // Lab member can export shared glossary as TSV
    const expTsv = await app.request(`/api/glossaries/${glossaryId}/export?format=tsv`, {
      headers: { Cookie: cookieB },
    });
    expect(expTsv.status).toBe(200);
    expect(expTsv.headers.get("content-type")).toContain("text/tab-separated-values");
    expect(await expTsv.text()).toContain("latency\tレイテンシ\tn1");
  });
});
