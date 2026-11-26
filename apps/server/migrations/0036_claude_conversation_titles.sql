-- Repair the display label only. Source revisions and device receipts retain their original metadata.
WITH unnamed AS MATERIALIZED (
  SELECT c.id, 'Claude Code ' || left(c.external_session_id, 12) AS placeholder,
    s.revision_id AS current_revision
  FROM conversations c
  LEFT JOIN conversation_summaries s ON s.conversation_id = c.id
  WHERE c.provider = 'claude_code' AND c.deleted_at IS NULL
    AND (nullif(btrim(c.title), '') IS NULL OR c.title = 'Claude Code ' || left(c.external_session_id, 12))
), labels AS (
  SELECT u.id, u.placeholder, coalesce(native.title,
    CASE WHEN length(prompt.line) > 80 THEN rtrim(left(prompt.line, 79)) || '…' ELSE prompt.line END) AS title
  FROM unnamed u
  LEFT JOIN LATERAL (
    SELECT r.captured_title AS title FROM conversation_revisions r
    WHERE r.conversation_id = u.id AND nullif(btrim(r.captured_title), '') IS NOT NULL
      AND r.captured_title <> u.placeholder
    ORDER BY r.captured_at DESC, r.created_at DESC, r.id DESC LIMIT 1
  ) native ON true
  LEFT JOIN LATERAL (
    SELECT line FROM conversation_revisions r
    JOIN messages m ON m.revision_id = r.id AND m.role = 'user' AND m.ordinal >= 0 AND m.ordinal < r.message_count
    JOIN message_segments seg ON seg.message_id = m.id AND seg.type = 'text'
    CROSS JOIN LATERAL (SELECT btrim(regexp_replace(split_part(ltrim(left(seg.content, 2048), E' \t\n\r'), E'\n', 1),
      '[[:space:]]+', ' ', 'g')) AS line) excerpt
    WHERE native.title IS NULL AND r.conversation_id = u.id AND line <> ''
      AND line !~* '^<(system-reminder|local-command-[[:alnum:]_-]+|command-[[:alnum:]_-]+|ide_[[:alnum:]_-]+|task-notification|teammate-message|tool_result|environment_context)\M'
      AND line !~ '^This session is being continued from a previous conversation\M'
    ORDER BY m.ordinal, (r.id = u.current_revision) DESC NULLS LAST, r.captured_at DESC, seg.ordinal, r.id
    LIMIT 1
  ) prompt ON native.title IS NULL
)
UPDATE conversations c SET title = labels.title FROM labels
WHERE c.id = labels.id AND labels.title IS NOT NULL AND c.deleted_at IS NULL
  AND (nullif(btrim(c.title), '') IS NULL OR c.title = labels.placeholder);
