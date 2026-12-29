import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { getTableColumns } from "drizzle-orm";
import { sqlClient } from "../db.js";
import { backfillArchiveReadModels } from "./archive-read-models.js";
import { backfillMessageFingerprints } from "./message-fingerprints.js";
import { readBackupRows, type BackupHeader } from "./backup-reader.js";
import { attachmentVerifier, masterKeyFingerprint, prepareBackupRow, quoteIdentifier, quotedTableName, sanitizeBackupRow, tableSpecs, validAttachment,
  type BackupImportResult, type BackupPhase, type BackupRow, type BackupVerificationResult } from "./backup.js";
import { consolidateArchiveConversations } from "./conversation-accumulation.js";
import { normalizeProjectName } from "./projects.js";
import { compileCustomRedactionRules, invalidateRedactionRules } from "./redaction.js";
import { rebuildConversationSearchChunks } from "./search-chunks.js";

type Connection = Pick<typeof sqlClient, "unsafe">;
type RestoreOptions = { restoreJobId?: string; onPhase?: (phase: BackupPhase, progress: number) => Promise<void> };

async function stageBackup(tx: Connection, filename: string, source: Readable) {
  await tx.unsafe("create temporary table backup_input (seq bigserial primary key, name text, bytes integer, data jsonb) on commit drop");
  const header: BackupHeader = { format: "", schemaVersion: 0, exportedAt: "", metadata: {}, counts: {} };
  const legacy = new Set<string>();
  let standalone = false;
  function line(table: string, row: BackupRow) {
    const json = JSON.stringify(row);
    return `${table}\t${Buffer.byteLength(json)}\t${json}\n`;
  }
  async function* records() {
    for await (const { table, row } of readBackupRows(source, filename, header)) {
      if (table === "conversationAttachments" && Object.hasOwn(row, "payload")) {
        if (!validAttachment(row)) throw new Error("会话附件内容或摘要无效");
        const digest = String(row.digest);
        if (!legacy.has(digest)) {
          legacy.add(digest);
          yield line("attachmentParts", { digest, part: 0, payload: row.payload, partHash: digest });
        }
        delete row.payload;
      } else if (table === "conversationAttachments") standalone = true;
      // JSON escapes tabs, newlines and U+0001. This COPY CSV dialect can
      // carry a JSON document verbatim, including backslashes and quote marks.
      yield line(table, row);
    }
  }
  const copy = await tx.unsafe("copy backup_input(name,bytes,data) from stdin with (format csv, delimiter E'\\t', quote E'\\x01')").writable();
  await pipeline(Readable.from(records()), copy);
  if (legacy.size && (standalone || Object.hasOwn(header.counts, "attachmentParts")))
    throw new Error("附件备份混用了不同的存储格式");
  header.counts.attachmentParts ??= legacy.size;
  if (header.counts.attachmentParts || header.counts.conversationAttachments) {
    const unmatched = await tx.unsafe(`select 1 from backup_input where name in ('attachmentParts','conversationAttachments')
      group by data->>'digest' having count(distinct name) <> 2 limit 1`);
    if (unmatched.length) throw new Error("会话附件引用缺少对应原件或消息");
    const verifier = attachmentVerifier();
    const parts = tx.unsafe(`select data from backup_input where name='attachmentParts'
      order by data->>'digest', (data->>'part')::int`).cursor(1) as AsyncIterable<Array<{data: BackupRow}>>;
    for await (const batch of parts) for (const { data } of batch) verifier.add(data);
    verifier.finish();
  }
  await tx.unsafe("create index on backup_input(name, (data->>'id'))");
  await tx.unsafe("create index on backup_input(name, seq)");
  await tx.unsafe("analyze backup_input");
  return header;
}

const references: Array<[string, string, string, boolean?]> = [
  ["conversationAttachments","conversationId","conversations"],
  ["conversationRevisions","conversationId","conversations"], ["conversationRevisions","sourceDeviceId","devices",true],
  ["messages","revisionId","conversationRevisions"], ["messageSegments","messageId","messages"],
  ["captureRuns","deviceId","devices",true], ["recaptureJobs","deviceId","devices"], ["recaptureItems","jobId","recaptureJobs"],
  ["recaptureItems","conversationId","conversations",true], ["conversationProjects","conversationId","conversations"],
  ["conversationProjects","projectId","projects",true], ["conversationTags","conversationId","conversations"],
  ["projectKnowledgeItems","projectId","projects"], ["projectKnowledgeItems","evidenceConversationId","conversations",true],
  ["conversationTags","tagId","tags"], ["reports","projectId","projects",true],
];

