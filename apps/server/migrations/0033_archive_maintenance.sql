CREATE INDEX capture_runs_session_status_idx ON capture_runs(provider, external_session_id, status, created_at DESC);
--> statement-breakpoint
CREATE INDEX conversation_projects_project_idx ON conversation_projects(project_id);
--> statement-breakpoint
CREATE UNIQUE INDEX background_tasks_active_search_idx ON background_tasks(kind)
  WHERE kind = 'search_rebuild' AND status IN ('queued', 'running');
--> statement-breakpoint
ALTER TABLE conversations ADD COLUMN is_main boolean NOT NULL DEFAULT true;
--> statement-breakpoint
-- A disconnected cycle and descendants pointing into it stay visible, matching the legacy list.
CREATE FUNCTION archive_is_main(c conversations) RETURNS boolean LANGUAGE sql STABLE AS $$
  WITH RECURSIVE ancestors AS (
    SELECT p.id, p.parent_external_session_id FROM conversations p WHERE p.provider=c.provider
      AND p.external_session_id=c.parent_external_session_id AND p.deleted_at IS NULL
    UNION
    SELECT p.id, p.parent_external_session_id FROM ancestors a JOIN conversations p
      ON p.provider=c.provider AND p.external_session_id=a.parent_external_session_id AND p.deleted_at IS NULL
  )
  SELECT NOT EXISTS (SELECT 1 FROM ancestors a WHERE NOT EXISTS (
    SELECT 1 FROM conversations p WHERE p.provider=c.provider AND p.external_session_id=a.parent_external_session_id
      AND p.deleted_at IS NULL
  ))
$$;
--> statement-breakpoint
UPDATE conversations c SET is_main = archive_is_main(c) WHERE c.parent_external_session_id IS NOT NULL;
--> statement-breakpoint
CREATE FUNCTION archive_main_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE edge_key text;
BEGIN
  IF TG_OP='UPDATE' AND (NEW.provider, NEW.external_session_id, NEW.parent_external_session_id, NEW.deleted_at)
    IS NOT DISTINCT FROM (OLD.provider, OLD.external_session_id, OLD.parent_external_session_id, OLD.deleted_at) THEN RETURN NULL; END IF;
  -- An orphan and its parent may first arrive in separate transactions. Serialize
  -- just the affected identities so each traversal sees committed edge changes.
  FOR edge_key IN
    SELECT DISTINCT k FROM unnest(ARRAY[
      NEW.provider || ':' || NEW.external_session_id, NEW.provider || ':' || NEW.parent_external_session_id,
      OLD.provider || ':' || OLD.external_session_id, OLD.provider || ':' || OLD.parent_external_session_id
    ]) k WHERE k IS NOT NULL ORDER BY k
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended(edge_key, 20261121));
  END LOOP;
  IF TG_OP='INSERT' AND NEW.parent_external_session_id IS NULL AND NEW.is_main AND NOT EXISTS (
    SELECT 1 FROM conversations child WHERE child.provider=NEW.provider AND child.parent_external_session_id=NEW.external_session_id
  ) THEN RETURN NULL; END IF;
  WITH RECURSIVE affected AS (
    SELECT c.id, c.provider, c.external_session_id FROM conversations c
    WHERE (TG_OP <> 'DELETE' AND (c.id=NEW.id OR (c.provider=NEW.provider AND c.parent_external_session_id=NEW.external_session_id)))
       OR (TG_OP <> 'INSERT' AND c.provider=OLD.provider AND c.parent_external_session_id=OLD.external_session_id)
    UNION
    SELECT c.id,c.provider,c.external_session_id FROM affected a JOIN conversations c
      ON c.provider=a.provider AND c.parent_external_session_id=a.external_session_id
  ), flags AS MATERIALIZED (SELECT c.id,archive_is_main(c) AS flag FROM conversations c JOIN affected USING(id))
  UPDATE conversations c SET is_main=f.flag FROM flags f WHERE c.id=f.id AND c.is_main<>f.flag;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER archive_main_changed AFTER INSERT OR DELETE OR UPDATE OF provider,external_session_id,parent_external_session_id,deleted_at
  ON conversations FOR EACH ROW EXECUTE FUNCTION archive_main_changed();
--> statement-breakpoint
CREATE TABLE classification_candidates (
  task_id uuid NOT NULL REFERENCES background_tasks(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL,
  reason text NOT NULL,
  PRIMARY KEY(task_id,conversation_id)
);
--> statement-breakpoint
CREATE FUNCTION archive_discard_classification_candidates() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM classification_candidates WHERE task_id=NEW.id;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER archive_discard_classification_candidates AFTER UPDATE OF status ON background_tasks
FOR EACH ROW WHEN (NEW.kind='classification_rebuild' AND OLD.status<>NEW.status AND NEW.status IN ('completed','failed','cancelled'))
EXECUTE FUNCTION archive_discard_classification_candidates();
--> statement-breakpoint
CREATE TABLE archive_access_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL, token_hash text NOT NULL UNIQUE, created_at timestamptz NOT NULL DEFAULT now()
);
