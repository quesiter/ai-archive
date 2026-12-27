import { sql } from "drizzle-orm";
import { db } from "../db.js";
import { config } from "../config.js";
import { measureStorageGroups, totalUsage } from "./project-storage.js";

// Use PostgreSQL relation sizes, not a scan of potentially very large text columns.
// Revision storage includes both current and historical messages.
export async function databaseBreakdown() {
  const [row] = await db.execute<{ revisions: string; search: string; logs: string }>(sql`
    with sizes as (
      select c.relname, pg_total_relation_size(c.oid) as bytes,
        case when n.nspname = 'archive_semantic' or c.relname in (
          'conversation_search_chunks', 'conversation_search_documents', 'conversation_search_term_buckets'
        ) then 'search'
        when c.relname in ('conversation_revisions','conversation_attachments','attachment_blobs','attachment_parts','attachment_upload_parts','messages','message_segments',
          'conversation_revision_observations','conversation_revision_presentation') then 'revisions'
        when c.relname in ('capture_runs','operation_logs') then 'logs' end as category
      from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where c.relkind='r' and n.nspname in ('public','archive_semantic')
    )
    select coalesce(sum(bytes) filter(where category='revisions'),0)::text as revisions,
           coalesce(sum(bytes) filter(where category='search'),0)::text as search,
           coalesce(sum(bytes) filter(where category='logs'),0)::text as logs
    from sizes where category is not null`);
  if (!row) throw new Error("Database storage measurements unavailable");
  return { revisions: Number(row.revisions), search: Number(row.search), logs: Number(row.logs) };
}

async function measureStorage() {
  const [files, breakdown] = await Promise.all([
    measureStorageGroups({
      inbox: config.IMPORT_INBOX,
      processed: config.IMPORT_PROCESSED,
      failed: config.IMPORT_FAILED,
      restoreStaging: config.RESTORE_STAGING,
      backups: config.BACKUP_DIR,
    }),
    databaseBreakdown().catch(() => null),
  ]);
  const total = totalUsage(files.inbox, files.processed, files.failed);
  return { ...files, total, breakdown, allFiles: totalUsage(total, files.restoreStaging, files.backups) };
}

let cached: { expires: number; usage: Awaited<ReturnType<typeof measureStorage>> } | undefined;
let pending: ReturnType<typeof measureStorage> | undefined;

export async function archiveStorageStatus() {
  if (cached && cached.expires > Date.now()) return cached.usage;
  pending ??= measureStorage().then(usage => {
    cached = { expires: Date.now() + 60_000, usage };
    return usage;
  }).finally(() => { pending = undefined; });
  return pending;
}
