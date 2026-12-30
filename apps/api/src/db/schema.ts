import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export interface GlossarySnapshotItem {
  source: string;
  target: string;
}

export const users = pgTable("users", {
  id: uuid("id").defaultRandom().primaryKey(),
  email: text("email").notNull().unique(),
  displayName: text("display_name").notNull(),
  role: text("role").notNull().default("member"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const authIdentities = pgTable(
  "auth_identities",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    providerAccountId: text("provider_account_id").notNull(),
    passwordHash: text("password_hash"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("uq_auth_identities_provider_account").on(
      table.provider,
      table.providerAccountId,
    ),
  ],
);

export const sessions = pgTable(
  "sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("idx_sessions_expires_at").on(table.expiresAt),
    index("idx_sessions_user_id").on(table.userId),
  ],
);

export const glossaries = pgTable(
  "glossaries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    domain: text("domain").notNull().default("general"),
    description: text("description").notNull().default(""),
    visibility: text("visibility").notNull().default("private"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("idx_glossaries_user_id").on(table.userId)],
);

export const glossaryEntries = pgTable(
  "glossary_entries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    glossaryId: uuid("glossary_id")
      .notNull()
      .references(() => glossaries.id, { onDelete: "cascade" }),
    sourceTerm: text("source_term").notNull(),
    targetTerm: text("target_term").notNull(),
    note: text("note").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("uq_glossary_entries_term").on(table.glossaryId, table.sourceTerm),
    index("idx_glossary_entries_glossary_id").on(table.glossaryId),
  ],
);

export const papers = pgTable(
  "papers",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    originalFilename: text("original_filename").notNull(),
    fileSha256: text("file_sha256").notNull(),
    pdfStorageKey: text("pdf_storage_key").notNull(),
    irStorageKey: text("ir_storage_key"),
    pageCount: integer("page_count").notNull().default(0),
    status: text("status").notNull().default("queued"),
    translationStyle: text("translation_style").notNull().default("plain"),
    glossaryId: uuid("glossary_id").references(() => glossaries.id, {
      onDelete: "set null",
    }),
    isFavorite: boolean("is_favorite").notNull().default(false),
    visibility: text("visibility").notNull().default("private"),
    partialReady: boolean("partial_ready").notNull().default(false),
    errorMessage: text("error_message"),
    searchText: text("search_text").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("idx_papers_user_created").on(table.userId, table.createdAt),
    index("idx_papers_status").on(table.status),
  ],
);

export const paperTags = pgTable(
  "paper_tags",
  {
    paperId: uuid("paper_id")
      .notNull()
      .references(() => papers.id, { onDelete: "cascade" }),
    tag: text("tag").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.paperId, table.tag] }),
    index("idx_paper_tags_tag").on(table.tag),
  ],
);

export const translationJobs = pgTable(
  "translation_jobs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    paperId: uuid("paper_id")
      .notNull()
      .references(() => papers.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("queued"),
    progressCurrent: integer("progress_current").notNull().default(0),
    progressTotal: integer("progress_total").notNull().default(0),
    stageMessage: text("stage_message").notNull().default("キュー待機中"),
    glossarySnapshotJson: jsonb("glossary_snapshot_json")
      .$type<GlossarySnapshotItem[]>()
      .notNull()
      .default([]),
    translationStyle: text("translation_style").notNull().default("plain"),
    jobType: text("job_type").notNull().default("full"),
    targetBlockId: text("target_block_id"),
    customContext: text("custom_context"),
    forceReparse: boolean("force_reparse").notNull().default(false),
    attempts: integer("attempts").notNull().default(0),
    errorMessage: text("error_message"),
    lockedAt: timestamp("locked_at", { withTimezone: true }),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("idx_translation_jobs_queue").on(table.status, table.createdAt),
    index("idx_translation_jobs_paper_id").on(table.paperId, table.createdAt),
  ],
);

export const blockAnnotations = pgTable(
  "block_annotations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    paperId: uuid("paper_id")
      .notNull()
      .references(() => papers.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    blockId: text("block_id").notNull(),
    color: text("color").notNull().default("none"),
    noteMd: text("note_md").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("uq_block_annotations_paper_user_block").on(
      table.paperId,
      table.userId,
      table.blockId,
    ),
    index("idx_block_annotations_paper_user").on(table.paperId, table.userId),
  ],
);

export const translationMemory = pgTable(
  "translation_memory",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    paperId: uuid("paper_id")
      .notNull()
      .references(() => papers.id, { onDelete: "cascade" }),
    unitHash: text("unit_hash").notNull(),
    translationStyle: text("translation_style").notNull(),
    glossaryHash: text("glossary_hash").notNull(),
    modelName: text("model_name").notNull(),
    sourceText: text("source_text").notNull(),
    targetText: text("target_text").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("uq_translation_memory_lookup").on(
      table.paperId,
      table.unitHash,
      table.translationStyle,
      table.glossaryHash,
      table.modelName,
    ),
    index("idx_translation_memory_paper").on(table.paperId),
  ],
);
