import crypto from "node:crypto";
import path from "node:path";
import { zValidator } from "@hono/zod-validator";
import { and, desc, eq, inArray } from "drizzle-orm";
import { Hono } from "hono";
import {
  DocumentIRSchema,
  TranslationStyleSchema,
  UpdatePaperInputSchema,
  type PaperStatus,
  type PaperSummary,
  type TranslationStyle,
  type Visibility,
} from "@en-paper2jp/schema";
import { requireAuth, type AppBindings } from "../auth/middleware.js";
import {
  glossaries,
  glossaryEntries,
  papers,
  paperTags,
  translationJobs,
  type GlossarySnapshotItem,
} from "../db/schema.js";
import { exportPaperToStandaloneHtml } from "../exporter/html-exporter.js";

const PDF_MAGIC = Buffer.from("%PDF-", "ascii");
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sanitizeDownloadFilename(title: string): string {
  const cleaned = title
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
  return `${cleaned || "paper"}.bilingual.html`;
}

function normalizeTags(raw: string[] | string): string[] {
  const items = Array.isArray(raw) ? raw : raw.split(",");
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 40) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= 20) break;
  }
  return out;
}

export const paperRoutes = new Hono<AppBindings>()
  .use("*", requireAuth)
  .get("/", async (c) => {
    const db = c.get("db");
    const user = c.get("user");
    const q = (c.req.query("q") ?? "").trim().toLowerCase();
    const tagFilter = (c.req.query("tag") ?? "").trim().toLowerCase();
    const favoriteOnly = c.req.query("favorite") === "true";

    const paperRows = await db
      .select({
        paper: papers,
        glossaryName: glossaries.name,
      })
      .from(papers)
      .leftJoin(glossaries, eq(papers.glossaryId, glossaries.id))
      .where(eq(papers.userId, user.id))
      .orderBy(desc(papers.createdAt));

    const paperIds = paperRows.map((r) => r.paper.id);
    const tagsByPaper = new Map<string, string[]>();
    const latestJobByPaper = new Map<string, typeof translationJobs.$inferSelect>();

    if (paperIds.length > 0) {
      const tagRows = await db
        .select()
        .from(paperTags)
        .where(inArray(paperTags.paperId, paperIds));
      for (const tr of tagRows) {
        const list = tagsByPaper.get(tr.paperId) ?? [];
        list.push(tr.tag);
        tagsByPaper.set(tr.paperId, list);
      }

      const jobRows = await db
        .select()
        .from(translationJobs)
        .where(inArray(translationJobs.paperId, paperIds))
        .orderBy(desc(translationJobs.createdAt));
      for (const jr of jobRows) {
        if (!latestJobByPaper.has(jr.paperId)) {
          latestJobByPaper.set(jr.paperId, jr);
        }
      }
    }

    const result: PaperSummary[] = [];
    for (const { paper, glossaryName } of paperRows) {
      const tags = (tagsByPaper.get(paper.id) ?? []).sort();
      if (favoriteOnly && !paper.isFavorite) continue;
      if (tagFilter && !tags.some((t) => t.toLowerCase() === tagFilter)) continue;
      if (
        q &&
        !paper.title.toLowerCase().includes(q) &&
        !paper.originalFilename.toLowerCase().includes(q) &&
        !tags.some((t) => t.toLowerCase().includes(q))
      ) {
        continue;
      }

      const job = latestJobByPaper.get(paper.id) ?? null;
      result.push({
        id: paper.id,
        title: paper.title,
        originalFilename: paper.originalFilename,
        pageCount: paper.pageCount,
        status: paper.status as PaperStatus,
        translationStyle: paper.translationStyle as TranslationStyle,
        glossaryId: paper.glossaryId,
        glossaryName: glossaryName ?? null,
        isFavorite: paper.isFavorite,
        visibility: paper.visibility as Visibility,
        errorMessage: paper.errorMessage,
        tags,
        latestJob: job
          ? {
              id: job.id,
              paperId: job.paperId,
              status: job.status as PaperStatus,
              progressCurrent: job.progressCurrent,
              progressTotal: job.progressTotal,
              stageMessage: job.stageMessage,
              attempts: job.attempts,
              errorMessage: job.errorMessage,
              startedAt: job.startedAt ? job.startedAt.toISOString() : null,
              completedAt: job.completedAt ? job.completedAt.toISOString() : null,
              createdAt: job.createdAt.toISOString(),
            }
          : null,
        createdAt: paper.createdAt.toISOString(),
        updatedAt: paper.updatedAt.toISOString(),
      });
    }

    return c.json({ papers: result });
  })
  .post("/", async (c) => {
    const db = c.get("db");
    const storage = c.get("storage");
    const user = c.get("user");
    const config = c.get("config");

    const formData = await c.req.formData();
    const file = formData.get("file");
    if (!(file instanceof File)) {
      return c.json({ error: "PDFファイルを指定してください" }, 400);
    }

    if (file.size === 0) {
      return c.json({ error: "空のファイルはアップロードできません" }, 400);
    }
    if (file.size > config.maxUploadBytes) {
      return c.json(
        {
          error: `ファイルサイズが上限 (${Math.round(config.maxUploadBytes / 1024 / 1024)}MB) を超えています`,
        },
        413,
      );
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    if (buffer.length < 5 || !buffer.subarray(0, 5).equals(PDF_MAGIC)) {
      return c.json({ error: "有効なPDFファイルではありません（%PDF- ヘッダ不一致）" }, 400);
    }

    const originalFilename = path.basename(file.name || "paper.pdf").slice(0, 200);
    const defaultTitle = originalFilename.replace(/\.pdf$/i, "") || "Untitled Paper";
    const titleRaw = formData.get("title");
    const title =
      typeof titleRaw === "string" && titleRaw.trim()
        ? titleRaw.trim().slice(0, 300)
        : defaultTitle;

    const styleRaw = formData.get("translationStyle");
    const parsedStyle = TranslationStyleSchema.safeParse(
      typeof styleRaw === "string" ? styleRaw : "plain",
    );
    const translationStyle: TranslationStyle = parsedStyle.success
      ? parsedStyle.data
      : "plain";

    const glossaryIdRaw = formData.get("glossaryId");
    const glossaryId =
      typeof glossaryIdRaw === "string" && UUID_RE.test(glossaryIdRaw.trim())
        ? glossaryIdRaw.trim()
        : null;

    let glossarySnapshot: GlossarySnapshotItem[] = [];
    if (glossaryId) {
      const gRows = await db
        .select({ id: glossaries.id })
        .from(glossaries)
        .where(and(eq(glossaries.id, glossaryId), eq(glossaries.userId, user.id)))
        .limit(1);
      if (gRows.length === 0) {
        return c.json({ error: "指定された用語集が見つかりません" }, 404);
      }
      const entries = await db
        .select({
          source: glossaryEntries.sourceTerm,
          target: glossaryEntries.targetTerm,
        })
        .from(glossaryEntries)
        .where(eq(glossaryEntries.glossaryId, glossaryId));
      glossarySnapshot = entries;
    }

    const tagsRaw = formData.get("tags");
    const tags = typeof tagsRaw === "string" ? normalizeTags(tagsRaw) : [];

    const paperId = crypto.randomUUID();
    const pdfStorageKey = `papers/${paperId}/source.pdf`;
    const fileSha256 = crypto.createHash("sha256").update(buffer).digest("hex");

    await storage.putBuffer(pdfStorageKey, buffer);

    try {
      const created = await db.transaction(async (tx) => {
        const [paper] = await tx
          .insert(papers)
          .values({
            id: paperId,
            userId: user.id,
            title,
            originalFilename,
            fileSha256,
            pdfStorageKey,
            status: "queued",
            translationStyle,
            glossaryId,
            visibility: "private",
          })
          .returning();

        if (!paper) {
          throw new Error("Failed to insert paper");
        }

        if (tags.length > 0) {
          await tx
            .insert(paperTags)
            .values(tags.map((tag) => ({ paperId: paper.id, tag })));
        }

        const [job] = await tx
          .insert(translationJobs)
          .values({
            paperId: paper.id,
            userId: user.id,
            status: "queued",
            progressCurrent: 0,
            progressTotal: 0,
            stageMessage: "キュー待機中",
            glossarySnapshotJson: glossarySnapshot,
            translationStyle,
          })
          .returning();

        if (!job) {
          throw new Error("Failed to insert translation job");
        }

        return { paper, job };
      });

      return c.json(
        {
          paper: {
            id: created.paper.id,
            title: created.paper.title,
            originalFilename: created.paper.originalFilename,
            pageCount: created.paper.pageCount,
            status: created.paper.status as PaperStatus,
            translationStyle: created.paper.translationStyle as TranslationStyle,
            glossaryId: created.paper.glossaryId,
            glossaryName: null,
            isFavorite: created.paper.isFavorite,
            visibility: created.paper.visibility as Visibility,
            errorMessage: created.paper.errorMessage,
            tags,
            latestJob: {
              id: created.job.id,
              paperId: created.job.paperId,
              status: created.job.status as PaperStatus,
              progressCurrent: created.job.progressCurrent,
              progressTotal: created.job.progressTotal,
              stageMessage: created.job.stageMessage,
              attempts: created.job.attempts,
              errorMessage: created.job.errorMessage,
              startedAt: null,
              completedAt: null,
              createdAt: created.job.createdAt.toISOString(),
            },
            createdAt: created.paper.createdAt.toISOString(),
            updatedAt: created.paper.updatedAt.toISOString(),
          },
          jobId: created.job.id,
        },
        201,
      );
    } catch (err) {
      await storage.deletePrefix(`papers/${paperId}`);
      throw err;
    }
  })
  .get("/:id", async (c) => {
    const db = c.get("db");
    const user = c.get("user");
    const id = c.req.param("id");
    if (!UUID_RE.test(id)) {
      return c.json({ error: "論文が見つかりません" }, 404);
    }

    const rows = await db
      .select({ paper: papers, glossaryName: glossaries.name })
      .from(papers)
      .leftJoin(glossaries, eq(papers.glossaryId, glossaries.id))
      .where(and(eq(papers.id, id), eq(papers.userId, user.id)))
      .limit(1);

    const row = rows[0];
    if (!row) {
      return c.json({ error: "論文が見つかりません" }, 404);
    }

    const tagRows = await db
      .select({ tag: paperTags.tag })
      .from(paperTags)
      .where(eq(paperTags.paperId, id));

    const jobRows = await db
      .select()
      .from(translationJobs)
      .where(eq(translationJobs.paperId, id))
      .orderBy(desc(translationJobs.createdAt))
      .limit(1);
    const job = jobRows[0] ?? null;

    return c.json({
      paper: {
        id: row.paper.id,
        title: row.paper.title,
        originalFilename: row.paper.originalFilename,
        pageCount: row.paper.pageCount,
        status: row.paper.status as PaperStatus,
        translationStyle: row.paper.translationStyle as TranslationStyle,
        glossaryId: row.paper.glossaryId,
        glossaryName: row.glossaryName ?? null,
        isFavorite: row.paper.isFavorite,
        visibility: row.paper.visibility as Visibility,
        errorMessage: row.paper.errorMessage,
        tags: tagRows.map((t) => t.tag).sort(),
        latestJob: job
          ? {
              id: job.id,
              paperId: job.paperId,
              status: job.status as PaperStatus,
              progressCurrent: job.progressCurrent,
              progressTotal: job.progressTotal,
              stageMessage: job.stageMessage,
              attempts: job.attempts,
              errorMessage: job.errorMessage,
              startedAt: job.startedAt ? job.startedAt.toISOString() : null,
              completedAt: job.completedAt ? job.completedAt.toISOString() : null,
              createdAt: job.createdAt.toISOString(),
            }
          : null,
        createdAt: row.paper.createdAt.toISOString(),
        updatedAt: row.paper.updatedAt.toISOString(),
      },
    });
  })
  .patch("/:id", zValidator("json", UpdatePaperInputSchema), async (c) => {
    const db = c.get("db");
    const user = c.get("user");
    const id = c.req.param("id");
    if (!UUID_RE.test(id)) {
      return c.json({ error: "論文が見つかりません" }, 404);
    }
    const input = c.req.valid("json");

    const updated = await db.transaction(async (tx) => {
      const [paper] = await tx
        .update(papers)
        .set({
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.isFavorite !== undefined ? { isFavorite: input.isFavorite } : {}),
          updatedAt: new Date(),
        })
        .where(and(eq(papers.id, id), eq(papers.userId, user.id)))
        .returning();

      if (!paper) return null;

      if (input.tags !== undefined) {
        await tx.delete(paperTags).where(eq(paperTags.paperId, id));
        const normalized = normalizeTags(input.tags);
        if (normalized.length > 0) {
          await tx
            .insert(paperTags)
            .values(normalized.map((tag) => ({ paperId: id, tag })));
        }
      }

      return paper;
    });

    if (!updated) {
      return c.json({ error: "論文が見つかりません" }, 404);
    }
    return c.json({ ok: true, id: updated.id });
  })
  .delete("/:id", async (c) => {
    const db = c.get("db");
    const storage = c.get("storage");
    const user = c.get("user");
    const id = c.req.param("id");
    if (!UUID_RE.test(id)) {
      return c.json({ error: "論文が見つかりません" }, 404);
    }

    const [deleted] = await db
      .delete(papers)
      .where(and(eq(papers.id, id), eq(papers.userId, user.id)))
      .returning({ id: papers.id });

    if (!deleted) {
      return c.json({ error: "論文が見つかりません" }, 404);
    }

    await storage.deletePrefix(`papers/${id}`);
    return c.json({ ok: true });
  })
  .get("/:id/document", async (c) => {
    const db = c.get("db");
    const storage = c.get("storage");
    const user = c.get("user");
    const id = c.req.param("id");
    if (!UUID_RE.test(id)) {
      return c.json({ error: "論文が見つかりません" }, 404);
    }

    const rows = await db
      .select({ irStorageKey: papers.irStorageKey, status: papers.status })
      .from(papers)
      .where(and(eq(papers.id, id), eq(papers.userId, user.id)))
      .limit(1);

    const paper = rows[0];
    if (!paper) {
      return c.json({ error: "論文が見つかりません" }, 404);
    }
    if (!paper.irStorageKey || paper.status !== "ready") {
      return c.json({ error: "翻訳結果がまだ準備できていません" }, 409);
    }

    const raw = await storage.getBuffer(paper.irStorageKey);
    const parsed = DocumentIRSchema.safeParse(JSON.parse(raw.toString("utf-8")));
    if (!parsed.success) {
      return c.json(
        { error: "保存されたDocument IRのスキーマ検証に失敗しました" },
        500,
      );
    }
    return c.json({ document: parsed.data });
  })
  .get("/:id/assets/:filename", async (c) => {
    const db = c.get("db");
    const storage = c.get("storage");
    const user = c.get("user");
    const id = c.req.param("id");
    const filename = c.req.param("filename");

    if (!UUID_RE.test(id)) {
      return c.json({ error: "Not found" }, 404);
    }
    if (!/^[a-zA-Z0-9._-]+$/.test(filename) || filename.includes("..")) {
      return c.json({ error: "不正なアセット名です" }, 400);
    }

    const rows = await db
      .select({ id: papers.id })
      .from(papers)
      .where(and(eq(papers.id, id), eq(papers.userId, user.id)))
      .limit(1);
    if (rows.length === 0) {
      return c.json({ error: "論文が見つかりません" }, 404);
    }

    const key = `papers/${id}/assets/${filename}`;
    if (!(await storage.exists(key))) {
      return c.json({ error: "画像が見つかりません" }, 404);
    }
    const buf = await storage.getBuffer(key);
    const contentType = filename.toLowerCase().endsWith(".jpg") || filename.toLowerCase().endsWith(".jpeg")
      ? "image/jpeg"
      : "image/png";

    return new Response(new Uint8Array(buf), {
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "private, max-age=3600",
      },
    });
  })
  .get("/:id/export.html", async (c) => {
    const db = c.get("db");
    const storage = c.get("storage");
    const user = c.get("user");
    const id = c.req.param("id");
    if (!UUID_RE.test(id)) {
      return c.json({ error: "論文が見つかりません" }, 404);
    }

    const rows = await db
      .select({
        title: papers.title,
        irStorageKey: papers.irStorageKey,
        status: papers.status,
      })
      .from(papers)
      .where(and(eq(papers.id, id), eq(papers.userId, user.id)))
      .limit(1);

    const paper = rows[0];
    if (!paper) {
      return c.json({ error: "論文が見つかりません" }, 404);
    }
    if (!paper.irStorageKey || paper.status !== "ready") {
      return c.json({ error: "翻訳完了後にHTMLを出力できます" }, 409);
    }

    const raw = await storage.getBuffer(paper.irStorageKey);
    const doc = DocumentIRSchema.parse(JSON.parse(raw.toString("utf-8")));
    const html = await exportPaperToStandaloneHtml(doc, storage);
    const filename = sanitizeDownloadFilename(doc.metadata.title_en || paper.title);

    return new Response(html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
      },
    });
  });
