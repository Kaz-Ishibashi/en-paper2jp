import { zValidator } from "@hono/zod-validator";
import { and, asc, desc, eq, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  CreateGlossaryEntryInputSchema,
  CreateGlossaryInputSchema,
  CreatePresetGlossaryInputSchema,
  ImportGlossaryInputSchema,
  UpdateGlossaryInputSchema,
  type GlossaryDomain,
  type Visibility,
} from "@en-paper2jp/schema";
import { requireAuth, type AppBindings } from "../auth/middleware.js";
import { glossaries, glossaryEntries, users } from "../db/schema.js";
import {
  parseGlossaryDelimited,
  serializeGlossaryDelimited,
} from "../lib/glossary-csv.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PRESET_DATA: Record<
  "stem_ai" | "medical_clinical",
  {
    name: string;
    domain: GlossaryDomain;
    description: string;
    entries: Array<{ sourceTerm: string; targetTerm: string; note: string }>;
  }
> = {
  stem_ai: {
    name: "理工系・AI スターター用語集",
    domain: "stem",
    description: "機械学習・情報科学・数理最適化論文で頻出する訳語を統一します。",
    entries: [
      { sourceTerm: "ablation study", targetTerm: "アブレーション実験", note: "要素除去実験" },
      { sourceTerm: "self-attention", targetTerm: "自己注意機構", note: "Transformer" },
      { sourceTerm: "transformer", targetTerm: "Transformer", note: "カタカナにせず原語維持" },
      { sourceTerm: "generalization", targetTerm: "汎化性能", note: "" },
      { sourceTerm: "overfitting", targetTerm: "過学習", note: "" },
      { sourceTerm: "inductive bias", targetTerm: "帰納バイアス", note: "" },
      { sourceTerm: "gradient descent", targetTerm: "勾配降下法", note: "" },
      { sourceTerm: "latency", targetTerm: "レイテンシ", note: "遅延時間" },
      { sourceTerm: "throughput", targetTerm: "スループット", note: "" },
      { sourceTerm: "baseline", targetTerm: "ベースライン", note: "比較手法" },
      { sourceTerm: "hyperparameter", targetTerm: "ハイパーパラメータ", note: "" },
      { sourceTerm: "ground truth", targetTerm: "正解データ", note: "真値" },
      { sourceTerm: "tokenization", targetTerm: "トークン化", note: "" },
      { sourceTerm: "embedding", targetTerm: "埋め込み表現", note: "" },
    ],
  },
  medical_clinical: {
    name: "医療・臨床研究 スターター用語集",
    domain: "medical",
    description: "臨床試験・統計・医学論文で頻出する表現を統一します。",
    entries: [
      { sourceTerm: "randomized controlled trial", targetTerm: "ランダム化比較試験", note: "RCT" },
      { sourceTerm: "double-blind", targetTerm: "二重盲検", note: "" },
      { sourceTerm: "placebo", targetTerm: "プラセボ", note: "偽薬" },
      { sourceTerm: "hazard ratio", targetTerm: "ハザード比", note: "HR" },
      { sourceTerm: "odds ratio", targetTerm: "オッズ比", note: "OR" },
      { sourceTerm: "confidence interval", targetTerm: "信頼区間", note: "CI" },
      { sourceTerm: "adverse event", targetTerm: "有害事象", note: "" },
      { sourceTerm: "primary endpoint", targetTerm: "主要評価項目", note: "" },
      { sourceTerm: "overall survival", targetTerm: "全生存期間", note: "OS" },
      { sourceTerm: "progression-free survival", targetTerm: "無増悪生存期間", note: "PFS" },
      { sourceTerm: "biomarker", targetTerm: "バイオマーカー", note: "" },
      { sourceTerm: "cohort study", targetTerm: "コホート研究", note: "" },
      { sourceTerm: "inclusion criteria", targetTerm: "適格基準", note: "" },
      { sourceTerm: "p-value", targetTerm: "p値", note: "" },
    ],
  },
};

function canReadGlossary(
  row: { userId: string; visibility: string },
  userId: string,
): boolean {
  return row.userId === userId || row.visibility === "lab";
}

