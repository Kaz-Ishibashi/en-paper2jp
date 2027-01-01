import crypto from "node:crypto";
import path from "node:path";
import { zValidator } from "@hono/zod-validator";
import { and, desc, eq, inArray, or } from "drizzle-orm";
import { Hono } from "hono";
import {
  DocumentIRSchema,
  RetranslateBlockInputSchema,
  RetranslatePaperInputSchema,
  TranslationStyleSchema,
  UpdatePaperInputSchema,
  UpsertAnnotationInputSchema,
  type BlockAnnotation,
  type HighlightColor,
  type JobSummary,
  type JobType,
  type PaperStatus,
  type PaperSummary,
  type TranslationStyle,
  type Visibility,
} from "@en-paper2jp/schema";
import { requireAuth, type AppBindings } from "../auth/middleware.js";
import type { Database } from "../db/index.js";
import {
  blockAnnotations,
  glossaries,
  glossaryEntries,
  papers,
  paperTags,
  translationJobs,
  users,
  type GlossarySnapshotItem,
} from "../db/schema.js";
import { exportPaperToStandaloneHtml } from "../exporter/html-exporter.js";

const PDF_MAGIC = Buffer.from("%PDF-", "ascii");
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BLOCK_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const ACTIVE_STATUSES = ["queued", "parsing", "translating"] as const;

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

function toJobSummary(job: typeof translationJobs.$inferSelect): JobSummary {
  return {
    id: job.id,
    paperId: job.paperId,
    jobType: job.jobType as JobType,
    targetBlockId: job.targetBlockId,
    status: job.status as PaperStatus,
    progressCurrent: job.progressCurrent,
    progressTotal: job.progressTotal,
    stageMessage: job.stageMessage,
    attempts: job.attempts,
    errorMessage: job.errorMessage,
    startedAt: job.startedAt ? job.startedAt.toISOString() : null,
    completedAt: job.completedAt ? job.completedAt.toISOString() : null,
    createdAt: job.createdAt.toISOString(),
  };
}

