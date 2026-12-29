CREATE OR REPLACE FUNCTION refresh_project_source(target uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  -- The rollup row can disappear during a concurrent refresh. Serialize on
  -- the stable source first, then take a fresh READ COMMITTED snapshot for
  -- the delete and rebuild. NO KEY UPDATE remains compatible with FK checks.
  PERFORM 1 FROM conversations WHERE id = target FOR NO KEY UPDATE;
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