async function verifyStage(tx: Connection, header: BackupHeader): Promise<BackupVerificationResult> {
  const errors: string[] = [];
  const warnings: string[] = [];
  const optionalV1 = new Set(["recaptureJobs", "recaptureItems", "projects", "conversationRevisions", "captureRuns", "backgroundTasks"]);
  const counts = Object.fromEntries(tableSpecs.map(({key}) => [key, header.counts[key] ?? 0]));
  for (const {key} of tableSpecs) {
    if (key === "projectKnowledgeItems" && !Object.hasOwn(header.counts, key)) {
      warnings.push("旧版备份未包含项目决策历史。");
      if ((await tx.unsafe("select 1 from project_knowledge_items limit 1")).length) {
        errors.push("当前归档有项目知识，缺少决策历史的备份只能在隔离库恢复。");
      }
      continue;
    }
    if (key === "conversationAttachments" && !Object.hasOwn(header.counts, key)) {
      warnings.push("旧版备份未包含会话附件。");
      if ((await tx.unsafe("select 1 from conversation_attachments limit 1")).length) {
        errors.push("当前归档包含附件，不能使用缺少附件清单的旧备份覆盖。请先在隔离库中恢复。");
      }
      continue;
    }
    if (!Object.hasOwn(header.counts, key) && (header.schemaVersion !== 1 || !optionalV1.has(key))) errors.push(`缺少业务表 ${key}`);
  }
  for (const [table, field, target, nullable] of references) {
    const invalid = await tx.unsafe(`select 1 from backup_input r where r.name=$1
      and (not $4::boolean or r.data->>$2 is not null)
      and not exists (select 1 from backup_input p where p.name=$3 and p.data->>'id'=r.data->>$2) limit 1`,
      [table, field, target, Boolean(nullable)]);
    if (invalid.length) errors.push(`${table}.${field} 引用不存在`);
  }
  const broken = await tx.unsafe(`select 1 from backup_input r where name='conversationRevisions' and data->>'storageKind'='delta'
    and not exists (select 1 from backup_input p where p.name=r.name and p.data->>'id'=r.data->>'baseRevisionId'
    and p.data->>'conversationId'=r.data->>'conversationId') limit 1`);
  if (broken.length) errors.push("增量基线不存在或跨会话");
  const legacy = (header.counts.knowledgeItems ?? 0) + (header.counts.knowledge_items ?? 0);
  if (legacy) warnings.push(`已忽略旧版备份中的 ${legacy} 条项目知识数据。`);
  const [obsolete] = await tx.unsafe("select count(*)::int as count from backup_input where name='backgroundTasks' and data->>'kind'='knowledge_rebuild'");
  if (obsolete?.count) {
    counts.backgroundTasks! -= Number(obsolete.count);
    warnings.push(`已忽略 ${obsolete.count} 个旧版项目知识任务。`);
  }
  const fingerprint = header.metadata.masterKeyFingerprint;
  const masterKeyMatches = fingerprint ? fingerprint === masterKeyFingerprint() : null;
  if (masterKeyMatches === false) warnings.push("备份使用不同 APP_MASTER_KEY，加密设置将在恢复时跳过。");
  return { ok: !errors.length, errors, warnings, counts, format: header.format, schemaVersion: header.schemaVersion,
    exportedAt: header.exportedAt, sourceAppVersion: header.metadata.appVersion ?? null, masterKeyMatches };
}

export async function verifyBackupStream(filename: string, source: Readable): Promise<BackupVerificationResult> {
  // A staged file or multipart stream can fail while PostgreSQL is acquiring
  // a connection. Its async iterator will surface the recorded input error.
  source.once("error", () => {});
  try {
    return await sqlClient.begin(async tx => verifyStage(tx, await stageBackup(tx, filename, source)));
  } finally { source.destroy(); }
}

