-- Both lookups remain covered by the leading key of a full B-tree.
-- Abort the migration on schema drift instead of removing the only lookup path.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_index i JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=i.indkey[0]
    WHERE i.indrelid='conversation_search_chunks'::regclass
      AND i.indexrelid=to_regclass('conversation_search_chunks_message_chunk_uidx')
      AND i.indisvalid AND i.indisunique AND i.indpred IS NULL AND a.attname='message_id'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_index i JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=i.indkey[0]
    WHERE i.indrelid='conversation_revisions'::regclass
      AND i.indexrelid=to_regclass('conversation_revision_identity_uidx')
      AND i.indisvalid AND i.indisunique AND i.indpred IS NULL AND a.attname='conversation_id'
  ) THEN
    RAISE EXCEPTION 'Archive composite indexes missing or invalid';
  END IF;
END $$;
--> statement-breakpoint
DROP INDEX IF EXISTS conversation_search_chunks_message_idx, conversation_revision_conversation_idx;
