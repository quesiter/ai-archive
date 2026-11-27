CREATE INDEX IF NOT EXISTS capture_runs_failed_created_idx
  ON capture_runs (created_at DESC)
  WHERE status = 'failed';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS capture_runs_complete_session_created_idx
  ON capture_runs (provider, external_session_id, created_at DESC)
  WHERE status = 'complete';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS capture_runs_created_provider_adapter_idx
  ON capture_runs (created_at DESC, provider, adapter_version);