async function uniqueProjectName(tx: Connection, row: BackupRow) {
  const name = normalizeProjectName(typeof row.name === "string" ? row.name : "").name || `未命名项目-${String(row.id).slice(0,8)}`;
  for (let suffix = 1; ; suffix++) {
    const candidate = normalizeProjectName(suffix === 1 ? name : `${name} (${suffix})`);
    const inserted = await tx.unsafe("insert into backup_project_names values ($1) on conflict do nothing returning name", [candidate.normalizedName]);
    if (inserted.length) return candidate;
  }
}

async function insertRows(tx: Connection, spec: (typeof tableSpecs)[number], rows: BackupRow[]) {
  const columns = Object.entries(getTableColumns(spec.table)).filter(([,column]) => !column.generated);
  const groups = new Map<string, BackupRow[]>();
  for (const row of rows) {
    const data: BackupRow = {};
    for (const [field, column] of columns) if (Object.hasOwn(row, field)) data[column.name] = row[field];
    const fields = Object.keys(data).map(quoteIdentifier).join(", ");
    if (!fields) throw new Error(`Empty ${spec.key} record`);
    const group = groups.get(fields);
    if (group) group.push(data);
    else groups.set(fields, [data]);
  }
  const target = quotedTableName(spec.table);
  for (const [fields, group] of groups) {
    // Omitted fields retain their database defaults, including fields added
    // after an older backup was produced. Only schema-owned names enter SQL.
    await tx.unsafe(`insert into ${target} (${fields}) select ${fields}
      from jsonb_populate_recordset(null::${target}, $1::jsonb)`, [JSON.stringify(group)]);
  }
}

async function restoreTable(tx: Connection, spec: (typeof tableSpecs)[number],
  rules: ReturnType<typeof compileCustomRedactionRules>, masterKeyMatches: boolean | null) {
  let cursor = 0;
  let inserted = 0;
  let messageId: unknown;
  const privateKey = { inside: false };
  const source = spec.key === "messageSegments" ? "backup_segment_order" : "backup_input";
  while (true) {
    // A large row travels alone. The ordinary page has at most 128 rows and
    // about 2 MiB of JSON, independently of the size of the archive.
    const page = await tx.unsafe(`with batch as materialized (select seq, bytes, ${source === "backup_input" ? "seq" : "input_seq"} as input_seq
      from ${source} where seq > $1 ${source === "backup_input" ? "and name=$2" : ""} order by seq limit 128),
      sized as (select *, sum(bytes) over (order by seq) as size from batch)
      select sized.seq, source.data from sized join backup_input source on source.seq=sized.input_seq
      where sized.size<=2097152 or sized.seq=(select min(seq) from batch) order by sized.seq`,
      source === "backup_input" ? [cursor,spec.key] : [cursor]);
    if (!page.length) break;
    const rows: BackupRow[] = [];
    const changed = new Set<string>();
    for (const stored of page) {
      const raw = stored.data as BackupRow;
      if ((spec.key === "settings" && masterKeyMatches === false && raw.encrypted === true) ||
          (spec.key === "backgroundTasks" && raw.kind === "knowledge_rebuild")) continue;
      if (spec.key === "messageSegments" && raw.messageId !== messageId) { privateKey.inside = false; messageId = raw.messageId; }
      const prepared = prepareBackupRow(spec.key, raw);
      const row = sanitizeBackupRow(spec.key, prepared, rules, privateKey);
      if (spec.key === "messageSegments" && typeof row.messageId === "string" && (raw.content !== row.content || raw.href !== row.href)) changed.add(row.messageId);
      if (spec.key === "conversationRevisions" && (row.completenessReason !== raw.completenessReason ||
          row.capturedTitle !== raw.capturedTitle || row.capturedCanonicalUrl !== raw.capturedCanonicalUrl ||
          JSON.stringify(row.mergeEvidence) !== JSON.stringify(prepared.mergeEvidence))) {
        row.contentIntegrityHash = null;
        row.bodyHashState = null;
      }
      if (spec.key === "projects") Object.assign(row, await uniqueProjectName(tx, row));
      rows.push(row);
    }
    await insertRows(tx, spec, rows);
    if (changed.size) await tx.unsafe(`insert into backup_changed_messages select value::uuid from jsonb_array_elements_text($1::jsonb)
      on conflict do nothing`, [JSON.stringify([...changed])]);
    inserted += rows.length;
    cursor = Number(page.at(-1)!.seq);
  }
  return inserted;
}

