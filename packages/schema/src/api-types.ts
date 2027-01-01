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
});

export const LoginInputSchema = z.object({
  email: z.string().trim().email("有効なメールアドレスを入力してください"),
  password: z.string().min(1, "パスワードを入力してください"),
});

export const UserSummarySchema = z.object({
  id: z.string().uuid(),
  email: z.string().email(),
  displayName: z.string(),
  role: z.string(),
});
export type UserSummary = z.infer<typeof UserSummarySchema>;

export const CreateGlossaryInputSchema = z.object({
  name: z.string().trim().min(1).max(100),
  domain: GlossaryDomainSchema.default("general"),
  description: z.string().max(400).default(""),
});

export const UpdateGlossaryInputSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  domain: GlossaryDomainSchema.optional(),
  description: z.string().max(400).optional(),
});

export const CreateGlossaryEntryInputSchema = z.object({
  sourceTerm: z.string().trim().min(1).max(120),
  targetTerm: z.string().trim().min(1).max(120),
  note: z.string().max(300).default(""),
});

export const CreatePresetGlossaryInputSchema = z.object({
  preset: z.enum(["stem_ai", "medical_clinical"]),
});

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
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
});

export const JobSummarySchema = z.object({
  id: z.string().uuid(),
  paperId: z.string().uuid(),
  status: PaperStatusSchema,
  progressCurrent: z.number().int().nonnegative(),
  progressTotal: z.number().int().nonnegative(),
  stageMessage: z.string(),
  attempts: z.number().int().nonnegative(),
  errorMessage: z.string().nullable(),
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
  translationStyle: TranslationStyleSchema,
  glossaryId: z.string().uuid().nullable(),
  glossaryName: z.string().nullable(),
  isFavorite: z.boolean(),
  visibility: VisibilitySchema,
  errorMessage: z.string().nullable(),
  tags: z.array(z.string()),
  latestJob: JobSummarySchema.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type PaperSummary = z.infer<typeof PaperSummarySchema>;
