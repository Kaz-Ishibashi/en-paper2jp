import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import type { JobType, PaperStatus } from "@en-paper2jp/schema";
import { requireAuth, type AppBindings } from "../auth/middleware.js";
import { translationJobs } from "../db/schema.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const jobRoutes = new Hono<AppBindings>()
  .use("*", requireAuth)
  .get("/:id", async (c) => {
    const db = c.get("db");
    const user = c.get("user");
    const id = c.req.param("id");
    if (!UUID_RE.test(id)) {
      return c.json({ error: "ジョブが見つかりません" }, 404);
    }

    const rows = await db
      .select()
      .from(translationJobs)
      .where(and(eq(translationJobs.id, id), eq(translationJobs.userId, user.id)))
      .limit(1);
    const job = rows[0];
    if (!job) {
      return c.json({ error: "ジョブが見つかりません" }, 404);
    }

    return c.json({
      job: {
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
      },
    });
  });