export async function rebuildRestoredArchive() {
  invalidateRedactionRules();
  await consolidateArchiveConversations();
  await backfillMessageFingerprints();
  await backfillArchiveReadModels();
  return rebuildConversationSearchChunks();
}

export async function restoreBackupStream(filename: string, source: Readable, options: RestoreOptions = {}): Promise<BackupImportResult> {
  source.once("error", () => {});
  try {
    await options.onPhase?.("validating", 10);
    const { counts, warnings } = await sqlClient.begin(async tx => {
      const header = await stageBackup(tx, filename, source);
      const verification = await verifyStage(tx, header);
      if (!verification.ok) throw new Error(`Backup verification failed: ${verification.errors.join("; ")}`);
      await options.onPhase?.("validated", 25);
      const rawRules = await tx.unsafe("select data->>'pattern' as pattern, data->>'replacement' as replacement from backup_input where name='redactionRules' and (data->>'enabled')::boolean is distinct from false order by seq");
      const rules = compileCustomRedactionRules(rawRules.map(row => ({ pattern: String(row.pattern), replacement: String(row.replacement) })));
      await tx.unsafe("create temporary table backup_project_names (name text primary key) on commit drop");
      await tx.unsafe("create temporary table backup_changed_messages (id uuid primary key) on commit drop");
      await tx.unsafe(`create temporary table backup_segment_order on commit drop as
        select row_number() over(order by data->>'messageId', (data->>'ordinal')::int,seq) as seq, seq as input_seq, bytes
        from backup_input where name='messageSegments'`);
      await tx.unsafe("create unique index on backup_segment_order(seq)");
      await tx.unsafe("select pg_advisory_xact_lock(193481962)");
      await options.onPhase?.("restoring", 35);
      await tx.unsafe("select pg_advisory_xact_lock(847231955)");
      if (!Object.hasOwn(header.counts, "conversationAttachments")) {
        await tx.unsafe("lock table conversation_attachments in share row exclusive mode");
        if ((await tx.unsafe("select 1 from conversation_attachments limit 1")).length) {
          throw new Error("恢复期间检测到新附件，已取消旧版备份覆盖。");
        }
      }
      for (const spec of [...tableSpecs].reverse()) await tx.unsafe(`delete from ${quotedTableName(spec.table)}`);
      await tx.unsafe("delete from attachment_upload_parts");
      // Size is derived from validated hex bytes. Link counts are rebuilt by
      // the normal attachment trigger, never accepted from the backup.
      await tx.unsafe(`insert into attachment_blobs(digest,byte_size)
        select data->>'digest',sum((length(data->>'payload')-2)/2)::int from backup_input
        where name='attachmentParts' group by data->>'digest'`);
      const counts: Record<string, number> = {};
      for (const spec of tableSpecs) counts[spec.key] = await restoreTable(tx, spec, rules, verification.masterKeyMatches);
      // A changed physical message can also contribute to legacy delta descendants.
      await tx.unsafe(`with recursive affected(id) as (
        select m.revision_id from messages m join backup_changed_messages c on c.id=m.id union
        select r.id from conversation_revisions r join affected a on a.id=r.base_revision_id where r.storage_kind='delta'
      ) update conversation_revisions set content_integrity_hash=null, body_hash_state=null where id in(select id from affected)`);
      const warnings = verification.warnings;
      if (options.restoreJobId) await tx.unsafe(`update restore_jobs set status='rebuilding_search', progress=75,
        phase_message='事实数据已提交，正在重建全文检索分块', counts=$1::jsonb, warnings=$2::jsonb,
        facts_committed_at=now(), completed_at=null, updated_at=now() where id=$3::uuid`,
        [JSON.stringify(counts), JSON.stringify(warnings), options.restoreJobId]);
      return { counts, warnings };
    });
    await options.onPhase?.("rebuilding_search", 75);
    const chunkCount = await rebuildRestoredArchive();
    warnings.push(`已从恢复后的消息重建 ${chunkCount} 个全文检索分块。`);
    await options.onPhase?.("verifying", 92);
    return { ok: true, counts, warnings, importedAt: new Date().toISOString() };
  } finally { source.destroy(); }
}
