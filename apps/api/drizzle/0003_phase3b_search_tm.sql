CREATE EXTENSION IF NOT EXISTS pg_trgm;

ALTER TABLE papers
  ADD COLUMN IF NOT EXISTS search_text text NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_papers_search_text_trgm
  ON papers USING gin (search_text gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_block_annotations_note_trgm
  ON block_annotations USING gin (note_md gin_trgm_ops);

CREATE TABLE IF NOT EXISTS translation_memory (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  paper_id uuid NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
  unit_hash text NOT NULL,
  translation_style text NOT NULL,
  glossary_hash text NOT NULL,
  model_name text NOT NULL,
  source_text text NOT NULL,
  target_text text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_translation_memory_lookup
  ON translation_memory (paper_id, unit_hash, translation_style, glossary_hash, model_name);

CREATE INDEX IF NOT EXISTS idx_translation_memory_paper
  ON translation_memory (paper_id);
