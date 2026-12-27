-- Widen only the byte limit. Keep the existing SHA-256 and uniqueness constraints.
ALTER TABLE conversation_attachments
  DROP CONSTRAINT conversation_attachments_payload_check,
  ADD CONSTRAINT conversation_attachments_payload_check CHECK (octet_length(payload) BETWEEN 1 AND 33554432);
