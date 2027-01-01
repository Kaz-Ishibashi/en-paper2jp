import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { hashPassword, verifyPassword } from "../src/auth/password.js";
import type { AppConfig } from "../src/config.js";
import { createDatabase } from "../src/db/index.js";
import { runMigrations } from "../src/db/migrate.js";
import { getClientKey } from "../src/routes/auth.js";
import { LocalVolumeStorage } from "../src/storage/local.js";

const scryptAsync = promisify(crypto.scrypt) as (
  password: string,
  salt: string,
  keylen: number,
  options: crypto.ScryptOptions,
) => Promise<Buffer>;

const dbUrl = process.env.DATABASE_URL;
const runIntegration = Boolean(dbUrl);

describe.skipIf(!runIntegration)("API integration tests", () => {
  let tmpDir = "";
  let pool: ReturnType<typeof createDatabase>["pool"];
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    const url = dbUrl!;
    await runMigrations(url);
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paper2jp-api-test-"));
    const conn = createDatabase(url);
    pool = conn.pool;
    const config: AppConfig = {
      databaseUrl: url,
      apiPort: 3001,
      webOrigin: "http://localhost:5173",
      cookieSecure: false,
      storageDir: tmpDir,
      maxUploadBytes: 10 * 1024 * 1024,
      sessionTtlDays: 14,
      labInviteCode: "",
      allowedEmailDomains: [],
    };
    app = createApp({
      db: conn.db,
      storage: new LocalVolumeStorage(tmpDir),
      config,
    });
  });

  afterAll(async () => {
    if (pool) await pool.end();
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("supports register -> preset glossary -> PDF upload -> job poll -> delete", async () => {
    const healthRes = await app.request("/api/health");
    expect(healthRes.status).toBe(200);

    const email = `tester-${Date.now()}@example.local`;
    const regRes = await app.request("/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email,
        displayName: "Lab Tester",
        password: "strong-password-123",
      }),
    });
    expect(regRes.status).toBe(201);
    const setCookie = regRes.headers.get("set-cookie");
    expect(setCookie).toContain("en_paper2jp_session=");
    const cookieHeader = (setCookie ?? "").split(";")[0] ?? "";

    const meRes = await app.request("/api/auth/me", {
      headers: { Cookie: cookieHeader },
    });
    expect(meRes.status).toBe(200);

    // Create preset glossary
    const presetRes = await app.request("/api/glossaries/presets", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookieHeader,
      },
      body: JSON.stringify({ preset: "stem_ai" }),
    });
    expect(presetRes.status).toBe(201);
    const presetJson = (await presetRes.json()) as {
      glossary: { id: string; entryCount: number };
    };
    expect(presetJson.glossary.entryCount).toBeGreaterThan(5);

    // Reject non-PDF upload
    const badForm = new FormData();
    badForm.append("file", new File(["hello"], "fake.pdf", { type: "application/pdf" }));
    const badRes = await app.request("/api/papers", {
      method: "POST",
      headers: { Cookie: cookieHeader },
      body: badForm,
    });
    expect(badRes.status).toBe(400);

    // Upload valid minimal PDF header
    const pdfForm = new FormData();
    pdfForm.append(
      "file",
      new File(["%PDF-1.4\n%test\n%%EOF\n"], "sample.pdf", {
        type: "application/pdf",
      }),
    );
    pdfForm.append("title", "Sample Research Paper");
    pdfForm.append("translationStyle", "plain");
    pdfForm.append("glossaryId", presetJson.glossary.id);
    pdfForm.append("tags", "ai,transformer");

    const uploadRes = await app.request("/api/papers", {
      method: "POST",
      headers: { Cookie: cookieHeader },
      body: pdfForm,
    });
    expect(uploadRes.status).toBe(201);
    const uploadJson = (await uploadRes.json()) as {
      paper: { id: string; tags: string[]; status: string };
      jobId: string;
    };
    expect(uploadJson.paper.status).toBe("queued");
    expect(uploadJson.paper.tags).toEqual(["ai", "transformer"]);

    // Job polling
    const jobRes = await app.request(`/api/jobs/${uploadJson.jobId}`, {
      headers: { Cookie: cookieHeader },
    });
    expect(jobRes.status).toBe(200);

    // List & filter
    const listRes = await app.request("/api/papers?tag=ai", {
      headers: { Cookie: cookieHeader },
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { papers: Array<{ id: string }> };
    expect(listJson.papers.some((p) => p.id === uploadJson.paper.id)).toBe(true);

    // Update favorite
    const patchRes = await app.request(`/api/papers/${uploadJson.paper.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookieHeader,
      },
      body: JSON.stringify({ isFavorite: true }),
    });
    expect(patchRes.status).toBe(200);

    // Delete paper & glossary
    const delRes = await app.request(`/api/papers/${uploadJson.paper.id}`, {
      method: "DELETE",
      headers: { Cookie: cookieHeader },
    });
    expect(delRes.status).toBe(200);

    const delGlossaryRes = await app.request(
      `/api/glossaries/${presetJson.glossary.id}`,
      {
        method: "DELETE",
        headers: { Cookie: cookieHeader },
      },
    );
    expect(delGlossaryRes.status).toBe(200);

    // Cleanup user
    await pool.query("DELETE FROM users WHERE email = $1", [email]);
  });

  it("enforces lab sharing boundaries, personal annotations, and retranslation jobs", async () => {
    const stamp = Date.now();
    const ownerEmail = `owner-${stamp}@example.local`;
    const colleagueEmail = `colleague-${stamp}@example.local`;

    const ownerReg = await app.request("/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: ownerEmail,
        displayName: "Paper Owner",
        password: "strong-password-123",
      }),
    });
    expect(ownerReg.status).toBe(201);
    const ownerCookie = (ownerReg.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

    const colReg = await app.request("/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: colleagueEmail,
        displayName: "Lab Colleague",
        password: "strong-password-123",
      }),
    });
    expect(colReg.status).toBe(201);
    const colCookie = (colReg.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

    // Owner creates glossary & shares with lab
    const gRes = await app.request("/api/glossaries/presets", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({ preset: "medical_clinical" }),
    });
    expect(gRes.status).toBe(201);
    const { glossary } = (await gRes.json()) as { glossary: { id: string } };

    const gShareRes = await app.request(`/api/glossaries/${glossary.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({ visibility: "lab" }),
    });
    expect(gShareRes.status).toBe(200);

    // Owner uploads PDF and simulates worker completion with a minimal IR file
    const pdfForm = new FormData();
    pdfForm.append(
      "file",
      new File(["%PDF-1.4\n%test\n%%EOF\n"], "shared.pdf", { type: "application/pdf" }),
    );
    pdfForm.append("title", "Shared Clinical Paper");
    pdfForm.append("glossaryId", glossary.id);
    const upRes = await app.request("/api/papers", {
      method: "POST",
      headers: { Cookie: ownerCookie },
      body: pdfForm,
    });
    expect(upRes.status).toBe(201);
    const { paper, jobId: initialJobId } = (await upRes.json()) as {
      paper: { id: string };
      jobId: string;
    };

    const irKey = `papers/${paper.id}/document.ir.json`;
    const sampleIr = {
      schema_version: "1.0",
      paper_id: paper.id,
      metadata: {
        title_en: "Shared Clinical Paper",
        title_ja: "共有臨床論文",
        abstract_en: "Abstract text.",
        abstract_ja: "要旨である。",
        page_count: 1,
        parser_backend: "lightweight",
        translator_backend: "mock",
        translation_model: "mock-plamo-3",
        translation_style: "plain",
      },
      sections: [],
      blocks: [
        {
          id: "b_0001",
          order: 0,
          kind: "paragraph",
          level: null,
          section_id: null,
          page: 1,
          source_en: "Clinical trial result.",
          target_ja: "臨床試験の結果である。",
          latex: null,
          skip_translation: false,
          mentions: [],
        },
      ],
      assets: [],
    };
    await fs.mkdir(path.join(tmpDir, "papers", paper.id), { recursive: true });
    await fs.writeFile(path.join(tmpDir, irKey), JSON.stringify(sampleIr), "utf-8");
    await pool.query(
      "UPDATE translation_jobs SET status = 'ready', completed_at = NOW() WHERE id = $1",
      [initialJobId],
    );
    await pool.query(
      "UPDATE papers SET status = 'ready', ir_storage_key = $1, page_count = 1 WHERE id = $2",
      [irKey, paper.id],
    );

    // Before sharing, colleague cannot see the paper
    const hiddenRes = await app.request(`/api/papers/${paper.id}`, {
      headers: { Cookie: colCookie },
    });
    expect(hiddenRes.status).toBe(404);

    // Owner shares paper with lab
    const shareRes = await app.request(`/api/papers/${paper.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({ visibility: "lab" }),
    });
    expect(shareRes.status).toBe(200);

    // Colleague sees shared paper & glossary
    const labListRes = await app.request("/api/papers?scope=lab", {
      headers: { Cookie: colCookie },
    });
    expect(labListRes.status).toBe(200);
    const labList = (await labListRes.json()) as {
      papers: Array<{ id: string; isOwner: boolean; ownerName: string }>;
    };
    const sharedItem = labList.papers.find((p) => p.id === paper.id);
    expect(sharedItem?.isOwner).toBe(false);
    expect(sharedItem?.ownerName).toBe("Paper Owner");

    const colGlossaryRes = await app.request("/api/glossaries?scope=lab", {
      headers: { Cookie: colCookie },
    });
    expect(colGlossaryRes.status).toBe(200);
    const colGlossaries = (await colGlossaryRes.json()) as {
      glossaries: Array<{ id: string; isOwner: boolean }>;
    };
    expect(colGlossaries.glossaries.some((g) => g.id === glossary.id && !g.isOwner)).toBe(
      true,
    );

    // Colleague can read document & save/export personal annotation
    const colDocRes = await app.request(`/api/papers/${paper.id}/document`, {
      headers: { Cookie: colCookie },
    });
    expect(colDocRes.status).toBe(200);

    const putAnnRes = await app.request(`/api/papers/${paper.id}/annotations/b_0001`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: colCookie },
      body: JSON.stringify({ color: "teal", noteMd: "**同僚メモ**: 要確認" }),
    });
    expect(putAnnRes.status).toBe(200);

    const getAnnRes = await app.request(`/api/papers/${paper.id}/annotations`, {
      headers: { Cookie: colCookie },
    });
    expect(getAnnRes.status).toBe(200);
    const getAnn = (await getAnnRes.json()) as {
      annotations: Array<{ blockId: string; color: string; noteMd: string }>;
    };
    expect(getAnn.annotations).toHaveLength(1);
    expect(getAnn.annotations[0]?.color).toBe("teal");

    // Owner's annotations remain isolated from colleague's
    const ownerAnnRes = await app.request(`/api/papers/${paper.id}/annotations`, {
      headers: { Cookie: ownerCookie },
    });
    const ownerAnn = (await ownerAnnRes.json()) as { annotations: unknown[] };
    expect(ownerAnn.annotations).toHaveLength(0);

    // Colleague HTML export includes their personal note & highlight
    const exportRes = await app.request(`/api/papers/${paper.id}/export.html`, {
      headers: { Cookie: colCookie },
    });
    expect(exportRes.status).toBe(200);
    const exportedHtml = await exportRes.text();
    expect(exportedHtml).toContain('data-highlight="teal"');
    expect(exportedHtml).toContain("<strong>同僚メモ</strong>: 要確認");

    // Colleague receives 403 on owner-only mutations
    expect(
      (
        await app.request(`/api/papers/${paper.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json", Cookie: colCookie },
          body: JSON.stringify({ visibility: "private" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request(`/api/papers/${paper.id}`, {
          method: "DELETE",
          headers: { Cookie: colCookie },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request(`/api/papers/${paper.id}/retranslate`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: colCookie },
          body: JSON.stringify({ translationStyle: "polite" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request(`/api/papers/${paper.id}/blocks/b_0001/retranslate`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: colCookie },
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request(`/api/glossaries/${glossary.id}/entries`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: colCookie },
          body: JSON.stringify({ sourceTerm: "foo", targetTerm: "バー", note: "" }),
        })
      ).status,
    ).toBe(403);

    // Colleague deletes their annotation
    expect(
      (
        await app.request(`/api/papers/${paper.id}/annotations/b_0001`, {
          method: "DELETE",
          headers: { Cookie: colCookie },
        })
      ).status,
    ).toBe(200);

    // Owner triggers single-block retranslation -> 202 and paper stays ready
    const blockRetransRes = await app.request(
      `/api/papers/${paper.id}/blocks/b_0001/retranslate`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: ownerCookie },
        body: JSON.stringify({ customContext: "丁寧な表現にする" }),
      },
    );
    expect(blockRetransRes.status).toBe(202);
    const blockRetrans = (await blockRetransRes.json()) as {
      jobId: string;
      job: { jobType: string; targetBlockId: string };
    };
    expect(blockRetrans.job.jobType).toBe("block");
    expect(blockRetrans.job.targetBlockId).toBe("b_0001");

    const paperAfterBlock = (await (
      await app.request(`/api/papers/${paper.id}`, { headers: { Cookie: ownerCookie } })
    ).json()) as { paper: { status: string } };
    expect(paperAfterBlock.paper.status).toBe("ready");

    // Duplicate active job returns 409
    expect(
      (
        await app.request(`/api/papers/${paper.id}/retranslate`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: ownerCookie },
          body: JSON.stringify({ translationStyle: "polite" }),
        })
      ).status,
    ).toBe(409);

    // Finish block job, then trigger full-paper retranslation -> 202 and paper becomes queued
    await pool.query(
      "UPDATE translation_jobs SET status = 'ready', completed_at = NOW() WHERE id = $1",
      [blockRetrans.jobId],
    );
    const fullRetransRes = await app.request(`/api/papers/${paper.id}/retranslate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({ translationStyle: "polite", glossaryId: glossary.id }),
    });
    expect(fullRetransRes.status).toBe(202);

    const paperAfterFull = (await (
      await app.request(`/api/papers/${paper.id}`, { headers: { Cookie: ownerCookie } })
    ).json()) as { paper: { status: string; translationStyle: string } };
    expect(paperAfterFull.paper.status).toBe("queued");
    expect(paperAfterFull.paper.translationStyle).toBe("polite");

    // Cleanup users (cascades papers, glossaries, annotations, jobs)
    await pool.query("DELETE FROM users WHERE email IN ($1, $2)", [
      ownerEmail,
      colleagueEmail,
    ]);
  });

  it("hardens password verification, CSRF/Origin/415 guards, PATCH annotations, SHA-256 reuse, progressive read, concurrent retranslate, and lab privacy", async () => {
    // 1. scrypt password verification hardening
    const newHash = await hashPassword("correct-horse-battery-staple");
    expect(newHash.startsWith("scrypt$32768$8$1$")).toBe(true);
    expect(await verifyPassword("correct-horse-battery-staple", newHash)).toBe(true);
    expect(await verifyPassword("wrong-password", newHash)).toBe(false);
    // Reject 0-byte / malformed hex / bad params
    expect(await verifyPassword("anything", `scrypt$${"a".repeat(32)}$zzzz`)).toBe(false);
    expect(await verifyPassword("anything", `scrypt$${"a".repeat(32)}$abcd`)).toBe(false);
    expect(await verifyPassword("anything", `scrypt$1024$8$1$${"a".repeat(32)}$${"b".repeat(128)}`)).toBe(false);
    // Accept legacy 3-part format (N=16384, r=8, p=1)
    const legacySalt = crypto.randomBytes(16).toString("hex");
    const legacyDerived = await scryptAsync("legacy-pass-123", legacySalt, 64, {
      N: 16384,
      r: 8,
      p: 1,
      maxmem: 64 * 1024 * 1024,
    });
    expect(
      await verifyPassword("legacy-pass-123", `scrypt$${legacySalt}$${legacyDerived.toString("hex")}`),
    ).toBe(true);

    // 2. CSRF / Origin / 415 guards
    expect(
      (
        await app.request("/api/auth/login", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://evil.example",
          },
          body: JSON.stringify({ email: "x@example.local", password: "password123" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request("/api/auth/login", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Sec-Fetch-Site": "cross-site",
          },
          body: JSON.stringify({ email: "x@example.local", password: "password123" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request("/api/papers/00000000-0000-0000-0000-000000000001", {
          method: "PATCH",
          headers: { "Content-Type": "text/plain" },
          body: "{}",
        })
      ).status,
    ).toBe(415);
    expect(
      (
        await app.request("/api/papers/00000000-0000-0000-0000-000000000001", {
          method: "PATCH",
          body: "{}",
        })
      ).status,
    ).toBe(415);
    // Rate-limit IP key extraction: prefer x-real-ip, else rightmost x-forwarded-for hop
    expect(
      getClientKey(
        new Headers({
          "x-real-ip": "203.0.113.10",
          "x-forwarded-for": "198.51.100.1, 203.0.113.99",
        }),
      ),
    ).toBe("203.0.113.10");
    expect(
      getClientKey(new Headers({ "x-forwarded-for": "198.51.100.1, 203.0.113.99" })),
    ).toBe("203.0.113.99");

    const stamp = Date.now();
    const ownerEmail = `p25-owner-${stamp}@example.local`;
    const colEmail = `p25-col-${stamp}@example.local`;

    const ownerReg = await app.request("/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: ownerEmail,
        displayName: "P25 Owner",
        password: "strong-password-123",
      }),
    });
    expect(ownerReg.status).toBe(201);
    const ownerCookie = (ownerReg.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

    const colReg = await app.request("/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: colEmail,
        displayName: "P25 Colleague",
        password: "strong-password-123",
      }),
    });
    expect(colReg.status).toBe(201);
    const colCookie = (colReg.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

    // Owner creates a PRIVATE glossary
    const privGlossRes = await app.request("/api/glossaries/presets", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({ preset: "stem_ai" }),
    });
    expect(privGlossRes.status).toBe(201);
    const { glossary: privGlossary } = (await privGlossRes.json()) as {
      glossary: { id: string };
    };

    // Upload PDF #1 with unique bytes to avoid matching prior test fixtures
    const uniquePdfBytes = `%PDF-1.4\n%p25-unique-${stamp}\n%%EOF\n`;
    const form1 = new FormData();
    form1.append("file", new File([uniquePdfBytes], "p25-base.pdf", { type: "application/pdf" }));
    form1.append("title", "Phase 2.5 Base Paper");
    form1.append("translationStyle", "plain");
    form1.append("glossaryId", privGlossary.id);
    const up1 = await app.request("/api/papers", {
      method: "POST",
      headers: { Cookie: ownerCookie },
      body: form1,
    });
    expect(up1.status).toBe(201);
    const { paper: p1, jobId: job1 } = (await up1.json()) as {
      paper: { id: string };
      jobId: string;
    };

    const irKey1 = `papers/${p1.id}/document.ir.json`;
    const sampleIr = {
      schema_version: "1.0",
      paper_id: p1.id,
      metadata: {
        title_en: "Phase 2.5 Base Paper",
        title_ja: "Phase 2.5 基底論文",
        abstract_en: "Abstract.",
        abstract_ja: "要旨である。",
        page_count: 2,
        parser_backend: "lightweight",
        translator_backend: "mock",
        translation_model: "mock-plamo-3",
        translation_style: "plain",
      },
      sections: [],
      blocks: [
        {
          id: "b_0001",
          order: 0,
          kind: "paragraph",
          level: null,
          section_id: null,
          page: 1,
          source_en: "First block.",
          target_ja: "最初のブロックである。",
          latex: null,
          skip_translation: false,
          mentions: [],
        },
      ],
      assets: [],
    };
    await fs.mkdir(path.join(tmpDir, "papers", p1.id), { recursive: true });
    await fs.writeFile(path.join(tmpDir, irKey1), JSON.stringify(sampleIr), "utf-8");

    // 3. Progressive GET /document while status=translating & partial_ready=true
    await pool.query(
      "UPDATE papers SET status = 'translating', partial_ready = true, ir_storage_key = $1, page_count = 2 WHERE id = $2",
      [irKey1, p1.id],
    );
    const progRes = await app.request(`/api/papers/${p1.id}/document`, {
      headers: { Cookie: ownerCookie },
    });
    expect(progRes.status).toBe(200);
    const progJson = (await progRes.json()) as { partial: boolean; status: string };
    expect(progJson.partial).toBe(true);
    expect(progJson.status).toBe("translating");

    // Mark paper #1 ready, starred, and lab-shared (still referencing PRIVATE glossary)
    await pool.query(
      "UPDATE translation_jobs SET status = 'ready', completed_at = NOW() WHERE id = $1",
      [job1],
    );
    await pool.query(
      "UPDATE papers SET status = 'ready', partial_ready = true, is_favorite = true, visibility = 'lab' WHERE id = $1",
      [p1.id],
    );

    // 4. Lab sharing privacy masking
    const colLabRes = await app.request("/api/papers?scope=lab", {
      headers: { Cookie: colCookie },
    });
    expect(colLabRes.status).toBe(200);
    const colLabJson = (await colLabRes.json()) as {
      papers: Array<{
        id: string;
        isFavorite: boolean;
        latestJob: unknown;
        glossaryId: string | null;
        glossaryName: string | null;
        errorMessage: string | null;
      }>;
    };
    const seenByCol = colLabJson.papers.find((p) => p.id === p1.id);
    expect(seenByCol).toBeDefined();
    expect(seenByCol?.isFavorite).toBe(false);
    expect(seenByCol?.latestJob).toBeNull();
    expect(seenByCol?.glossaryId).toBeNull();
    expect(seenByCol?.glossaryName).toBeNull();
    expect(seenByCol?.errorMessage).toBeNull();

    const colFavRes = await app.request("/api/papers?scope=lab&favorite=true", {
      headers: { Cookie: colCookie },
    });
    expect(colFavRes.status).toBe(200);
    const colFavJson = (await colFavRes.json()) as { papers: Array<{ id: string }> };
    expect(colFavJson.papers.some((p) => p.id === p1.id)).toBe(false);

    // 5. Non-destructive PATCH /annotations/:blockId
    const patch1 = await app.request(`/api/papers/${p1.id}/annotations/b_0001`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({ color: "yellow" }),
    });
    expect(patch1.status).toBe(200);

    const patch2 = await app.request(`/api/papers/${p1.id}/annotations/b_0001`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({ noteMd: "keep me" }),
    });
    expect(patch2.status).toBe(200);

    const patch3 = await app.request(`/api/papers/${p1.id}/annotations/b_0001`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({ color: "teal" }),
    });
    expect(patch3.status).toBe(200);
    const patch3Json = (await patch3.json()) as {
      annotation: { color: string; noteMd: string };
    };
    expect(patch3Json.annotation.color).toBe("teal");
    expect(patch3Json.annotation.noteMd).toBe("keep me");

    // 6. SHA-256 reuse: exact match -> instantReady: true
    const formExact = new FormData();
    formExact.append("file", new File([uniquePdfBytes], "p25-dup.pdf", { type: "application/pdf" }));
    formExact.append("title", "Exact Reuse Paper");
    formExact.append("translationStyle", "plain");
    formExact.append("glossaryId", privGlossary.id);
    const upExact = await app.request("/api/papers", {
      method: "POST",
      headers: { Cookie: ownerCookie },
      body: formExact,
    });
    expect(upExact.status).toBe(201);
    const exactJson = (await upExact.json()) as {
      instantReady: boolean;
      reused: boolean;
      paper: { status: string };
    };
    expect(exactJson.instantReady).toBe(true);
    expect(exactJson.reused).toBe(true);
    expect(exactJson.paper.status).toBe("ready");

    // SHA-256 reuse: different style -> reused: true, instantReady: false, queued with IR populated
    const formDiff = new FormData();
    formDiff.append("file", new File([uniquePdfBytes], "p25-polite.pdf", { type: "application/pdf" }));
    formDiff.append("title", "Polite Reuse Paper");
    formDiff.append("translationStyle", "polite");
    const upDiff = await app.request("/api/papers", {
      method: "POST",
      headers: { Cookie: ownerCookie },
      body: formDiff,
    });
    expect(upDiff.status).toBe(201);
    const diffJson = (await upDiff.json()) as {
      instantReady: boolean;
      reused: boolean;
      paper: { id: string; status: string };
    };
    expect(diffJson.instantReady).toBe(false);
    expect(diffJson.reused).toBe(true);
    expect(diffJson.paper.status).toBe("queued");
    const irCheck = await pool.query("SELECT ir_storage_key FROM papers WHERE id = $1", [
      diffJson.paper.id,
    ]);
    expect(irCheck.rows[0]?.ir_storage_key).toBe(`papers/${diffJson.paper.id}/document.ir.json`);
    const diffIrRaw = await fs.readFile(
      path.join(tmpDir, `papers/${diffJson.paper.id}/document.ir.json`),
      "utf-8",
    );
    const diffIr = JSON.parse(diffIrRaw) as {
      metadata: { title_ja: string; abstract_ja: string };
      blocks: Array<{ target_ja: string }>;
    };
    expect(diffIr.metadata.title_ja).toBe("");
    expect(diffIr.metadata.abstract_ja).toBe("");
    expect(diffIr.blocks[0]?.target_ja).toBe("");

    // Marking the parse-only reused paper as failed (partial_ready=false) and retranslating
    // must keep partial_ready=false so GET /document stays 409.
    await pool.query(
      "UPDATE translation_jobs SET status = 'failed', completed_at = NOW() WHERE paper_id = $1",
      [diffJson.paper.id],
    );
    await pool.query(
      "UPDATE papers SET status = 'failed', partial_ready = false WHERE id = $1",
      [diffJson.paper.id],
    );
    const retryDiff = await app.request(`/api/papers/${diffJson.paper.id}/retranslate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({}),
    });
    expect(retryDiff.status).toBe(202);
    const retryDiffState = await pool.query(
      "SELECT status, partial_ready FROM papers WHERE id = $1",
      [diffJson.paper.id],
    );
    expect(retryDiffState.rows[0]?.partial_ready).toBe(false);
    const doc409 = await app.request(`/api/papers/${diffJson.paper.id}/document`, {
      headers: { Cookie: ownerCookie },
    });
    expect(doc409.status).toBe(409);

    // Editing the glossary invalidates exact SHA-256 reuse (instantReady: false) and strips IR
    const addTermRes = await app.request(`/api/glossaries/${privGlossary.id}/entries`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({
        sourceTerm: "novel biomarker",
        targetTerm: "新規バイオマーカー",
        note: "",
      }),
    });
    expect(addTermRes.status).toBe(201);

    const formChangedGlossary = new FormData();
    formChangedGlossary.append(
      "file",
      new File([uniquePdfBytes], "p25-changed-gloss.pdf", { type: "application/pdf" }),
    );
    formChangedGlossary.append("title", "Changed Glossary Paper");
    formChangedGlossary.append("translationStyle", "plain");
    formChangedGlossary.append("glossaryId", privGlossary.id);
    const upChangedGlossary = await app.request("/api/papers", {
      method: "POST",
      headers: { Cookie: ownerCookie },
      body: formChangedGlossary,
    });
    expect(upChangedGlossary.status).toBe(201);
    const changedJson = (await upChangedGlossary.json()) as {
      instantReady: boolean;
      reused: boolean;
      paper: { id: string; status: string };
    };
    expect(changedJson.reused).toBe(true);
    expect(changedJson.instantReady).toBe(false);
    expect(changedJson.paper.status).toBe("queued");
    const changedIr = JSON.parse(
      await fs.readFile(
        path.join(tmpDir, `papers/${changedJson.paper.id}/document.ir.json`),
        "utf-8",
      ),
    ) as { blocks: Array<{ target_ja: string }> };
    expect(changedIr.blocks[0]?.target_ja).toBe("");

    // 7. Concurrent POST /retranslate -> one 202 and one 409
    const [r1, r2] = await Promise.all([
      app.request(`/api/papers/${p1.id}/retranslate`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: ownerCookie },
        body: JSON.stringify({ translationStyle: "polite" }),
      }),
      app.request(`/api/papers/${p1.id}/retranslate`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: ownerCookie },
        body: JSON.stringify({ translationStyle: "polite" }),
      }),
    ]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([202, 409]);

    // Cleanup users
    await pool.query("DELETE FROM users WHERE email IN ($1, $2)", [ownerEmail, colEmail]);
  });

  it("supports invite code & domain guards, password change with session revocation, PDF streaming ACL, and queuePosition", async () => {
    const stamp = Date.now();
    const { db } = createDatabase(dbUrl!);
    const restrictedStorage = new LocalVolumeStorage(tmpDir);
    const restrictedApp = createApp({
      db,
      storage: restrictedStorage,
      config: {
        databaseUrl: dbUrl!,
        apiPort: 0,
        webOrigin: "http://localhost:5173",
        cookieSecure: false,
        storageDir: tmpDir,
        maxUploadBytes: 5 * 1024 * 1024,
        sessionTtlDays: 14,
        labInviteCode: "LAB-SECRET-3A",
        allowedEmailDomains: ["lab.example.jp"],
      },
    });

    // 1. GET /api/auth/config must expose requirements without leaking the secret
    const cfgRes = await restrictedApp.request("/api/auth/config");
    expect(cfgRes.status).toBe(200);
    const cfgText = await cfgRes.text();
    expect(cfgText).not.toContain("LAB-SECRET-3A");
    expect(JSON.parse(cfgText)).toEqual({
      inviteRequired: true,
      allowedEmailDomains: ["lab.example.jp"],
    });

    // 2. Reject missing/wrong invite code and disallowed email domain
    const ownerEmail = `s3a-owner-${stamp}@lab.example.jp`;
    const colEmail = `s3a-col-${stamp}@lab.example.jp`;
    expect(
      (
        await restrictedApp.request("/api/auth/register", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            email: ownerEmail,
            displayName: "Bad Invite",
            password: "strong-password-123",
            inviteCode: "WRONG",
          }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await restrictedApp.request("/api/auth/register", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            email: `outsider-${stamp}@gmail.com`,
            displayName: "Bad Domain",
            password: "strong-password-123",
            inviteCode: "LAB-SECRET-3A",
          }),
        })
      ).status,
    ).toBe(403);

    const reg1 = await restrictedApp.request("/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: ownerEmail,
        displayName: "S3A Owner",
        password: "strong-password-123",
        inviteCode: "LAB-SECRET-3A",
      }),
    });
    expect(reg1.status).toBe(201);
    const oldCookie = (reg1.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

    const reg2 = await restrictedApp.request("/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: colEmail,
        displayName: "S3A Colleague",
        password: "strong-password-123",
        inviteCode: "LAB-SECRET-3A",
      }),
    });
    expect(reg2.status).toBe(201);
    const colCookie = (reg2.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

    // 3. Password change validates current password and revokes prior sessions
    expect(
      (
        await restrictedApp.request("/api/auth/password", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: oldCookie },
          body: JSON.stringify({
            currentPassword: "wrong-password",
            newPassword: "new-strong-password-456",
          }),
        })
      ).status,
    ).toBe(401);

    const pwRes = await restrictedApp.request("/api/auth/password", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: oldCookie },
      body: JSON.stringify({
        currentPassword: "strong-password-123",
        newPassword: "new-strong-password-456",
      }),
    });
    expect(pwRes.status).toBe(200);
    const ownerCookie = (pwRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    expect(ownerCookie).not.toBe(oldCookie);

    expect(
      (await restrictedApp.request("/api/auth/me", { headers: { Cookie: oldCookie } })).status,
    ).toBe(401);
    expect(
      (await restrictedApp.request("/api/auth/me", { headers: { Cookie: ownerCookie } })).status,
    ).toBe(200);

    // Re-login works with new password
    expect(
      (
        await restrictedApp.request("/api/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            email: ownerEmail,
            password: "new-strong-password-456",
          }),
        })
      ).status,
    ).toBe(200);

    // 4. Queue position ordering across two queued uploads
    const mkForm = (tag: string) => {
      const f = new FormData();
      f.append(
        "file",
        new File([`%PDF-1.4\n%s3a-${stamp}-${tag}\n%%EOF\n`], `${tag}.pdf`, {
          type: "application/pdf",
        }),
      );
      f.append("title", `S3A ${tag}`);
      return f;
    };
    const upA = await restrictedApp.request("/api/papers", {
      method: "POST",
      headers: { Cookie: ownerCookie },
      body: mkForm("first"),
    });
    const upB = await restrictedApp.request("/api/papers", {
      method: "POST",
      headers: { Cookie: ownerCookie },
      body: mkForm("second"),
    });
    expect(upA.status).toBe(201);
    expect(upB.status).toBe(201);
    const aJson = (await upA.json()) as { paper: { id: string }; jobId: string };
    const bJson = (await upB.json()) as { paper: { id: string }; jobId: string };

    const jobARes = (await (
      await restrictedApp.request(`/api/jobs/${aJson.jobId}`, {
        headers: { Cookie: ownerCookie },
      })
    ).json()) as { job: { queuePosition: number | null } };
    const jobBRes = (await (
      await restrictedApp.request(`/api/jobs/${bJson.jobId}`, {
        headers: { Cookie: ownerCookie },
      })
    ).json()) as { job: { queuePosition: number | null } };
    expect(typeof jobARes.job.queuePosition).toBe("number");
    expect(typeof jobBRes.job.queuePosition).toBe("number");
    expect(jobARes.job.queuePosition!).toBeLessThan(jobBRes.job.queuePosition!);

    const listRes = (await (
      await restrictedApp.request("/api/papers?scope=mine", {
        headers: { Cookie: ownerCookie },
      })
    ).json()) as {
      papers: Array<{ id: string; latestJob: { queuePosition: number | null } | null }>;
    };
    const posA = listRes.papers.find((p) => p.id === aJson.paper.id)?.latestJob?.queuePosition;
    const posB = listRes.papers.find((p) => p.id === bJson.paper.id)?.latestJob?.queuePosition;
    expect(posA).toBe(jobARes.job.queuePosition);
    expect(posB).toBe(jobBRes.job.queuePosition);

    // 5. Original PDF streaming ACL (owner=200, colleague private=404, colleague shared=200)
    const ownerPdf = await restrictedApp.request(`/api/papers/${aJson.paper.id}/pdf`, {
      headers: { Cookie: ownerCookie },
    });
    expect(ownerPdf.status).toBe(200);
    expect(ownerPdf.headers.get("content-type")).toBe("application/pdf");
    expect(ownerPdf.headers.get("content-disposition")).toBe("inline");
    expect(ownerPdf.headers.get("cache-control")).toBe("private, no-store");
    expect(ownerPdf.headers.get("x-content-type-options")).toBe("nosniff");
    expect((await ownerPdf.text()).startsWith("%PDF-1.4")).toBe(true);

    expect(
      (
        await restrictedApp.request(`/api/papers/${aJson.paper.id}/pdf`, {
          headers: { Cookie: colCookie },
        })
      ).status,
    ).toBe(404);

    // Mark paper A ready and share to lab -> colleague can read PDF & queuePosition becomes null
    await pool.query(
      "UPDATE translation_jobs SET status = 'ready', completed_at = NOW() WHERE id = $1",
      [aJson.jobId],
    );
    await pool.query("UPDATE papers SET status = 'ready' WHERE id = $1", [aJson.paper.id]);
    const readyJob = (await (
      await restrictedApp.request(`/api/jobs/${aJson.jobId}`, {
        headers: { Cookie: ownerCookie },
      })
    ).json()) as { job: { queuePosition: number | null } };
    expect(readyJob.job.queuePosition).toBeNull();

    expect(
      (
        await restrictedApp.request(`/api/papers/${aJson.paper.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json", Cookie: ownerCookie },
          body: JSON.stringify({ visibility: "lab" }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await restrictedApp.request(`/api/papers/${aJson.paper.id}/pdf`, {
          headers: { Cookie: colCookie },
        })
      ).status,
    ).toBe(200);

    await pool.query("DELETE FROM users WHERE email IN ($1, $2)", [ownerEmail, colEmail]);
  });
});
