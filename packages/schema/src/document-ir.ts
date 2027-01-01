import { z } from "zod";

export const TranslationStyleSchema = z.enum(["plain", "polite"]);
export type TranslationStyle = z.infer<typeof TranslationStyleSchema>;

export const BlockKindSchema = z.enum([
  "heading",
  "paragraph",
  "list_item",
  "formula",
  "code",
  "reference",
]);
export type BlockKind = z.infer<typeof BlockKindSchema>;

export const AssetKindSchema = z.enum(["figure", "table"]);
export type AssetKind = z.infer<typeof AssetKindSchema>;

export const AssetMentionSchema = z.object({
  asset_id: z.string().min(1),
  label: z.string().min(1),
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
});
export type AssetMention = z.infer<typeof AssetMentionSchema>;

export const DocumentMetadataSchema = z.object({
  title_en: z.string(),
  title_ja: z.string(),
  abstract_en: z.string(),
  abstract_ja: z.string(),
  page_count: z.number().int().nonnegative(),
  parser_backend: z.string(),
  translator_backend: z.string(),
  translation_model: z.string(),
  translation_style: TranslationStyleSchema,
});
export type DocumentMetadata = z.infer<typeof DocumentMetadataSchema>;

export const DocumentSectionSchema = z.object({
  id: z.string().min(1),
  level: z.number().int().min(1).max(6),
  title_en: z.string(),
  title_ja: z.string(),
  block_id: z.string().min(1),
  is_references: z.boolean(),
});
export type DocumentSection = z.infer<typeof DocumentSectionSchema>;

export const DocumentBlockSchema = z.object({
  id: z.string().min(1),
  order: z.number().int().nonnegative(),
  kind: BlockKindSchema,
  level: z.number().int().min(1).max(6).nullable(),
  section_id: z.string().nullable(),
  page: z.number().int().min(1),
  source_en: z.string(),
  target_ja: z.string(),
  latex: z.string().nullable(),
  image_path: z.string().nullable().optional(),
  skip_translation: z.boolean(),
  mentions: z.array(AssetMentionSchema),
});
export type DocumentBlock = z.infer<typeof DocumentBlockSchema>;

export const DocumentAssetSchema = z.object({
  id: z.string().min(1),
  kind: AssetKindSchema,
  label: z.string().min(1),
  canonical_key: z.string().min(1),
  original_after_block_id: z.string().nullable(),
  first_mention_block_id: z.string().nullable(),
  page: z.number().int().min(1),
  caption_en: z.string(),
  caption_ja: z.string(),
  image_path: z.string().nullable(),
  table_headers_en: z.array(z.string()),
  table_headers_ja: z.array(z.string()),
  table_rows_en: z.array(z.array(z.string())),
  table_rows_ja: z.array(z.array(z.string())),
});
export type DocumentAsset = z.infer<typeof DocumentAssetSchema>;

export const DocumentIRSchema = z.object({
  schema_version: z.literal("1.0"),
  paper_id: z.string().min(1),
  metadata: DocumentMetadataSchema,
  sections: z.array(DocumentSectionSchema),
  blocks: z.array(DocumentBlockSchema),
  assets: z.array(DocumentAssetSchema),
});
export type DocumentIR = z.infer<typeof DocumentIRSchema>;
