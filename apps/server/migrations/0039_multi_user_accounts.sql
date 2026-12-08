DROP INDEX IF EXISTS users_singleton_key_unique;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_singleton_key_check;
ALTER TABLE users ALTER COLUMN singleton_key DROP NOT NULL;
ALTER TABLE users ALTER COLUMN singleton_key DROP DEFAULT;

ALTER TABLE users ADD COLUMN IF NOT EXISTS role text NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member'));
ALTER TABLE users ADD COLUMN IF NOT EXISTS display_name text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS disabled_at timestamptz;

UPDATE users SET role = 'admin', display_name = COALESCE(display_name, username) WHERE singleton_key = 1;

ALTER TABLE devices ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE pairing_codes ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE tags ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE reports ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE analysis_runs ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE saved_searches ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE import_jobs ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE recapture_jobs ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES users(id) ON DELETE CASCADE;

DO $$
DECLARE
  primary_admin_id uuid;
BEGIN
  SELECT id INTO primary_admin_id FROM users WHERE role = 'admin' ORDER BY created_at ASC LIMIT 1;
  IF primary_admin_id IS NOT NULL THEN
    UPDATE devices SET user_id = primary_admin_id WHERE user_id IS NULL;
    UPDATE pairing_codes SET user_id = primary_admin_id WHERE user_id IS NULL;
    UPDATE conversations SET user_id = primary_admin_id WHERE user_id IS NULL;
    UPDATE projects SET user_id = primary_admin_id WHERE user_id IS NULL;
    UPDATE tags SET user_id = primary_admin_id WHERE user_id IS NULL;
    UPDATE reports SET user_id = primary_admin_id WHERE user_id IS NULL;
    UPDATE analysis_runs SET user_id = primary_admin_id WHERE user_id IS NULL;
    UPDATE saved_searches SET user_id = primary_admin_id WHERE user_id IS NULL;
    UPDATE import_jobs SET user_id = primary_admin_id WHERE user_id IS NULL;
    UPDATE recapture_jobs SET user_id = primary_admin_id WHERE user_id IS NULL;
  END IF;
END $$;

DROP INDEX IF EXISTS conversations_provider_session_uidx;
CREATE UNIQUE INDEX IF NOT EXISTS conversations_user_provider_session_uidx
  ON conversations (user_id, provider, external_session_id) NULLS NOT DISTINCT;
CREATE INDEX IF NOT EXISTS conversations_user_updated_idx
  ON conversations (user_id, updated_at DESC);

DROP INDEX IF EXISTS projects_normalized_name_uidx;
CREATE UNIQUE INDEX IF NOT EXISTS projects_user_normalized_name_uidx
  ON projects (user_id, normalized_name) NULLS NOT DISTINCT;

DROP INDEX IF EXISTS tags_normalized_name_uidx;
CREATE UNIQUE INDEX IF NOT EXISTS tags_user_normalized_name_uidx
  ON tags (user_id, normalized_name) NULLS NOT DISTINCT;

DROP INDEX IF EXISTS reports_kind_period_uidx;
CREATE UNIQUE INDEX IF NOT EXISTS reports_user_kind_period_uidx
  ON reports (user_id, kind, period_start, period_end) NULLS NOT DISTINCT;

DROP INDEX IF EXISTS analysis_runs_kind_window_uidx;
CREATE UNIQUE INDEX IF NOT EXISTS analysis_runs_user_kind_window_uidx
  ON analysis_runs (user_id, kind, window_start, window_end) NULLS NOT DISTINCT;

DROP INDEX IF EXISTS saved_searches_normalized_name_uidx;
CREATE UNIQUE INDEX IF NOT EXISTS saved_searches_user_normalized_name_uidx
  ON saved_searches (user_id, normalized_name) NULLS NOT DISTINCT;

CREATE INDEX IF NOT EXISTS devices_user_idx ON devices (user_id);
CREATE INDEX IF NOT EXISTS pairing_codes_user_idx ON pairing_codes (user_id);
CREATE INDEX IF NOT EXISTS import_jobs_user_idx ON import_jobs (user_id);
CREATE INDEX IF NOT EXISTS recapture_jobs_user_idx ON recapture_jobs (user_id);