function toAnnotationDto(row: typeof blockAnnotations.$inferSelect): BlockAnnotation {
  return {
    id: row.id,
    paperId: row.paperId,
    userId: row.userId,
    blockId: row.blockId,
    color: row.color as HighlightColor,
    noteMd: row.noteMd,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function fetchAccessiblePaper(db: Database, id: string, userId: string) {
  const rows = await db
    .select({
      paper: papers,
      glossaryName: glossaries.name,
      ownerName: users.displayName,
    })
    .from(papers)
    .innerJoin(users, eq(papers.userId, users.id))
    .leftJoin(glossaries, eq(papers.glossaryId, glossaries.id))
    .where(eq(papers.id, id))
    .limit(1);

  const row = rows[0];
  if (!row) return null;
  const isOwner = row.paper.userId === userId;
  if (!isOwner && row.paper.visibility !== "lab") {
    return null;
  }
  return {
    paper: row.paper,
    glossaryName: row.glossaryName ?? null,
    ownerName: row.ownerName,
    isOwner,
  };
}

async function loadGlossarySnapshot(
  db: Database,
  glossaryId: string,
  userId: string,
): Promise<{ ok: true; snapshot: GlossarySnapshotItem[] } | { ok: false }> {
  const gRows = await db
    .select({ id: glossaries.id })
    .from(glossaries)
    .where(
      and(
        eq(glossaries.id, glossaryId),
        or(eq(glossaries.userId, userId), eq(glossaries.visibility, "lab")),
      ),
    )
    .limit(1);
  if (gRows.length === 0) {
    return { ok: false };
  }
  const entries = await db
    .select({
      source: glossaryEntries.sourceTerm,
      target: glossaryEntries.targetTerm,
    })
    .from(glossaryEntries)
    .where(eq(glossaryEntries.glossaryId, glossaryId));
  return { ok: true, snapshot: entries };
}

async function hasActiveJob(db: Database, paperId: string): Promise<boolean> {
  const rows = await db
    .select({ id: translationJobs.id })
    .from(translationJobs)
    .where(
      and(
        eq(translationJobs.paperId, paperId),
        inArray(translationJobs.status, [...ACTIVE_STATUSES]),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

export const paperRoutes = new Hono<AppBindings>()
  .use("*", requireAuth)
  .get("/", async (c) => {
    const db = c.get("db");
    const user = c.get("user");
    const q = (c.req.query("q") ?? "").trim().toLowerCase();
    const tagFilter = (c.req.query("tag") ?? "").trim().toLowerCase();
    const favoriteOnly = c.req.query("favorite") === "true";
    const scope = c.req.query("scope") ?? "mine";

    const scopeCond =
      scope === "lab"
        ? eq(papers.visibility, "lab")
        : scope === "all"
          ? or(eq(papers.userId, user.id), eq(papers.visibility, "lab"))
          : eq(papers.userId, user.id);

    const paperRows = await db
      .select({
        paper: papers,
        glossaryName: glossaries.name,
        ownerName: users.displayName,
      })
      .from(papers)
      .innerJoin(users, eq(papers.userId, users.id))
      .leftJoin(glossaries, eq(papers.glossaryId, glossaries.id))
      .where(scopeCond)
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
    for (const { paper, glossaryName, ownerName } of paperRows) {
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
        ownerId: paper.userId,
        ownerName,
        isOwner: paper.userId === user.id,
        errorMessage: paper.errorMessage,
        tags,
        latestJob: job ? toJobSummary(job) : null,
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
      const loaded = await loadGlossarySnapshot(db, glossaryId, user.id);
      if (!loaded.ok) {
        return c.json({ error: "指定された用語集が見つかりません" }, 404);
      }
      glossarySnapshot = loaded.snapshot;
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
            jobType: "full",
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
            ownerId: user.id,
            ownerName: user.displayName,
            isOwner: true,
            errorMessage: created.paper.errorMessage,
            tags,
            latestJob: toJobSummary(created.job),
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

    const access = await fetchAccessiblePaper(db, id, user.id);
    if (!access) {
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
        id: access.paper.id,
        title: access.paper.title,
        originalFilename: access.paper.originalFilename,
        pageCount: access.paper.pageCount,
        status: access.paper.status as PaperStatus,
        translationStyle: access.paper.translationStyle as TranslationStyle,
        glossaryId: access.paper.glossaryId,
        glossaryName: access.glossaryName,
        isFavorite: access.paper.isFavorite,
        visibility: access.paper.visibility as Visibility,
        ownerId: access.paper.userId,
        ownerName: access.ownerName,
        isOwner: access.isOwner,
        errorMessage: access.paper.errorMessage,
        tags: tagRows.map((t) => t.tag).sort(),
        latestJob: job ? toJobSummary(job) : null,
        createdAt: access.paper.createdAt.toISOString(),
        updatedAt: access.paper.updatedAt.toISOString(),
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

    const access = await fetchAccessiblePaper(db, id, user.id);
    if (!access) {
      return c.json({ error: "論文が見つかりません" }, 404);
    }
    if (!access.isOwner) {
      return c.json({ error: "この操作は所有者のみ実行できます" }, 403);
    }

    const updated = await db.transaction(async (tx) => {
      const [paper] = await tx
        .update(papers)
        .set({
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.isFavorite !== undefined ? { isFavorite: input.isFavorite } : {}),
          ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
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
    return c.json({ ok: true, id: updated.id, visibility: updated.visibility as Visibility });
  })
  .delete("/:id", async (c) => {
    const db = c.get("db");
    const storage = c.get("storage");
    const user = c.get("user");
    const id = c.req.param("id");
    if (!UUID_RE.test(id)) {
      return c.json({ error: "論文が見つかりません" }, 404);
    }

    const access = await fetchAccessiblePaper(db, id, user.id);
    if (!access) {
      return c.json({ error: "論文が見つかりません" }, 404);
    }
    if (!access.isOwner) {
      return c.json({ error: "この操作は所有者のみ実行できます" }, 403);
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

    const access = await fetchAccessiblePaper(db, id, user.id);
    if (!access) {
      return c.json({ error: "論文が見つかりません" }, 404);
    }
    if (!access.paper.irStorageKey || access.paper.status !== "ready") {
      return c.json({ error: "翻訳結果がまだ準備できていません" }, 409);
    }

    const raw = await storage.getBuffer(access.paper.irStorageKey);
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

    const access = await fetchAccessiblePaper(db, id, user.id);
    if (!access) {
      return c.json({ error: "論文が見つかりません" }, 404);
    }

    const key = `papers/${id}/assets/${filename}`;
    if (!(await storage.exists(key))) {
      return c.json({ error: "画像が見つかりません" }, 404);
    }
    const buf = await storage.getBuffer(key);
    const contentType =
      filename.toLowerCase().endsWith(".jpg") || filename.toLowerCase().endsWith(".jpeg")
        ? "image/jpeg"
        : "image/png";

    return new Response(new Uint8Array(buf), {
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "private, max-age=3600",
      },
    });
  })
  .get("/:id/annotations", async (c) => {
    const db = c.get("db");
    const user = c.get("user");
    const id = c.req.param("id");
    if (!UUID_RE.test(id)) {
      return c.json({ error: "論文が見つかりません" }, 404);
    }

    const access = await fetchAccessiblePaper(db, id, user.id);
    if (!access) {
      return c.json({ error: "論文が見つかりません" }, 404);
    }

    const rows = await db
      .select()
      .from(blockAnnotations)
      .where(
        and(eq(blockAnnotations.paperId, id), eq(blockAnnotations.userId, user.id)),
      );

    return c.json({ annotations: rows.map(toAnnotationDto) });
  })
  .put(
    "/:id/annotations/:blockId",
    zValidator("json", UpsertAnnotationInputSchema),
    async (c) => {
      const db = c.get("db");
      const user = c.get("user");
      const id = c.req.param("id");
      const blockId = c.req.param("blockId");
      if (!UUID_RE.test(id)) {
        return c.json({ error: "論文が見つかりません" }, 404);
      }
      if (!BLOCK_ID_RE.test(blockId)) {
        return c.json({ error: "不正なブロックIDです" }, 400);
      }

      const access = await fetchAccessiblePaper(db, id, user.id);
      if (!access) {
        return c.json({ error: "論文が見つかりません" }, 404);
      }

      const input = c.req.valid("json");
      if (input.color === "none" && input.noteMd.trim() === "") {
        await db
          .delete(blockAnnotations)
          .where(
            and(
              eq(blockAnnotations.paperId, id),
              eq(blockAnnotations.userId, user.id),
              eq(blockAnnotations.blockId, blockId),
            ),
          );
        return c.json({ annotation: null, deleted: true });
      }

      const now = new Date();
      const [row] = await db
        .insert(blockAnnotations)
        .values({
          paperId: id,
          userId: user.id,
          blockId,
          color: input.color,
          noteMd: input.noteMd,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [
            blockAnnotations.paperId,
            blockAnnotations.userId,
            blockAnnotations.blockId,
          ],
          set: {
            color: input.color,
            noteMd: input.noteMd,
            updatedAt: now,
          },
        })
        .returning();

      if (!row) {
        return c.json({ error: "注釈の保存に失敗しました" }, 500);
      }

      return c.json({ annotation: toAnnotationDto(row), deleted: false });
    },
  )
  .delete("/:id/annotations/:blockId", async (c) => {
    const db = c.get("db");
    const user = c.get("user");
    const id = c.req.param("id");
    const blockId = c.req.param("blockId");
    if (!UUID_RE.test(id)) {
      return c.json({ error: "論文が見つかりません" }, 404);
    }
    if (!BLOCK_ID_RE.test(blockId)) {
      return c.json({ error: "不正なブロックIDです" }, 400);
    }

    const access = await fetchAccessiblePaper(db, id, user.id);
    if (!access) {
      return c.json({ error: "論文が見つかりません" }, 404);
    }

    await db
      .delete(blockAnnotations)
      .where(
        and(
          eq(blockAnnotations.paperId, id),
          eq(blockAnnotations.userId, user.id),
          eq(blockAnnotations.blockId, blockId),
        ),
      );
    return c.json({ ok: true });
  })
  .post(
    "/:id/retranslate",
    zValidator("json", RetranslatePaperInputSchema),
    async (c) => {
      const db = c.get("db");
      const user = c.get("user");
      const id = c.req.param("id");
      if (!UUID_RE.test(id)) {
        return c.json({ error: "論文が見つかりません" }, 404);
      }

      const access = await fetchAccessiblePaper(db, id, user.id);
      if (!access) {
        return c.json({ error: "論文が見つかりません" }, 404);
      }
      if (!access.isOwner) {
        return c.json({ error: "この操作は所有者のみ実行できます" }, 403);
      }
      if (await hasActiveJob(db, id)) {
        return c.json({ error: "この論文は現在処理中です" }, 409);
      }

      const input = c.req.valid("json");
      const translationStyle = (input.translationStyle ??
        access.paper.translationStyle) as TranslationStyle;
      const glossaryId =
        input.glossaryId !== undefined ? input.glossaryId : access.paper.glossaryId;

      let glossarySnapshot: GlossarySnapshotItem[] = [];
      if (glossaryId) {
        const loaded = await loadGlossarySnapshot(db, glossaryId, user.id);
        if (!loaded.ok) {
          return c.json({ error: "指定された用語集が見つかりません" }, 404);
        }
        glossarySnapshot = loaded.snapshot;
      }

      const job = await db.transaction(async (tx) => {
        await tx
          .update(papers)
          .set({
            status: "queued",
            translationStyle,
            glossaryId,
            errorMessage: null,
            updatedAt: new Date(),
          })
          .where(eq(papers.id, id));

        const [createdJob] = await tx
          .insert(translationJobs)
          .values({
            paperId: id,
            userId: user.id,
            jobType: "full",
            status: "queued",
            progressCurrent: 0,
            progressTotal: 0,
            stageMessage: "再翻訳キュー待機中",
            glossarySnapshotJson: glossarySnapshot,
            translationStyle,
          })
          .returning();

        if (!createdJob) {
          throw new Error("Failed to enqueue retranslation job");
        }
        return createdJob;
      });

      return c.json({ jobId: job.id, job: toJobSummary(job) }, 202);
    },
  )
  .post(
    "/:id/blocks/:blockId/retranslate",
    zValidator("json", RetranslateBlockInputSchema),
    async (c) => {
      const db = c.get("db");
      const storage = c.get("storage");
      const user = c.get("user");
      const id = c.req.param("id");
      const blockId = c.req.param("blockId");
      if (!UUID_RE.test(id)) {
        return c.json({ error: "論文が見つかりません" }, 404);
      }
      if (!BLOCK_ID_RE.test(blockId)) {
        return c.json({ error: "不正なブロックIDです" }, 400);
      }

      const access = await fetchAccessiblePaper(db, id, user.id);
      if (!access) {
        return c.json({ error: "論文が見つかりません" }, 404);
      }
      if (!access.isOwner) {
        return c.json({ error: "この操作は所有者のみ実行できます" }, 403);
      }
      if (!access.paper.irStorageKey || access.paper.status !== "ready") {
        return c.json({ error: "翻訳完了後に段落を再翻訳できます" }, 409);
      }
      if (await hasActiveJob(db, id)) {
        return c.json({ error: "この論文は現在処理中です" }, 409);
      }

      const raw = await storage.getBuffer(access.paper.irStorageKey);
      const parsed = DocumentIRSchema.safeParse(JSON.parse(raw.toString("utf-8")));
      if (!parsed.success) {
        return c.json(
          { error: "保存されたDocument IRのスキーマ検証に失敗しました" },
          500,
        );
      }
      const targetBlock = parsed.data.blocks.find((b) => b.id === blockId);
      if (!targetBlock) {
        return c.json({ error: "指定されたブロックが見つかりません" }, 404);
      }
      if (targetBlock.skip_translation) {
        return c.json({ error: "このブロックは再翻訳対象外です" }, 400);
      }

      const input = c.req.valid("json");
      const translationStyle = (input.translationStyle ??
        access.paper.translationStyle) as TranslationStyle;
      const glossaryId =
        input.glossaryId !== undefined ? input.glossaryId : access.paper.glossaryId;

      let glossarySnapshot: GlossarySnapshotItem[] = [];
      if (glossaryId) {
        const loaded = await loadGlossarySnapshot(db, glossaryId, user.id);
        if (!loaded.ok) {
          return c.json({ error: "指定された用語集が見つかりません" }, 404);
        }
        glossarySnapshot = loaded.snapshot;
      }

      // Keep papers.status = 'ready' so the reader stays interactive while this block updates.
      const [job] = await db
        .insert(translationJobs)
        .values({
          paperId: id,
          userId: user.id,
          jobType: "block",
          targetBlockId: blockId,
          customContext: input.customContext ?? null,
          status: "queued",
          progressCurrent: 0,
          progressTotal: 1,
          stageMessage: "段落の再翻訳を待機中",
          glossarySnapshotJson: glossarySnapshot,
          translationStyle,
        })
        .returning();

      if (!job) {
        return c.json({ error: "再翻訳ジョブの登録に失敗しました" }, 500);
      }

      return c.json({ jobId: job.id, job: toJobSummary(job) }, 202);
    },
  )
  .get("/:id/export.html", async (c) => {
    const db = c.get("db");
    const storage = c.get("storage");
    const user = c.get("user");
    const id = c.req.param("id");
    if (!UUID_RE.test(id)) {
      return c.json({ error: "論文が見つかりません" }, 404);
    }

    const access = await fetchAccessiblePaper(db, id, user.id);
    if (!access) {
      return c.json({ error: "論文が見つかりません" }, 404);
    }
    if (!access.paper.irStorageKey || access.paper.status !== "ready") {
      return c.json({ error: "翻訳完了後にHTMLを出力できます" }, 409);
    }

    const includeNotes = c.req.query("includeNotes") !== "false";
    const annotationRows = includeNotes
      ? await db
          .select()
          .from(blockAnnotations)
          .where(
            and(
              eq(blockAnnotations.paperId, id),
              eq(blockAnnotations.userId, user.id),
            ),
          )
      : [];

    const raw = await storage.getBuffer(access.paper.irStorageKey);
    const doc = DocumentIRSchema.parse(JSON.parse(raw.toString("utf-8")));
    const html = await exportPaperToStandaloneHtml(
      doc,
      storage,
      annotationRows.map(toAnnotationDto),
    );
    const filename = sanitizeDownloadFilename(doc.metadata.title_en || access.paper.title);

    return new Response(html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
      },
    });
  });
