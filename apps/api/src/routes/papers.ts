import crypto from "node:crypto";
import path from "node:path";
import { zValidator } from "@hono/zod-validator";
import { and, asc, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  DocumentIRSchema,
  PatchAnnotationInputSchema,
  RetranslateBlockInputSchema,
  RetranslatePaperInputSchema,
  TranslationStyleSchema,
  UpdatePaperInputSchema,
  UpsertAnnotationInputSchema,
  type BlockAnnotation,
  type DocumentIR,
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
import { generateBibtex } from "../exporter/bibtex.js";
import { exportPaperToStandaloneHtml } from "../exporter/html-exporter.js";
import { exportPaperToMarkdown } from "../exporter/markdown-exporter.js";

const PDF_MAGIC = Buffer.from("%PDF-", "ascii");
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BLOCK_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const ACTIVE_STATUSES = ["queued", "parsing", "translating"] as const;

type JobRowLite = {
  id: string;
  paperId: string;
  jobType: string;
  targetBlockId: string | null;
  status: string;
  progressCurrent: number;
  progressTotal: number;
  stageMessage: string;
  attempts: number;
  errorMessage: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
};

function isPgUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: string; cause?: { code?: string } };
  return e.code === "23505" || e.cause?.code === "23505";
}

function canonicalizeGlossarySnapshot(items: GlossarySnapshotItem[]): string {
  const normalized = items
    .map((item) => ({
      source: item.source.trim(),
      target: item.target.trim(),
    }))
    .sort((a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target));
  return JSON.stringify(normalized);
}

function stripTranslationsFromIr(ir: DocumentIR): DocumentIR {
  return {
    ...ir,
    metadata: {
      ...ir.metadata,
      title_ja: "",
      abstract_ja: "",
    },
    sections: ir.sections.map((s) => ({ ...s, title_ja: "" })),
    blocks: ir.blocks.map((b) => (b.skip_translation ? b : { ...b, target_ja: "" })),
    assets: ir.assets.map((a) => ({
      ...a,
      caption_ja: "",
      table_headers_ja: [],
      table_rows_ja: [],
    })),
  };
}

function sanitizeDownloadFilename(title: string): string {
  const cleaned = title
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "")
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

