import { zValidator } from "@hono/zod-validator";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  CreateGlossaryEntryInputSchema,
  CreateGlossaryInputSchema,
  CreatePresetGlossaryInputSchema,
  UpdateGlossaryInputSchema,
  type GlossaryDomain,
  type Visibility,
} from "@en-paper2jp/schema";
import { requireAuth, type AppBindings } from "../auth/middleware.js";
import { glossaries, glossaryEntries } from "../db/schema.js";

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

export const glossaryRoutes = new Hono<AppBindings>()
  .use("*", requireAuth)
  .get("/", async (c) => {
    const db = c.get("db");
    const user = c.get("user");

    const rows = await db
      .select({
        id: glossaries.id,
        name: glossaries.name,
        domain: glossaries.domain,
        description: glossaries.description,
        visibility: glossaries.visibility,
        createdAt: glossaries.createdAt,
        updatedAt: glossaries.updatedAt,
        entryCount: sql<number>`count(${glossaryEntries.id})::int`,
      })
      .from(glossaries)
      .leftJoin(glossaryEntries, eq(glossaryEntries.glossaryId, glossaries.id))
      .where(eq(glossaries.userId, user.id))
      .groupBy(glossaries.id)
      .orderBy(desc(glossaries.updatedAt));

    return c.json({
      glossaries: rows.map((row) => ({
        id: row.id,
        name: row.name,
        domain: row.domain as GlossaryDomain,
        description: row.description,
        visibility: row.visibility as Visibility,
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
        visibility: "private",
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

    const rows = await db
      .select()
      .from(glossaries)
      .where(and(eq(glossaries.id, id), eq(glossaries.userId, user.id)))
      .limit(1);
    const glossary = rows[0];
    if (!glossary) {
      return c.json({ error: "用語集が見つかりません" }, 404);
    }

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
    const input = c.req.valid("json");

    const [updated] = await db
      .update(glossaries)
      .set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.domain !== undefined ? { domain: input.domain } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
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
        updatedAt: updated.updatedAt.toISOString(),
      },
    });
  })
  .delete("/:id", async (c) => {
    const db = c.get("db");
    const user = c.get("user");
    const id = c.req.param("id");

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
      const input = c.req.valid("json");

      const parentRows = await db
        .select({ id: glossaries.id })
        .from(glossaries)
        .where(and(eq(glossaries.id, glossaryId), eq(glossaries.userId, user.id)))
        .limit(1);
      if (parentRows.length === 0) {
        return c.json({ error: "用語集が見つかりません" }, 404);
      }

      const [entry] = await db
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

      await db
        .update(glossaries)
        .set({ updatedAt: new Date() })
        .where(eq(glossaries.id, glossaryId));

      if (!entry) {
        return c.json({ error: "用語の登録に失敗しました" }, 500);
      }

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

    const parentRows = await db
      .select({ id: glossaries.id })
      .from(glossaries)
      .where(and(eq(glossaries.id, glossaryId), eq(glossaries.userId, user.id)))
      .limit(1);
    if (parentRows.length === 0) {
      return c.json({ error: "用語集が見つかりません" }, 404);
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
  });
