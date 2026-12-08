ALTER TABLE archive_access_tokens ADD COLUMN IF NOT EXISTS key_id text UNIQUE;
ALTER TABLE archive_access_tokens ADD COLUMN IF NOT EXISTS signing_secret_encrypted text;
ALTER TABLE archive_access_tokens ADD COLUMN IF NOT EXISTS encryption_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE archive_access_tokens ADD COLUMN IF NOT EXISTS allowed_project_ids jsonb;
ALTER TABLE archive_access_tokens ADD COLUMN IF NOT EXISTS expires_at timestamptz;
ALTER TABLE archive_access_tokens ADD COLUMN IF NOT EXISTS last_used_at timestamptz;
ALTER TABLE archive_access_tokens ADD COLUMN IF NOT EXISTS revoked_at timestamptz;

CREATE TABLE IF NOT EXISTS project_knowledge_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('decision', 'pitfall', 'open_question', 'prompt_template')),
  title text NOT NULL,
  summary text NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'resolved')),
  superseded_by_id uuid REFERENCES project_knowledge_items(id) ON DELETE SET NULL,
  evidence_conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL,
  evidence_message_id text,
  valid_from timestamptz NOT NULL DEFAULT now(),
  valid_until timestamptz,
  source text NOT NULL DEFAULT 'auto' CHECK (source IN ('auto', 'manual')),
  locked boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS project_knowledge_items_project_status_idx
  ON project_knowledge_items (project_id, status, kind, updated_at DESC);
CREATE INDEX IF NOT EXISTS project_knowledge_items_evidence_conv_idx
  ON project_knowledge_items (evidence_conversation_id);

CREATE TABLE IF NOT EXISTS conversation_code_refs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  message_id text,
  repo_root text,
  file_path text NOT NULL,
  action text NOT NULL DEFAULT 'mention' CHECK (action IN ('read', 'edit', 'write', 'command', 'mention')),
  tool_name text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS conversation_code_refs_file_idx
  ON conversation_code_refs (file_path);
CREATE INDEX IF NOT EXISTS conversation_code_refs_repo_file_idx
  ON conversation_code_refs (repo_root, file_path);
CREATE INDEX IF NOT EXISTS conversation_code_refs_conv_idx
  ON conversation_code_refs (conversation_id);
