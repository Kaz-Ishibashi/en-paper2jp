CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE,
  display_name text NOT NULL,
  role text NOT NULL DEFAULT 'member',
  created_at timestamptz NOT NULL DEFAULT NOW(),
  updated_at timestamptz NOT NULL DEFAULT NOW()
);

-- Separate auth identities from users so Google/GitHub OAuth can be added later without altering users.
CREATE TABLE IF NOT EXISTS auth_identities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider text NOT NULL,
  provider_account_id text NOT NULL,
  password_hash text,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  UNIQUE(provider, provider_account_id)
);

CREATE TABLE IF NOT EXISTS sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);

CREATE TABLE IF NOT EXISTS glossaries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  domain text NOT NULL DEFAULT 'general' CHECK (domain IN ('general', 'stem', 'medical')),
  description text NOT NULL DEFAULT '',
  visibility text NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'lab')),
  created_at timestamptz NOT NULL DEFAULT NOW(),
  updated_at timestamptz NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_glossaries_user_id ON glossaries(user_id);

CREATE TABLE IF NOT EXISTS glossary_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  glossary_id uuid NOT NULL REFERENCES glossaries(id) ON DELETE CASCADE,
  source_term text NOT NULL,
  target_term text NOT NULL,
  note text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT NOW(),
  UNIQUE(glossary_id, source_term)
);

CREATE INDEX IF NOT EXISTS idx_glossary_entries_glossary_id ON glossary_entries(glossary_id);

CREATE TABLE IF NOT EXISTS papers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title text NOT NULL,
  original_filename text NOT NULL,
  file_sha256 text NOT NULL,
  pdf_storage_key text NOT NULL,
  ir_storage_key text,
  page_count integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'parsing', 'translating', 'ready', 'failed')),
  translation_style text NOT NULL DEFAULT 'plain' CHECK (translation_style IN ('plain', 'polite')),
  glossary_id uuid REFERENCES glossaries(id) ON DELETE SET NULL,
  is_favorite boolean NOT NULL DEFAULT false,
  visibility text NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'lab')),
  error_message text,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  updated_at timestamptz NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_papers_user_created ON papers(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_papers_status ON papers(status);

CREATE TABLE IF NOT EXISTS paper_tags (
  paper_id uuid NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
  tag text NOT NULL,
  PRIMARY KEY(paper_id, tag)
);

CREATE INDEX IF NOT EXISTS idx_paper_tags_tag ON paper_tags(tag);

CREATE TABLE IF NOT EXISTS translation_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  paper_id uuid NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'parsing', 'translating', 'ready', 'failed')),
  progress_current integer NOT NULL DEFAULT 0,
  progress_total integer NOT NULL DEFAULT 0,
  stage_message text NOT NULL DEFAULT 'キュー待機中',
  glossary_snapshot_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  translation_style text NOT NULL DEFAULT 'plain' CHECK (translation_style IN ('plain', 'polite')),
  attempts integer NOT NULL DEFAULT 0,
  error_message text,
  locked_at timestamptz,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_translation_jobs_queue ON translation_jobs(status, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_translation_jobs_paper_id ON translation_jobs(paper_id, created_at DESC);