export const glossaryRoutes = new Hono<AppBindings>()
  .use("*", requireAuth)
  .get("/", async (c) => {
    const db = c.get("db");
    const user = c.get("user");
    const scope = c.req.query("scope") ?? "all";

    const whereCond =
      scope === "mine"
        ? eq(glossaries.userId, user.id)
        : scope === "lab"
          ? eq(glossaries.visibility, "lab")
          : or(eq(glossaries.userId, user.id), eq(glossaries.visibility, "lab"));

    const rows = await db
      .select({
        id: glossaries.id,
        userId: glossaries.userId,
        ownerName: users.displayName,
        name: glossaries.name,
        domain: glossaries.domain,
        description: glossaries.description,
        visibility: glossaries.visibility,
        createdAt: glossaries.createdAt,
        updatedAt: glossaries.updatedAt,
        entryCount: sql<number>`count(${glossaryEntries.id})::int`,
      })
      .from(glossaries)
      .innerJoin(users, eq(glossaries.userId, users.id))
      .leftJoin(glossaryEntries, eq(glossaryEntries.glossaryId, glossaries.id))
      .where(whereCond)
      .groupBy(glossaries.id, users.displayName)
      .orderBy(desc(glossaries.updatedAt));

    return c.json({
      glossaries: rows.map((row) => ({
        id: row.id,
        name: row.name,
        domain: row.domain as GlossaryDomain,
        description: row.description,
        visibility: row.visibility as Visibility,
        ownerId: row.userId,
        ownerName: row.ownerName,
        isOwner: row.userId === user.id,
        entryCount: Number(row.entryCount),
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      })),
    });
  })
  .post("/", zValidator("json", CreateGlossaryInputSchema), async (c) => {
    const db = c.get("db");
    const user = c.get("user");
    const input = c.req.valid("json");

    const [created] = await db
      .insert(glossaries)
      .values({
        userId: user.id,
        name: input.name,
        domain: input.domain,
        description: input.description,
        visibility: input.visibility ?? "private",
      })
      .returning();

    if (!created) {
      return c.json({ error: "用語集の作成に失敗しました" }, 500);
    }

    return c.json(
      {
        glossary: {
          id: created.id,
          name: created.name,
          domain: created.domain as GlossaryDomain,
          description: created.description,
          visibility: created.visibility as Visibility,
          ownerId: user.id,
          ownerName: user.displayName,
          isOwner: true,
          entryCount: 0,
          createdAt: created.createdAt.toISOString(),
          updatedAt: created.updatedAt.toISOString(),
        },
      },
      201,
    );
  })
  .post(
    "/presets",
    zValidator("json", CreatePresetGlossaryInputSchema),
    async (c) => {
      const db = c.get("db");
      const user = c.get("user");
      const { preset } = c.req.valid("json");
      const template = PRESET_DATA[preset];

      const detail = await db.transaction(async (tx) => {
        const [created] = await tx
          .insert(glossaries)
          .values({
            userId: user.id,
            name: template.name,
            domain: template.domain,
            description: template.description,
            visibility: "private",
          })
          .returning();

        if (!created) {
          throw new Error("Failed to create preset glossary");
        }

        const insertedEntries = await tx
          .insert(glossaryEntries)
          .values(
            template.entries.map((e) => ({
              glossaryId: created.id,
              sourceTerm: e.sourceTerm,
              targetTerm: e.targetTerm,
              note: e.note,
            })),
          )
          .returning();

        return {
          id: created.id,
          name: created.name,
          domain: created.domain as GlossaryDomain,
          description: created.description,
          visibility: created.visibility as Visibility,
          ownerId: user.id,
          ownerName: user.displayName,
          isOwner: true,
          entryCount: insertedEntries.length,
          createdAt: created.createdAt.toISOString(),
          updatedAt: created.updatedAt.toISOString(),
          entries: insertedEntries.map((e) => ({
            id: e.id,
            glossaryId: e.glossaryId,
            sourceTerm: e.sourceTerm,
            targetTerm: e.targetTerm,
            note: e.note,
            createdAt: e.createdAt.toISOString(),
          })),
        };
      });

      return c.json({ glossary: detail }, 201);
    },
  )
  .get("/:id", async (c) => {
    const db = c.get("db");
    const user = c.get("user");
    const id = c.req.param("id");
    if (!UUID_RE.test(id)) {
      return c.json({ error: "用語集が見つかりません" }, 404);
    }

    const rows = await db
      .select({
        glossary: glossaries,
        ownerName: users.displayName,
      })
      .from(glossaries)
      .innerJoin(users, eq(glossaries.userId, users.id))
      .where(
        and(
          eq(glossaries.id, id),
          or(eq(glossaries.userId, user.id), eq(glossaries.visibility, "lab")),
        ),
      )
      .limit(1);
    const row = rows[0];
    if (!row) {
      return c.json({ error: "用語集が見つかりません" }, 404);
    }
    const { glossary, ownerName } = row;

    const entries = await db
      .select()
      .from(glossaryEntries)
      .where(eq(glossaryEntries.glossaryId, glossary.id))
      .orderBy(asc(glossaryEntries.sourceTerm));

    return c.json({
      glossary: {
        id: glossary.id,
        name: glossary.name,
        domain: glossary.domain as GlossaryDomain,
        description: glossary.description,
        visibility: glossary.visibility as Visibility,
        ownerId: glossary.userId,
        ownerName,
        isOwner: glossary.userId === user.id,
        entryCount: entries.length,
        createdAt: glossary.createdAt.toISOString(),
        updatedAt: glossary.updatedAt.toISOString(),
        entries: entries.map((e) => ({
          id: e.id,
          glossaryId: e.glossaryId,
          sourceTerm: e.sourceTerm,
          targetTerm: e.targetTerm,
          note: e.note,
          createdAt: e.createdAt.toISOString(),
        })),
      },
    });
  })
  .patch("/:id", zValidator("json", UpdateGlossaryInputSchema), async (c) => {
    const db = c.get("db");
    const user = c.get("user");
    const id = c.req.param("id");
    if (!UUID_RE.test(id)) {
      return c.json({ error: "用語集が見つかりません" }, 404);
    }
    const input = c.req.valid("json");

    const existingRows = await db
      .select({ userId: glossaries.userId, visibility: glossaries.visibility })
      .from(glossaries)
      .where(eq(glossaries.id, id))
      .limit(1);
    const existing = existingRows[0];
    if (!existing || !canReadGlossary(existing, user.id)) {
      return c.json({ error: "用語集が見つかりません" }, 404);
    }
    if (existing.userId !== user.id) {
      return c.json({ error: "この操作は所有者のみ実行できます" }, 403);
    }

    const [updated] = await db
      .update(glossaries)
      .set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.domain !== undefined ? { domain: input.domain } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
        updatedAt: new Date(),
      })
      .where(and(eq(glossaries.id, id), eq(glossaries.userId, user.id)))
      .returning();

    if (!updated) {
      return c.json({ error: "用語集が見つかりません" }, 404);
    }

    return c.json({
      glossary: {
        id: updated.id,
        name: updated.name,
        domain: updated.domain as GlossaryDomain,
        description: updated.description,
        visibility: updated.visibility as Visibility,
        ownerId: updated.userId,
        ownerName: user.displayName,
        isOwner: true,
        updatedAt: updated.updatedAt.toISOString(),
      },
    });
  })
  .delete("/:id", async (c) => {
    const db = c.get("db");
    const user = c.get("user");
    const id = c.req.param("id");
    if (!UUID_RE.test(id)) {
      return c.json({ error: "用語集が見つかりません" }, 404);
    }

    const existingRows = await db
      .select({ userId: glossaries.userId, visibility: glossaries.visibility })
      .from(glossaries)
      .where(eq(glossaries.id, id))
      .limit(1);
    const existing = existingRows[0];
    if (!existing || !canReadGlossary(existing, user.id)) {
      return c.json({ error: "用語集が見つかりません" }, 404);
    }
    if (existing.userId !== user.id) {
      return c.json({ error: "この操作は所有者のみ実行できます" }, 403);
    }

    const [deleted] = await db
      .delete(glossaries)
      .where(and(eq(glossaries.id, id), eq(glossaries.userId, user.id)))
      .returning({ id: glossaries.id });

    if (!deleted) {
      return c.json({ error: "用語集が見つかりません" }, 404);
    }
    return c.json({ ok: true });
  })
  .post(
    "/:id/entries",
    zValidator("json", CreateGlossaryEntryInputSchema),
    async (c) => {
      const db = c.get("db");
      const user = c.get("user");
      const glossaryId = c.req.param("id");
      if (!UUID_RE.test(glossaryId)) {
        return c.json({ error: "用語集が見つかりません" }, 404);
      }
      const input = c.req.valid("json");

      const result = await db.transaction(async (tx) => {
        const parentRows = await tx
          .select({ userId: glossaries.userId, visibility: glossaries.visibility })
          .from(glossaries)
          .where(eq(glossaries.id, glossaryId))
          .for("update")
          .limit(1);
        const parent = parentRows[0];
        if (!parent || !canReadGlossary(parent, user.id)) {
          return { kind: "not_found" as const };
        }
        if (parent.userId !== user.id) {
          return { kind: "forbidden" as const };
        }

        const existingTerm = await tx
          .select({ id: glossaryEntries.id })
          .from(glossaryEntries)
          .where(
            and(
              eq(glossaryEntries.glossaryId, glossaryId),
              eq(glossaryEntries.sourceTerm, input.sourceTerm),
            ),
          )
          .limit(1);

        if (existingTerm.length === 0) {
          const countRows = await tx
            .select({ count: sql<number>`count(*)::int` })
            .from(glossaryEntries)
            .where(eq(glossaryEntries.glossaryId, glossaryId));
          if (Number(countRows[0]?.count ?? 0) >= 1000) {
            return { kind: "limit" as const };
          }
        }

        const [entry] = await tx
          .insert(glossaryEntries)
          .values({
            glossaryId,
            sourceTerm: input.sourceTerm,
            targetTerm: input.targetTerm,
            note: input.note,
          })
          .onConflictDoUpdate({
            target: [glossaryEntries.glossaryId, glossaryEntries.sourceTerm],
            set: {
              targetTerm: input.targetTerm,
              note: input.note,
            },
          })
          .returning();

        await tx
          .update(glossaries)
          .set({ updatedAt: new Date() })
          .where(eq(glossaries.id, glossaryId));

        if (!entry) {
          throw new Error("Failed to upsert glossary entry");
        }
        return { kind: "ok" as const, entry };
      });

      if (result.kind === "not_found") {
        return c.json({ error: "用語集が見つかりません" }, 404);
      }
      if (result.kind === "forbidden") {
        return c.json({ error: "この操作は所有者のみ実行できます" }, 403);
      }
      if (result.kind === "limit") {
        return c.json({ error: "1つの用語集に登録できる用語は1000件までです" }, 400);
      }

      const { entry } = result;
      return c.json(
        {
          entry: {
            id: entry.id,
            glossaryId: entry.glossaryId,
            sourceTerm: entry.sourceTerm,
            targetTerm: entry.targetTerm,
            note: entry.note,
            createdAt: entry.createdAt.toISOString(),
          },
        },
        201,
      );
    },
  )
  .delete("/:id/entries/:entryId", async (c) => {
    const db = c.get("db");
    const user = c.get("user");
    const glossaryId = c.req.param("id");
    const entryId = c.req.param("entryId");
    if (!UUID_RE.test(glossaryId) || !UUID_RE.test(entryId)) {
      return c.json({ error: "用語が見つかりません" }, 404);
    }

    const parentRows = await db
      .select({ userId: glossaries.userId, visibility: glossaries.visibility })
      .from(glossaries)
      .where(eq(glossaries.id, glossaryId))
      .limit(1);
    const parent = parentRows[0];
    if (!parent || !canReadGlossary(parent, user.id)) {
      return c.json({ error: "用語集が見つかりません" }, 404);
    }
    if (parent.userId !== user.id) {
      return c.json({ error: "この操作は所有者のみ実行できます" }, 403);
    }

    const [deleted] = await db
      .delete(glossaryEntries)
      .where(
        and(
          eq(glossaryEntries.id, entryId),
          eq(glossaryEntries.glossaryId, glossaryId),
        ),
      )
      .returning({ id: glossaryEntries.id });

    if (!deleted) {
      return c.json({ error: "用語が見つかりません" }, 404);
    }
    return c.json({ ok: true });
  })
  .get("/:id/export", async (c) => {
    const db = c.get("db");
    const user = c.get("user");
    const glossaryId = c.req.param("id");
    if (!UUID_RE.test(glossaryId)) {
      return c.json({ error: "用語集が見つかりません" }, 404);
    }
    const format: "csv" | "tsv" = c.req.query("format") === "tsv" ? "tsv" : "csv";

    const parentRows = await db
      .select({
        id: glossaries.id,
        name: glossaries.name,
        userId: glossaries.userId,
        visibility: glossaries.visibility,
      })
      .from(glossaries)
      .where(eq(glossaries.id, glossaryId))
      .limit(1);
    const parent = parentRows[0];
    if (!parent || !canReadGlossary(parent, user.id)) {
      return c.json({ error: "用語集が見つかりません" }, 404);
    }

    const entries = await db
      .select({
        sourceTerm: glossaryEntries.sourceTerm,
        targetTerm: glossaryEntries.targetTerm,
        note: glossaryEntries.note,
      })
      .from(glossaryEntries)
      .where(eq(glossaryEntries.glossaryId, glossaryId))
      .orderBy(asc(glossaryEntries.sourceTerm));

    const body = serializeGlossaryDelimited(entries, format);
    const safeName =
      parent.name
        .normalize("NFKD")
        .replace(/[^\x20-\x7E]/g, "")
        .replace(/[^a-zA-Z0-9._-]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .slice(0, 60) || "glossary";
    const mime =
      format === "tsv"
        ? "text/tab-separated-values; charset=utf-8"
        : "text/csv; charset=utf-8";

    return new Response(body, {
      headers: {
        "Content-Type": mime,
        "Content-Disposition": `attachment; filename="${safeName}.${format}"`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  })
  .post(
    "/:id/import",
    zValidator("json", ImportGlossaryInputSchema),
    async (c) => {
      const db = c.get("db");
      const user = c.get("user");
      const glossaryId = c.req.param("id");
      if (!UUID_RE.test(glossaryId)) {
        return c.json({ error: "用語集が見つかりません" }, 404);
      }
      const input = c.req.valid("json");
      const parsed = parseGlossaryDelimited(input.content, input.format);

      const result = await db.transaction(async (tx) => {
        const parentRows = await tx
          .select({ userId: glossaries.userId, visibility: glossaries.visibility })
          .from(glossaries)
          .where(eq(glossaries.id, glossaryId))
          .for("update")
          .limit(1);
        const parent = parentRows[0];
        if (!parent || !canReadGlossary(parent, user.id)) {
          return { kind: "not_found" as const };
        }
        if (parent.userId !== user.id) {
          return { kind: "forbidden" as const };
        }
        if (parsed.entries.length === 0) {
          return { kind: "empty" as const };
        }

        const existingRows = await tx
          .select({ sourceTerm: glossaryEntries.sourceTerm })
          .from(glossaryEntries)
          .where(eq(glossaryEntries.glossaryId, glossaryId));
        const existingSet = new Set(existingRows.map((r) => r.sourceTerm));

        let imported = 0;
        let updated = 0;
        for (const item of parsed.entries) {
          if (existingSet.has(item.sourceTerm)) {
            updated += 1;
          } else {
            imported += 1;
          }
        }
        if (existingSet.size + imported > 1000) {
          return { kind: "limit" as const };
        }

        await tx
          .insert(glossaryEntries)
          .values(
            parsed.entries.map((item) => ({
              glossaryId,
              sourceTerm: item.sourceTerm,
              targetTerm: item.targetTerm,
              note: item.note,
            })),
          )
          .onConflictDoUpdate({
            target: [glossaryEntries.glossaryId, glossaryEntries.sourceTerm],
            set: {
              targetTerm: sql`excluded.target_term`,
              note: sql`excluded.note`,
            },
          });

        await tx
          .update(glossaries)
          .set({ updatedAt: new Date() })
          .where(eq(glossaries.id, glossaryId));

        return {
          kind: "ok" as const,
          imported,
          updated,
          skipped: parsed.skipped,
          totalEntries: existingSet.size + imported,
        };
      });

      if (result.kind === "not_found") {
        return c.json({ error: "用語集が見つかりません" }, 404);
      }
      if (result.kind === "forbidden") {
        return c.json({ error: "この操作は所有者のみ実行できます" }, 403);
      }
      if (result.kind === "empty") {
        return c.json({ error: "インポート可能な有効行がありません" }, 400);
      }
      if (result.kind === "limit") {
        return c.json({ error: "1つの用語集に登録できる用語は1000件までです" }, 400);
      }

      return c.json({
        imported: result.imported,
        updated: result.updated,
        skipped: result.skipped,
        totalEntries: result.totalEntries,
      });
    },
  );
