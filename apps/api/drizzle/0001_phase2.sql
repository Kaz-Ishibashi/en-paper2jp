CREATE TABLE IF NOT EXISTS block_annotations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  paper_id uuid NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  block_id text NOT NULL,
  color text NOT NULL DEFAULT 'none' CHECK (color IN ('none', 'yellow', 'teal', 'rose', 'blue')),
  note_md text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT NOW(),
  updated_at timestamptz NOT NULL DEFAULT NOW(),
  UNIQUE(paper_id, user_id, block_id)
);

CREATE INDEX IF NOT EXISTS idx_block_annotations_paper_user
  ON block_annotations(paper_id, user_id);

ALTER TABLE translation_jobs
  ADD COLUMN IF NOT EXISTS job_type text NOT NULL DEFAULT 'full'
    CHECK (job_type IN ('full', 'block')),
  ADD COLUMN IF NOT EXISTS target_block_id text,
  ADD COLUMN IF NOT EXISTS custom_context text;

CREATE INDEX IF NOT EXISTS idx_papers_visibility_created
  ON papers(visibility, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_glossaries_visibility_updated
  ON glossaries(visibility, updated_at DESC);
