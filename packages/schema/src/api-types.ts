import { z } from "zod";
import { TranslationStyleSchema } from "./document-ir.js";

export const VisibilitySchema = z.enum(["private", "lab"]);
export type Visibility = z.infer<typeof VisibilitySchema>;

export const PaperStatusSchema = z.enum([
  "queued",
  "parsing",
  "translating",
  "ready",
  "failed",
]);
export type PaperStatus = z.infer<typeof PaperStatusSchema>;

export const GlossaryDomainSchema = z.enum(["general", "stem", "medical"]);
export type GlossaryDomain = z.infer<typeof GlossaryDomainSchema>;

export const RegisterInputSchema = z.object({
  email: z.string().trim().email("有効なメールアドレスを入力してください"),
  displayName: z.string().trim().min(1, "表示名を入力してください").max(80),
  password: z.string().min(8, "パスワードは8文字以上にしてください").max(128),
  inviteCode: z.string().trim().max(128).optional(),
});

export const ChangePasswordInputSchema = z.object({
  currentPassword: z.string().min(1, "現在のパスワードを入力してください").max(128),
  newPassword: z.string().min(8, "新しいパスワードは8文字以上にしてください").max(128),
});

export const LoginInputSchema = z.object({
  email: z.string().trim().email("有効なメールアドレスを入力してください"),
  password: z
    .string()
    .min(1, "パスワードを入力してください")
    .max(128, "パスワードは128文字以内にしてください"),
});

export const UserSummarySchema = z.object({
  id: z.string().uuid(),
  email: z.string().email(),
  displayName: z.string(),
  role: z.string(),
});
export type UserSummary = z.infer<typeof UserSummarySchema>;

export const HighlightColorSchema = z.enum(["none", "yellow", "teal", "rose", "blue"]);
export type HighlightColor = z.infer<typeof HighlightColorSchema>;

export const JobTypeSchema = z.enum(["full", "block"]);
export type JobType = z.infer<typeof JobTypeSchema>;

export const CreateGlossaryInputSchema = z.object({
  name: z.string().trim().min(1).max(100),
  domain: GlossaryDomainSchema.default("general"),
  description: z.string().max(400).default(""),
  visibility: VisibilitySchema.optional(),
});

export const UpdateGlossaryInputSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  domain: GlossaryDomainSchema.optional(),
  description: z.string().max(400).optional(),
  visibility: VisibilitySchema.optional(),
});

export const CreateGlossaryEntryInputSchema = z.object({
  sourceTerm: z.string().trim().min(1).max(120),
  targetTerm: z.string().trim().min(1).max(120),
  note: z.string().max(300).default(""),
});

export const CreatePresetGlossaryInputSchema = z.object({
  preset: z.enum(["stem_ai", "medical_clinical"]),
});

export const ImportGlossaryInputSchema = z.object({
  content: z.string().min(1, "インポート内容を入力してください").max(512 * 1024),
  format: z.enum(["auto", "csv", "tsv"]).optional().default("auto"),
});

export const BibtexResponseSchema = z.object({
  bibtex: z.string(),
  citeKey: z.string(),
  doi: z.string().nullable(),
  arxivId: z.string().nullable(),
});
export type BibtexResponse = z.infer<typeof BibtexResponseSchema>;

export const GlossaryEntrySchema = z.object({
  id: z.string().uuid(),
  glossaryId: z.string().uuid(),
  sourceTerm: z.string(),
  targetTerm: z.string(),
  note: z.string(),
  createdAt: z.string(),
});
export type GlossaryEntry = z.infer<typeof GlossaryEntrySchema>;

export const GlossarySummarySchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  domain: GlossaryDomainSchema,
  description: z.string(),
  visibility: VisibilitySchema,
  ownerId: z.string().uuid(),
  ownerName: z.string(),
  isOwner: z.boolean(),
  entryCount: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type GlossarySummary = z.infer<typeof GlossarySummarySchema>;

export const GlossaryDetailSchema = GlossarySummarySchema.extend({
  entries: z.array(GlossaryEntrySchema),
});
export type GlossaryDetail = z.infer<typeof GlossaryDetailSchema>;

export const UpdatePaperInputSchema = z.object({
  title: z.string().trim().min(1).max(300).optional(),
  isFavorite: z.boolean().optional(),
  visibility: VisibilitySchema.optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
});

export const BlockAnnotationSchema = z.object({
  id: z.string().uuid(),
  paperId: z.string().uuid(),
  userId: z.string().uuid(),
  blockId: z.string(),
  color: HighlightColorSchema,
  noteMd: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type BlockAnnotation = z.infer<typeof BlockAnnotationSchema>;

export const UpsertAnnotationInputSchema = z.object({
  color: HighlightColorSchema.default("none"),
  noteMd: z.string().max(10000).default(""),
});

export const PatchAnnotationInputSchema = z.object({
  color: HighlightColorSchema.optional(),
  noteMd: z.string().max(10000).optional(),
});

export const RetranslatePaperInputSchema = z.object({
  translationStyle: TranslationStyleSchema.optional(),
  glossaryId: z.string().uuid().nullable().optional(),
  forceReparse: z.boolean().optional(),
});

export const RetranslateBlockInputSchema = z.object({
  translationStyle: TranslationStyleSchema.optional(),
  glossaryId: z.string().uuid().nullable().optional(),
  customContext: z.string().trim().max(1000).optional(),
});

export const JobSummarySchema = z.object({
  id: z.string().uuid(),
  paperId: z.string().uuid(),
  jobType: JobTypeSchema,
  targetBlockId: z.string().nullable(),
  status: PaperStatusSchema,
  progressCurrent: z.number().int().nonnegative(),
  progressTotal: z.number().int().nonnegative(),
  stageMessage: z.string(),
  attempts: z.number().int().nonnegative(),
  errorMessage: z.string().nullable(),
  queuePosition: z.number().int().positive().nullable().optional(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type JobSummary = z.infer<typeof JobSummarySchema>;

export const PaperSummarySchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  originalFilename: z.string(),
  pageCount: z.number().int().nonnegative(),
  status: PaperStatusSchema,
  partialReady: z.boolean(),
  translationStyle: TranslationStyleSchema,
  glossaryId: z.string().uuid().nullable(),
  glossaryName: z.string().nullable(),
  isFavorite: z.boolean(),
  visibility: VisibilitySchema,
  ownerId: z.string().uuid(),
  ownerName: z.string(),
  isOwner: z.boolean(),
  errorMessage: z.string().nullable(),
  tags: z.array(z.string()),
  latestJob: JobSummarySchema.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type PaperSummary = z.infer<typeof PaperSummarySchema>;
