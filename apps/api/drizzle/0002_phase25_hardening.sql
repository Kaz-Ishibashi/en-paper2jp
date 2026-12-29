CREATE UNIQUE INDEX IF NOT EXISTS uq_translation_jobs_one_active_per_paper
  ON translation_jobs (paper_id)
  WHERE status IN ('queued', 'parsing', 'translating');

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_translation_jobs_block_target'
  ) THEN
    ALTER TABLE translation_jobs
      ADD CONSTRAINT chk_translation_jobs_block_target
      CHECK ((job_type = 'block') = (target_block_id IS NOT NULL));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_papers_sha256_ready
  ON papers (file_sha256, status);

ALTER TABLE papers
  ADD COLUMN IF NOT EXISTS partial_ready boolean NOT NULL DEFAULT false;

ALTER TABLE translation_jobs
  ADD COLUMN IF NOT EXISTS force_reparse boolean NOT NULL DEFAULT false;
