-- Preserve existing pairings when upgrading from the former Windows/macOS agent.
-- Leave owners, token hashes, last-seen and revocation timestamps unchanged.
UPDATE devices SET kind = 'local_sync' WHERE kind = 'openclaw_sync';