function toJobSummary(job: JobRowLite, queuePosition: number | null = null): JobSummary {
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
    queuePosition,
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

function maskGlossaryForRequester(
  glossaryId: string | null,
  glossaryName: string | null,
  glossaryOwnerId: string | null,
  glossaryVisibility: string | null,
  requesterId: string,
): { glossaryId: string | null; glossaryName: string | null } {
  if (!glossaryId) return { glossaryId: null, glossaryName: null };
  if (glossaryOwnerId === requesterId || glossaryVisibility === "lab") {
    return { glossaryId, glossaryName: glossaryName ?? null };
  }
  return { glossaryId: null, glossaryName: null };
}

async function fetchAccessiblePaper(db: Database, id: string, userId: string) {
  const rows = await db
    .select({
      paper: papers,
      glossaryName: glossaries.name,
      glossaryOwnerId: glossaries.userId,
      glossaryVisibility: glossaries.visibility,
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
  const maskedGlossary = maskGlossaryForRequester(
    row.paper.glossaryId,
    row.glossaryName,
    row.glossaryOwnerId,
    row.glossaryVisibility,
    userId,
  );
  return {
    paper: row.paper,
    glossaryId: maskedGlossary.glossaryId,
    glossaryName: maskedGlossary.glossaryName,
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

async function fetchLatestJobsByPaper(
  db: Database,
  paperIds: string[],
): Promise<Map<string, JobRowLite>> {
  const map = new Map<string, JobRowLite>();
  if (paperIds.length === 0) return map;

  // Exclude glossary_snapshot_json and fetch at most one latest job per paper.
  const rows = await db
    .selectDistinctOn([translationJobs.paperId], {
      id: translationJobs.id,
      paperId: translationJobs.paperId,
      jobType: translationJobs.jobType,
      targetBlockId: translationJobs.targetBlockId,
      status: translationJobs.status,
      progressCurrent: translationJobs.progressCurrent,
      progressTotal: translationJobs.progressTotal,
      stageMessage: translationJobs.stageMessage,
      attempts: translationJobs.attempts,
      errorMessage: translationJobs.errorMessage,
      startedAt: translationJobs.startedAt,
      completedAt: translationJobs.completedAt,
      createdAt: translationJobs.createdAt,
    })
    .from(translationJobs)
    .where(inArray(translationJobs.paperId, paperIds))
    .orderBy(translationJobs.paperId, desc(translationJobs.createdAt));

  for (const row of rows) {
    map.set(row.paperId, row);
  }
  return map;
}

async function fetchQueuePositions(
  db: Database,
  jobs: JobRowLite[],
): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  if (!jobs.some((j) => j.status === "queued")) {
    return map;
  }
  const queuedRows = await db
    .select({ id: translationJobs.id })
    .from(translationJobs)
    .where(eq(translationJobs.status, "queued"))
    .orderBy(asc(translationJobs.createdAt), asc(translationJobs.id));
  queuedRows.forEach((row, index) => {
    map.set(row.id, index + 1);
  });
  return map;
}

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, "\\$&");
}

function buildSearchTextFromIr(doc: DocumentIR, maxChars = 120_000): string {
  const parts: string[] = [
    doc.metadata.title_en,
    doc.metadata.title_ja,
    doc.metadata.abstract_en,
    doc.metadata.abstract_ja,
  ];
  for (const b of doc.blocks) {
    if (b.kind === "reference") continue;
    if (b.source_en) parts.push(b.source_en);
    if (b.target_ja && b.target_ja !== b.source_en) parts.push(b.target_ja);
  }
  for (const a of doc.assets) {
    if (a.caption_en) parts.push(a.caption_en);
    if (a.caption_ja && a.caption_ja !== a.caption_en) parts.push(a.caption_ja);
  }
  return parts.join(" ").replace(/\s+/g, " ").trim().slice(0, maxChars);
}

export const paperRoutes = new Hono<AppBindings>()
  .use("*", requireAuth)
  .get("/", async (c) => {
    const db = c.get("db");
    const user = c.get("user");
    const qRaw = (c.req.query("q") ?? "").trim();
    const tagFilter = (c.req.query("tag") ?? "").trim().toLowerCase();
    const favoriteOnly = c.req.query("favorite") === "true";
    const scope = c.req.query("scope") ?? "mine";

    const parsedLimit = Number(c.req.query("limit") ?? "50");
    const limit = Number.isFinite(parsedLimit)
      ? Math.min(100, Math.max(1, Math.floor(parsedLimit)))
      : 50;
    const parsedOffset = Number(c.req.query("offset") ?? "0");
    const offset = Number.isFinite(parsedOffset) ? Math.max(0, Math.floor(parsedOffset)) : 0;

    const conditions = [];
    if (scope === "lab") {
      conditions.push(eq(papers.visibility, "lab"));
    } else if (scope === "all") {
      conditions.push(or(eq(papers.userId, user.id), eq(papers.visibility, "lab")));
    } else {
      conditions.push(eq(papers.userId, user.id));
    }

    // Favorites are owner-only on the papers table; never filter or leak another user's star.
    if (favoriteOnly) {
      conditions.push(and(eq(papers.userId, user.id), eq(papers.isFavorite, true)));
    }
    if (tagFilter) {
      conditions.push(
        sql`EXISTS (
          SELECT 1 FROM paper_tags pt
          WHERE pt.paper_id = ${papers.id} AND LOWER(pt.tag) = ${tagFilter}
        )`,
      );
    }
    if (qRaw) {
      const likePat = `%${escapeLikePattern(qRaw)}%`;
      conditions.push(
        or(
          sql`${papers.title} ILIKE ${likePat} ESCAPE '\\'`,
          sql`${papers.originalFilename} ILIKE ${likePat} ESCAPE '\\'`,
          sql`${papers.searchText} ILIKE ${likePat} ESCAPE '\\'`,
          sql`EXISTS (
            SELECT 1 FROM paper_tags pt
            WHERE pt.paper_id = ${papers.id}
              AND pt.tag ILIKE ${likePat} ESCAPE '\\'
          )`,
          // Never search another user's private annotations on lab-shared papers.
          sql`EXISTS (
            SELECT 1 FROM block_annotations ba
            WHERE ba.paper_id = ${papers.id}
              AND ba.user_id = ${user.id}
              AND ba.note_md ILIKE ${likePat} ESCAPE '\\'
          )`,
        ),
      );
    }

    const whereClause = and(...conditions);

    const [countRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(papers)
      .where(whereClause);
    const total = Number(countRow?.count ?? 0);

    const paperRows = await db
      .select({
        paper: papers,
        glossaryName: glossaries.name,
        glossaryOwnerId: glossaries.userId,
        glossaryVisibility: glossaries.visibility,
        ownerName: users.displayName,
      })
      .from(papers)
      .innerJoin(users, eq(papers.userId, users.id))
      .leftJoin(glossaries, eq(papers.glossaryId, glossaries.id))
      .where(whereClause)
      .orderBy(desc(papers.createdAt), desc(papers.id))
      .limit(limit)
      .offset(offset);

    const paperIds = paperRows.map((r) => r.paper.id);
    const ownedPaperIds = paperRows
      .filter((r) => r.paper.userId === user.id)
      .map((r) => r.paper.id);
    const tagsByPaper = new Map<string, string[]>();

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
    }

    const latestJobByPaper = await fetchLatestJobsByPaper(db, ownedPaperIds);
    const queuePositions = await fetchQueuePositions(db, Array.from(latestJobByPaper.values()));

    const result: PaperSummary[] = paperRows.map((row) => {
      const { paper, ownerName } = row;
      const isOwner = paper.userId === user.id;
      const tags = (tagsByPaper.get(paper.id) ?? []).sort();
      const maskedGlossary = maskGlossaryForRequester(
        paper.glossaryId,
        row.glossaryName,
        row.glossaryOwnerId,
        row.glossaryVisibility,
        user.id,
      );
      const job = isOwner ? (latestJobByPaper.get(paper.id) ?? null) : null;
      return {
        id: paper.id,
        title: paper.title,
        originalFilename: paper.originalFilename,
        pageCount: paper.pageCount,
        status: paper.status as PaperStatus,
        partialReady: paper.partialReady,
        translationStyle: paper.translationStyle as TranslationStyle,
        glossaryId: maskedGlossary.glossaryId,
        glossaryName: maskedGlossary.glossaryName,
        isFavorite: isOwner ? paper.isFavorite : false,
        visibility: paper.visibility as Visibility,
        ownerId: paper.userId,
        ownerName,
        isOwner,
        errorMessage: isOwner ? paper.errorMessage : null,
        tags,
        latestJob: job ? toJobSummary(job, queuePositions.get(job.id) ?? null) : null,
        createdAt: paper.createdAt.toISOString(),
        updatedAt: paper.updatedAt.toISOString(),
      };
    });

    return c.json({
      papers: result,
      total,
      limit,
      offset,
      hasMore: offset + result.length < total,
    });
  })
  .post("/", async (c) => {
    const db = c.get("db");
    const storage = c.get("storage");
    const user = c.get("user");
    const config = c.get("config");

    const contentLengthHeader = c.req.header("content-length");
    if (contentLengthHeader) {
      const contentLength = Number(contentLengthHeader);
      if (Number.isFinite(contentLength) && contentLength > config.maxUploadBytes + 2 * 1024 * 1024) {
        return c.json(
          {
            error: `ファイルサイズが上限 (${Math.round(config.maxUploadBytes / 1024 / 1024)}MB) を超えています`,
          },
          413,
        );
      }
    }

    let formData: FormData;
    try {
      formData = await c.req.formData();
    } catch {
      return c.json({ error: "multipart/form-data 形式でアップロードしてください" }, 400);
    }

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

    // SHA-256 reuse: skip Docling parsing (or reuse translation immediately) when identical PDF exists.
    let reusedIrKey: string | null = null;
    let reusedPageCount = 0;
    let reusedSearchText = "";
    let instantReady = false;
    try {
      const donorRows = await db
        .select()
        .from(papers)
        .where(
          and(
            eq(papers.fileSha256, fileSha256),
            eq(papers.status, "ready"),
            isNotNull(papers.irStorageKey),
            or(eq(papers.userId, user.id), eq(papers.visibility, "lab")),
          ),
        )
        .orderBy(desc(papers.updatedAt));

      const donorIds = donorRows.map((d) => d.id);
      const donorJobs =
        donorIds.length > 0
          ? await db
              .selectDistinctOn([translationJobs.paperId], {
                paperId: translationJobs.paperId,
                glossarySnapshotJson: translationJobs.glossarySnapshotJson,
              })
              .from(translationJobs)
              .where(
                and(
                  inArray(translationJobs.paperId, donorIds),
                  eq(translationJobs.jobType, "full"),
                  eq(translationJobs.status, "ready"),
                ),
              )
              .orderBy(
                translationJobs.paperId,
                desc(translationJobs.completedAt),
                desc(translationJobs.createdAt),
              )
          : [];
      const donorSnapshotByPaper = new Map(
        donorJobs.map((j) => [
          j.paperId,
          canonicalizeGlossarySnapshot(j.glossarySnapshotJson ?? []),
        ]),
      );
      const targetSnapshotKey = canonicalizeGlossarySnapshot(glossarySnapshot);
      const exactDonor = donorRows.find(
        (d) =>
          d.translationStyle === translationStyle &&
          donorSnapshotByPaper.get(d.id) === targetSnapshotKey,
      );
      const donor = exactDonor ?? donorRows[0] ?? null;
      if (donor && donor.irStorageKey && (await storage.exists(donor.irStorageKey))) {
        const donorRaw = await storage.getBuffer(donor.irStorageKey);
        const donorParsed = DocumentIRSchema.safeParse(JSON.parse(donorRaw.toString("utf-8")));
        if (donorParsed.success) {
          const targetIrKey = `papers/${paperId}/document.ir.json`;
          await storage.copyPrefix(
            `papers/${donor.id}/assets`,
            `papers/${paperId}/assets`,
          );
          const clonedIr = exactDonor
            ? { ...donorParsed.data, paper_id: paperId }
            : stripTranslationsFromIr({ ...donorParsed.data, paper_id: paperId });
          await storage.putBuffer(
            targetIrKey,
            Buffer.from(JSON.stringify(clonedIr, null, 2), "utf-8"),
          );
          reusedIrKey = targetIrKey;
          reusedPageCount = donor.pageCount || donorParsed.data.metadata.page_count;
          reusedSearchText = exactDonor
            ? donor.searchText || buildSearchTextFromIr(clonedIr)
            : buildSearchTextFromIr(clonedIr);
          instantReady = Boolean(exactDonor);
        }
      }
    } catch {
      // Fall through to normal fresh pipeline if donor copy fails
      await storage.deletePrefix(`papers/${paperId}/assets`).catch(() => undefined);
      reusedIrKey = null;
      reusedPageCount = 0;
      reusedSearchText = "";
      instantReady = false;
    }

    const initialStatus: PaperStatus = instantReady ? "ready" : "queued";
    const initialStage = instantReady
      ? "同一PDFの既存訳を再利用"
      : reusedIrKey
        ? "同一PDFの解析結果を再利用して翻訳待機中"
        : "キュー待機中";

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
            irStorageKey: reusedIrKey,
            pageCount: reusedPageCount,
            status: initialStatus,
            partialReady: instantReady,
            translationStyle,
            glossaryId,
            visibility: "private",
            searchText: reusedSearchText,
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

        const now = new Date();
        const [job] = await tx
          .insert(translationJobs)
          .values({
            paperId: paper.id,
            userId: user.id,
            jobType: "full",
            status: initialStatus,
            progressCurrent: instantReady ? 1 : 0,
            progressTotal: instantReady ? 1 : 0,
            stageMessage: initialStage,
            glossarySnapshotJson: glossarySnapshot,
            translationStyle,
            forceReparse: false,
            startedAt: instantReady ? now : null,
            completedAt: instantReady ? now : null,
          })
          .returning();

        if (!job) {
          throw new Error("Failed to insert translation job");
        }

        return { paper, job };
      });

      const createdQueuePos =
        created.job.status === "queued"
          ? (await fetchQueuePositions(db, [created.job])).get(created.job.id) ?? null
          : null;

      return c.json(
        {
          paper: {
            id: created.paper.id,
            title: created.paper.title,
            originalFilename: created.paper.originalFilename,
            pageCount: created.paper.pageCount,
            status: created.paper.status as PaperStatus,
            partialReady: created.paper.partialReady,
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
            latestJob: toJobSummary(created.job, createdQueuePos),
            createdAt: created.paper.createdAt.toISOString(),
            updatedAt: created.paper.updatedAt.toISOString(),
          },
          jobId: created.job.id,
          reused: Boolean(reusedIrKey),
          instantReady,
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

    const latestJobMap = access.isOwner
      ? await fetchLatestJobsByPaper(db, [id])
      : new Map<string, JobRowLite>();
    const job = latestJobMap.get(id) ?? null;
    const queuePos = job
      ? (await fetchQueuePositions(db, [job])).get(job.id) ?? null
      : null;

    return c.json({
      paper: {
        id: access.paper.id,
        title: access.paper.title,
        originalFilename: access.paper.originalFilename,
        pageCount: access.paper.pageCount,
        status: access.paper.status as PaperStatus,
        partialReady: access.paper.partialReady,
        translationStyle: access.paper.translationStyle as TranslationStyle,
        glossaryId: access.glossaryId,
        glossaryName: access.glossaryName,
        isFavorite: access.isOwner ? access.paper.isFavorite : false,
        visibility: access.paper.visibility as Visibility,
        ownerId: access.paper.userId,
        ownerName: access.ownerName,
        isOwner: access.isOwner,
        errorMessage: access.isOwner ? access.paper.errorMessage : null,
        tags: tagRows.map((t) => t.tag).sort(),
        latestJob: job ? toJobSummary(job, queuePos) : null,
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
    if (input.visibility === "lab" && access.paper.status !== "ready") {
      return c.json({ error: "翻訳完了後の論文のみ研究室に共有できます" }, 400);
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
    const readable =
      access.paper.irStorageKey &&
      (access.paper.status === "ready" ||
        (access.paper.status === "translating" && access.paper.partialReady));
    if (!readable || !access.paper.irStorageKey) {
      return c.json({ error: "翻訳結果がまだ準備できていません" }, 409);
    }

    let raw: Buffer;
    try {
      raw = await storage.getBuffer(access.paper.irStorageKey);
    } catch {
      return c.json({ error: "翻訳データファイルが見つかりません" }, 404);
    }
    let jsonObj: unknown;
    try {
      jsonObj = JSON.parse(raw.toString("utf-8"));
    } catch {
      return c.json({ error: "保存されたDocument IRの読み込みに失敗しました" }, 500);
    }
    const parsed = DocumentIRSchema.safeParse(jsonObj);
    if (!parsed.success) {
      return c.json(
        { error: "保存されたDocument IRのスキーマ検証に失敗しました" },
        500,
      );
    }
    return c.json({
      document: parsed.data,
      partial: access.paper.status !== "ready",
      status: access.paper.status as PaperStatus,
    });
  })
  .get("/:id/pdf", async (c) => {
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

    const key = access.paper.pdfStorageKey;
    if (!key || !(await storage.exists(key))) {
      return c.json({ error: "元PDFファイルが見つかりません" }, 404);
    }

    const buf = await storage.getBuffer(key);
    return new Response(new Uint8Array(buf), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": "inline",
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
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
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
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
  .patch(
    "/:id/annotations/:blockId",
    zValidator("json", PatchAnnotationInputSchema),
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
      const result = await db.transaction(async (tx) => {
        const existingRows = await tx
          .select()
          .from(blockAnnotations)
          .where(
            and(
              eq(blockAnnotations.paperId, id),
              eq(blockAnnotations.userId, user.id),
              eq(blockAnnotations.blockId, blockId),
            ),
          )
          .for("update")
          .limit(1);
        const existing = existingRows[0];
        const nextColor = input.color ?? ((existing?.color as HighlightColor) || "none");
        const nextNoteMd = input.noteMd ?? existing?.noteMd ?? "";

        if (nextColor === "none" && nextNoteMd.trim() === "") {
          if (existing) {
            await tx.delete(blockAnnotations).where(eq(blockAnnotations.id, existing.id));
          }
          return { annotation: null, deleted: true };
        }

        const now = new Date();
        const [row] = await tx
          .insert(blockAnnotations)
          .values({
            paperId: id,
            userId: user.id,
            blockId,
            color: nextColor,
            noteMd: nextNoteMd,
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
              color: nextColor,
              noteMd: nextNoteMd,
              updatedAt: now,
            },
          })
          .returning();

        if (!row) throw new Error("Failed to patch annotation");
        return { annotation: toAnnotationDto(row), deleted: false };
      });

      return c.json(result);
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

      const input = c.req.valid("json");
      const translationStyle = (input.translationStyle ??
        access.paper.translationStyle) as TranslationStyle;
      const glossaryId =
        input.glossaryId !== undefined ? input.glossaryId : access.paper.glossaryId;
      const forceReparse = input.forceReparse ?? false;

      let glossarySnapshot: GlossarySnapshotItem[] = [];
      if (glossaryId) {
        const loaded = await loadGlossarySnapshot(db, glossaryId, user.id);
        if (!loaded.ok) {
          if (input.glossaryId === undefined) {
            glossarySnapshot = [];
          } else {
            return c.json({ error: "指定された用語集が見つかりません" }, 404);
          }
        } else {
          glossarySnapshot = loaded.snapshot;
        }
      }

      try {
        const result = await db.transaction(async (tx) => {
          const lockedRows = await tx
            .select({
              id: papers.id,
              status: papers.status,
              irStorageKey: papers.irStorageKey,
              partialReady: papers.partialReady,
            })
            .from(papers)
            .where(eq(papers.id, id))
            .for("update")
            .limit(1);
          const locked = lockedRows[0];
          if (!locked) return { kind: "not_found" as const };

          const activeRows = await tx
            .select({ id: translationJobs.id })
            .from(translationJobs)
            .where(
              and(
                eq(translationJobs.paperId, id),
                inArray(translationJobs.status, [...ACTIVE_STATUSES]),
              ),
            )
            .limit(1);
          if (activeRows.length > 0) {
            return { kind: "conflict" as const };
          }

          const keepPartial = Boolean(locked.irStorageKey) && locked.partialReady && !forceReparse;
          await tx
            .update(papers)
            .set({
              status: "queued",
              partialReady: keepPartial,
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
              forceReparse,
            })
            .returning();

          if (!createdJob) {
            throw new Error("Failed to enqueue retranslation job");
          }
          return { kind: "ok" as const, job: createdJob };
        });

        if (result.kind === "not_found") {
          return c.json({ error: "論文が見つかりません" }, 404);
        }
        if (result.kind === "conflict") {
          return c.json({ error: "この論文は現在処理中です" }, 409);
        }
        const qPos =
          result.job.status === "queued"
            ? (await fetchQueuePositions(db, [result.job])).get(result.job.id) ?? null
            : null;
        return c.json({ jobId: result.job.id, job: toJobSummary(result.job, qPos) }, 202);
      } catch (err) {
        if (isPgUniqueViolation(err)) {
          return c.json({ error: "この論文は現在処理中です" }, 409);
        }
        throw err;
      }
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

      let raw: Buffer;
      try {
        raw = await storage.getBuffer(access.paper.irStorageKey);
      } catch {
        return c.json({ error: "翻訳データファイルが見つかりません" }, 404);
      }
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
          // If the paper's previously linked glossary was privatized by another user, fall back cleanly.
          if (input.glossaryId === undefined) {
            glossarySnapshot = [];
          } else {
            return c.json({ error: "指定された用語集が見つかりません" }, 404);
          }
        } else {
          glossarySnapshot = loaded.snapshot;
        }
      }

      try {
        const result = await db.transaction(async (tx) => {
          const lockedRows = await tx
            .select({ id: papers.id, status: papers.status })
            .from(papers)
            .where(eq(papers.id, id))
            .for("update")
            .limit(1);
          const locked = lockedRows[0];
          if (!locked) return { kind: "not_found" as const };
          if (locked.status !== "ready") return { kind: "not_ready" as const };

          const activeRows = await tx
            .select({ id: translationJobs.id })
            .from(translationJobs)
            .where(
              and(
                eq(translationJobs.paperId, id),
                inArray(translationJobs.status, [...ACTIVE_STATUSES]),
              ),
            )
            .limit(1);
          if (activeRows.length > 0) {
            return { kind: "conflict" as const };
          }

          // Keep papers.status = 'ready' so the reader stays interactive while this block updates.
          const [job] = await tx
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
              forceReparse: false,
            })
            .returning();

          if (!job) throw new Error("Failed to enqueue block retranslation job");
          return { kind: "ok" as const, job };
        });

        if (result.kind === "not_found") {
          return c.json({ error: "論文が見つかりません" }, 404);
        }
        if (result.kind === "not_ready" || result.kind === "conflict") {
          return c.json({ error: "この論文は現在処理中です" }, 409);
        }
        const qPos =
          result.job.status === "queued"
            ? (await fetchQueuePositions(db, [result.job])).get(result.job.id) ?? null
            : null;
        return c.json({ jobId: result.job.id, job: toJobSummary(result.job, qPos) }, 202);
      } catch (err) {
        if (isPgUniqueViolation(err)) {
          return c.json({ error: "この論文は現在処理中です" }, 409);
        }
        throw err;
      }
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

    let raw: Buffer;
    try {
      raw = await storage.getBuffer(access.paper.irStorageKey);
    } catch {
      return c.json({ error: "翻訳データファイルが見つかりません" }, 404);
    }
    let doc;
    try {
      doc = DocumentIRSchema.parse(JSON.parse(raw.toString("utf-8")));
    } catch {
      return c.json({ error: "保存されたDocument IRのスキーマ検証に失敗しました" }, 500);
    }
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
        "X-Content-Type-Options": "nosniff",
      },
    });
  })
  .get("/:id/export.md", async (c) => {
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
      return c.json({ error: "翻訳完了後にMarkdownを出力できます" }, 409);
    }

    const mode: "full" | "notes" = c.req.query("mode") === "notes" ? "notes" : "full";
    const includeNotes = mode === "notes" ? true : c.req.query("includeNotes") !== "false";
    const download = c.req.query("download") === "true";

    const [annotationRows, tagRows] = await Promise.all([
      includeNotes
        ? db
            .select()
            .from(blockAnnotations)
            .where(
              and(
                eq(blockAnnotations.paperId, id),
                eq(blockAnnotations.userId, user.id),
              ),
            )
        : Promise.resolve([]),
      db
        .select({ tag: paperTags.tag })
        .from(paperTags)
        .where(eq(paperTags.paperId, id)),
    ]);

    let raw: Buffer;
    try {
      raw = await storage.getBuffer(access.paper.irStorageKey);
    } catch {
      return c.json({ error: "翻訳データファイルが見つかりません" }, 404);
    }
    let doc: DocumentIR;
    try {
      doc = DocumentIRSchema.parse(JSON.parse(raw.toString("utf-8")));
    } catch {
      return c.json({ error: "保存されたDocument IRのスキーマ検証に失敗しました" }, 500);
    }

    const markdown = exportPaperToMarkdown(doc, {
      mode,
      annotations: annotationRows.map(toAnnotationDto),
      tags: tagRows.map((t) => t.tag).sort(),
      originalFilename: access.paper.originalFilename,
      includeNotes,
    });
    const baseFilename = sanitizeDownloadFilename(doc.metadata.title_en || access.paper.title)
      .replace(/\.bilingual\.html$/i, "");
    const suffix = mode === "notes" ? ".notes.md" : ".bilingual.md";
    const disposition = download ? "attachment" : "inline";

    return new Response(markdown, {
      headers: {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": `${disposition}; filename="${baseFilename}${suffix}"`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  })
  .get("/:id/bibtex", async (c) => {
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
    if (
      !access.paper.irStorageKey ||
      (access.paper.status !== "ready" && !access.paper.partialReady)
    ) {
      return c.json({ error: "解析データ準備後にBibTeXを生成できます" }, 409);
    }

    let raw: Buffer;
    try {
      raw = await storage.getBuffer(access.paper.irStorageKey);
    } catch {
      return c.json({ error: "翻訳データファイルが見つかりません" }, 404);
    }
    let doc: DocumentIR;
    try {
      doc = DocumentIRSchema.parse(JSON.parse(raw.toString("utf-8")));
    } catch {
      return c.json({ error: "保存されたDocument IRのスキーマ検証に失敗しました" }, 500);
    }

    const fallbackYear = access.paper.createdAt.getUTCFullYear();
    return c.json(generateBibtex(doc, fallbackYear));
  });
