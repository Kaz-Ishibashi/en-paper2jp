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
});
