-- Older classification jobs wrote tags without an owner. Only an unlocked
-- automatic link to an owned conversation provides evidence for this repair.
-- Preserve the original tag ID if every link belongs to that one owner.
WITH unambiguous AS (
  SELECT ct.tag_id, min(c.user_id::text)::uuid AS owner_id
  FROM conversation_tags ct JOIN conversations c ON c.id=ct.conversation_id
  JOIN tags t ON t.id=ct.tag_id AND t.user_id IS NULL
  GROUP BY ct.tag_id
  HAVING count(DISTINCT c.user_id)=1
    AND bool_and(c.user_id IS NOT NULL AND ct.source='auto' AND NOT ct.locked_by_user)
)
UPDATE tags t SET user_id=u.owner_id
FROM unambiguous u
WHERE t.id=u.tag_id AND NOT EXISTS (
  SELECT 1 FROM tags owned WHERE owned.user_id=u.owner_id AND owned.normalized_name=t.normalized_name
);

-- A name may already exist for some owners. Split shared names by account,
-- keeping the original catalog entry available to unassigned conversations.
INSERT INTO tags (user_id,name,normalized_name,created_at,updated_at)
SELECT DISTINCT c.user_id,t.name,t.normalized_name,t.created_at,t.updated_at
FROM conversation_tags ct JOIN conversations c ON c.id=ct.conversation_id
JOIN tags t ON t.id=ct.tag_id
WHERE t.user_id IS NULL AND c.user_id IS NOT NULL AND ct.source='auto' AND NOT ct.locked_by_user
ON CONFLICT (user_id,normalized_name) DO NOTHING;

INSERT INTO conversation_tags (conversation_id,tag_id,confidence,source,locked_by_user,created_at,updated_at)
SELECT ct.conversation_id,owned.id,ct.confidence,ct.source,ct.locked_by_user,ct.created_at,ct.updated_at
FROM conversation_tags ct JOIN conversations c ON c.id=ct.conversation_id
JOIN tags t ON t.id=ct.tag_id
JOIN tags owned ON owned.user_id=c.user_id AND owned.normalized_name=t.normalized_name
WHERE t.user_id IS NULL AND ct.source='auto' AND NOT ct.locked_by_user
ON CONFLICT (conversation_id,tag_id) DO NOTHING;

-- Remove a redundant link only after the owner's equivalent link exists.
-- A pre-existing manual or locked link always wins, unchanged.
DELETE FROM conversation_tags ct USING conversations c, tags t, tags owned, conversation_tags kept
WHERE ct.conversation_id=c.id AND ct.tag_id=t.id AND t.user_id IS NULL
  AND ct.source='auto' AND NOT ct.locked_by_user
  AND owned.user_id=c.user_id AND owned.normalized_name=t.normalized_name
  AND kept.conversation_id=ct.conversation_id AND kept.tag_id=owned.id;
