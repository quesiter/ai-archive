-- Legacy rows are upgraded on their next capture; current device receipts
-- remain valid against the original content_integrity_hash until then.
ALTER TABLE conversation_revisions ADD COLUMN body_hash_state jsonb;
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN fingerprint text;
--> statement-breakpoint
CREATE INDEX messages_revision_external_id_idx ON messages(revision_id, external_message_id)
  WHERE external_message_id IS NOT NULL;
--> statement-breakpoint
CREATE FUNCTION notify_redaction_rules_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('archive_redaction_rules_changed', '');
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER redaction_rules_changed AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON redaction_rules
  FOR EACH STATEMENT EXECUTE FUNCTION notify_redaction_rules_changed();
