-- Unknown legacy provenance and extraction history must stay unknown. Only
-- projects created after this migration can be known to have had no attempts.
ALTER TABLE projects
  ADD COLUMN description_source text,
  ADD COLUMN description_confirmed_at timestamptz,
  ADD COLUMN knowledge_extraction_status text
    CHECK (knowledge_extraction_status IN ('never', 'skipped', 'completed', 'failed')),
  ADD COLUMN knowledge_attempted_at timestamptz;
--> statement-breakpoint
ALTER TABLE projects ALTER COLUMN knowledge_extraction_status SET DEFAULT 'never';
--> statement-breakpoint
-- A one-day pause overlays a decision, without closing its history chain.
ALTER TABLE project_knowledge_items
  ADD COLUMN decision_state text
    CHECK (decision_state IN ('confirmed', 'deferred', 'terminated', 'in_progress')),
  ADD COLUMN suspends_id uuid;
