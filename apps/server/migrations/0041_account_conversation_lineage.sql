-- Since 0039 the same provider/session pair may be present in multiple accounts.
-- Keep legacy, unowned rows together without linking them to a named account.
CREATE OR REPLACE FUNCTION archive_is_main(c conversations) RETURNS boolean LANGUAGE sql STABLE AS $$
  WITH RECURSIVE ancestors AS (
    SELECT p.id, p.parent_external_session_id FROM conversations p WHERE p.provider=c.provider
      AND p.user_id IS NOT DISTINCT FROM c.user_id
      AND p.external_session_id=c.parent_external_session_id AND p.deleted_at IS NULL
    UNION
    SELECT p.id, p.parent_external_session_id FROM ancestors a JOIN conversations p
      ON p.provider=c.provider AND p.user_id IS NOT DISTINCT FROM c.user_id
      AND p.external_session_id=a.parent_external_session_id AND p.deleted_at IS NULL
  )
  SELECT NOT EXISTS (SELECT 1 FROM ancestors a WHERE NOT EXISTS (
    SELECT 1 FROM conversations p WHERE p.provider=c.provider AND p.external_session_id=a.parent_external_session_id
      AND p.user_id IS NOT DISTINCT FROM c.user_id AND p.deleted_at IS NULL
  ))
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION refresh_project_source(target uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM project_conversation_rollups WHERE source_conversation_id = target;
  WITH RECURSIVE chain AS (
    SELECT c.id, c.user_id, c.provider, c.external_session_id, c.parent_external_session_id,
      greatest(c.updated_at, (SELECT latest_activity_at FROM conversation_summaries WHERE conversation_id = c.id)) AS updated_at,
      ARRAY[c.id] AS path, false AS cycle
    FROM conversations c WHERE c.id = target AND c.deleted_at IS NULL
    UNION ALL
    SELECT p.id, p.user_id, p.provider, p.external_session_id, p.parent_external_session_id,
      greatest(p.updated_at, (SELECT latest_activity_at FROM conversation_summaries WHERE conversation_id = p.id)),
      chain.path || p.id, p.id = ANY(chain.path)
    FROM chain JOIN conversations p ON p.provider = chain.provider
      AND p.user_id IS NOT DISTINCT FROM chain.user_id
      AND p.external_session_id = chain.parent_external_session_id AND p.deleted_at IS NULL
    WHERE NOT chain.cycle
  )
  INSERT INTO project_conversation_rollups(source_conversation_id, conversation_id, project_id, activity_at)
  SELECT DISTINCT target, root.id, assignment.project_id,
    greatest(assignment.updated_at, source.updated_at, root.updated_at)
  FROM chain root JOIN conversations source ON source.id = target
  JOIN conversation_projects assignment ON assignment.conversation_id = target
  WHERE assignment.project_id IS NOT NULL AND (
    EXISTS (SELECT 1 FROM chain WHERE cycle) OR NOT EXISTS (
      SELECT 1 FROM conversations parent WHERE parent.provider = root.provider
        AND parent.user_id IS NOT DISTINCT FROM root.user_id
        AND parent.external_session_id = root.parent_external_session_id AND parent.deleted_at IS NULL
    )
  );
END;
$$;
--> statement-breakpoint
-- Only conversations with a parent can have been attached to a different account.
WITH flags AS MATERIALIZED (
  SELECT id, archive_is_main(c) AS flag FROM conversations c WHERE parent_external_session_id IS NOT NULL
)
UPDATE conversations c SET is_main=f.flag FROM flags f WHERE c.id=f.id AND c.is_main<>f.flag;
--> statement-breakpoint
SELECT refresh_project_source(c.id) FROM conversations c
JOIN conversation_projects cp ON cp.conversation_id=c.id
WHERE c.parent_external_session_id IS NOT NULL AND cp.project_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX conversations_session_trgm_idx ON conversations USING gin(external_session_id gin_trgm_ops)
  WHERE deleted_at IS NULL;
