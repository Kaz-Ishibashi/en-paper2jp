import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { AppConfig } from "../src/config.js";
import { createDatabase } from "../src/db/index.js";
import { runMigrations } from "../src/db/migrate.js";
import { LocalVolumeStorage } from "../src/storage/local.js";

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
});
