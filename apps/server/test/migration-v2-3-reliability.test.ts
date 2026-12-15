import { readdir, readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

describe("V2.3 long-term reliability migration", () => {
  it("adds pending TOTP, adapter telemetry, revision metadata, mail delivery and restore jobs", async () => {
    const sql = await readFile(
      new URL("../migrations/0019_v2_3_archive_reliability.sql", import.meta.url),
      "utf8",
    );
    expect(sql).toMatch(/pending_totp_secret_encrypted/i);
    expect(sql).toMatch(/last_successful_sync_at/i);
    expect(sql).toMatch(/captured_title/i);
    expect(sql).toMatch(/metadata_captured boolean NOT NULL DEFAULT false/i);
    expect(sql).toMatch(/adapter_version/i);
    expect(sql).toMatch(/email_status/i);
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS restore_jobs/i);
    expect(sql).toMatch(/rebuilding_search/i);
  });

  it("registers every migration file in order with increasing timestamps", async () => {
    const journal = JSON.parse(await readFile(
      new URL("../migrations/meta/_journal.json", import.meta.url),
      "utf8",
    )) as { entries: Array<{ idx: number; tag: string; when: number }> };
    const files = (await readdir(new URL("../migrations/", import.meta.url)))
      .filter(name => name.endsWith(".sql")).sort();
    expect(journal.entries.map(entry => entry.tag + ".sql")).toEqual(files);
    journal.entries.forEach((entry, index) => {
      expect(entry.idx).toBe(index);
      expect(entry.when).toBeGreaterThan(journal.entries[index - 1]?.when ?? 0);
    });
  });

  it("adds a nullable integrity hash without inventing hashes for old revisions", async () => {
    const sql = await readFile(
      new URL("../migrations/0020_revision_content_integrity.sql", import.meta.url),
      "utf8",
    );
    expect(sql).toMatch(/content_integrity_hash text/i);
    expect(sql).toMatch(/revision_identity_hash text/i);
    expect(sql).toMatch(/payload_identity_hash text/i);
    expect(sql).toMatch(/DROP INDEX IF EXISTS conversation_revision_snapshot_uidx/i);
    expect(sql).not.toMatch(/UPDATE conversation_revisions/i);
  });

  it("adds accumulated-body and receipt fields without modifying old body rows", async () => {
    const sql = await readFile(new URL("../migrations/0024_accumulated_conversations.sql", import.meta.url), "utf8");
    expect(sql).toMatch(/is_accumulated boolean not null default false/i);
    expect(sql).toMatch(/unique index.*conversation_id\).*where is_accumulated/i);
    expect(sql).toMatch(/merge_evidence jsonb not null default/i);
    expect(sql).toMatch(/request_hash text/i);
    expect(sql).toMatch(/receipt jsonb/i);
    expect(sql).not.toMatch(/delete from|update conversation_revisions/i);
  });

  it("keeps post-commit restore failures in maintenance mode and tracks staged cleanup", async () => {
    const sql = await readFile(
      new URL("../migrations/0021_restore_freeze_hardening.sql", import.meta.url),
      "utf8",
    );
    expect(sql).toMatch(/facts_committed_at timestamptz/i);
    expect(sql).toMatch(/staged_deleted_at timestamptz/i);
    expect(sql).toMatch(/recovery_required/i);
    expect(sql).toMatch(/restore_jobs_staging_cleanup_idx/i);
  });

  it("merges visually equivalent Han/Latin tags without losing relation state", async () => {
    const sql = await readFile(
      new URL("../migrations/0022_tag_identity_hardening.sql", import.meta.url),
      "utf8",
    );
    expect(sql).toMatch(/tag_identity_map/i);
    expect(sql).toMatch(/ON CONFLICT \(conversation_id, tag_id\) DO UPDATE/i);
    expect(sql).toMatch(/bool_or\(link\.locked_by_user\)/i);
    expect(sql).toMatch(/conversation_tags\.source = 'manual'/i);
    expect(sql).toMatch(/DELETE FROM tags/i);
  });
});
