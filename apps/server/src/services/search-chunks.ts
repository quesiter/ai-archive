import type { CaptureMessage } from "@chatarchive/contracts";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db.js";
import { backgroundTasks, conversationSearchChunks } from "../schema.js";
import { extractCjkTerms, storeConversationSearchTerms } from "./search-documents.js";

const SEARCH_CHUNK_TOKEN_BUDGET = 500;

export function chunkSearchContent(content: string, size?: number): string[] {
  const normalized = content.replace(/\r\n/g, "\n").trim();
  const chunks: string[] = [];
  if (size !== undefined && (!Number.isInteger(size) || size < 1))
    throw new RangeError("Search chunk size must be positive");
  // A token budget is approximate across models: four Latin characters or one CJK character.
  let start = 0;
  let end = 0;
  let units = 0;
  for (const ch of normalized) {
    const cost = size === undefined && ch.codePointAt(0)! > 0x7f ? 4 : ch.length;
    if (end > start && units + cost > (size ?? SEARCH_CHUNK_TOKEN_BUDGET * 4)) {
      chunks.push(normalized.slice(start, end));
      start = end;
      units = 0;
    }
    end += ch.length;
    units += cost;
  }
  if (end > start) chunks.push(normalized.slice(start));
  return chunks;
}

export function searchVariantsByOrdinal(
  body: readonly { ordinal: number; externalMessageId?: string | null | undefined }[],
  variants: readonly CaptureMessage[],
) {
  const byOrdinal = new Map<number, CaptureMessage[]>();
  if (!variants.length) return byOrdinal;
  const byId = new Map(
    body.flatMap((message) =>
      message.externalMessageId ? [[message.externalMessageId, message.ordinal] as const] : [],
    ),
  );
  for (const variant of variants) {
    const ordinal = (variant.externalMessageId ? byId.get(variant.externalMessageId) : undefined) ?? 0;
    const group = byOrdinal.get(ordinal);
    if (group) group.push(variant);
    else byOrdinal.set(ordinal, [variant]);
  }
  return byOrdinal;
}

export function searchableContent(
  message: { segments: readonly { content: string }[] },
  variants: CaptureMessage[] = [],
) {
  return [message, ...variants].flatMap((item) => item.segments.map((segment) => segment.content)).join("\n");
}

/** Rebuild from the same message/variant text and chunk boundaries as live
 * capture. Legacy revisions contribute their physical rows to the same
 * conversation's terms. Read only a bounded window of message bodies. */
type SearchTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function rebuildConversation(
  tx: SearchTransaction,
  conversation: { id: string; provider: string; session: string },
) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`conversation:${conversation.provider}:${conversation.session}`}, 0))`,
  );
  const revisions = await tx.execute<{ id: string }>(sql`select id from conversation_revisions
    where conversation_id = ${conversation.id} order by id`);
  if (!revisions.length) return 0;
  await tx.delete(conversationSearchChunks).where(
    inArray(
      conversationSearchChunks.revisionId,
      revisions.map((r) => r.id),
    ),
  );
  const terms = new Set<string>();
  let total = 0;
  for (const revision of revisions) {
    const [evidence] = await tx.execute<{ variants: CaptureMessage[] }>(sql`
      select merge_evidence->'variants' as variants from conversation_revisions where id = ${revision.id}`);
    const variants = evidence?.variants ?? [];
    const targets = variants.length
      ? await tx.execute<{ ordinal: number; externalMessageId: string }>(sql`
      select ordinal, external_message_id as "externalMessageId" from messages
      where revision_id = ${revision.id} and external_message_id = any(${sql.param(variants.map((v) => v.externalMessageId).filter(Boolean))}::text[])
      order by ordinal`)
      : [];
    const byOrdinal = searchVariantsByOrdinal(targets, variants);
    let cursor = -1;
    while (true) {
      const batch = await tx.execute<{ id: string; ordinal: number; content: string | null }>(sql`
        select m.id, m.ordinal, (select string_agg(s.content, E'\\n' order by s.ordinal)
          from message_segments s where s.message_id=m.id) as content
        from messages m where m.revision_id=${revision.id} and m.ordinal>${cursor}
        order by m.ordinal limit 128`);
      const rows = batch.flatMap((m) =>
        chunkSearchContent(
          searchableContent(
            { segments: m.content === null ? [] : [{ content: m.content }] },
            byOrdinal.get(m.ordinal),
          ),
        ).map((content, chunkIndex) => ({ revisionId: revision.id, messageId: m.id, chunkIndex, content })),
      );
      for (const row of rows) for (const term of extractCjkTerms(row.content)) terms.add(term);
      for (let i = 0; i < rows.length; i += 500)
        await tx.insert(conversationSearchChunks).values(rows.slice(i, i + 500));
      total += rows.length;
      if (batch.length < 128) break;
      cursor = batch[batch.length - 1]!.ordinal;
    }
  }
  await storeConversationSearchTerms(tx, conversation.id, terms);
  return total;
}

/** Checkpoint the cursor with the replacement rows so a restarted worker resumes safely. */
export async function rebuildConversationSearchChunks(taskId?: string): Promise<number> {
  const [task] = taskId ? await db.select().from(backgroundTasks).where(eq(backgroundTasks.id, taskId)) : [];
  // A second worker may arrive after the first has already published the
  // result. Return its committed count without reopening a completed task.
  if (task?.status === "completed") return Number(task.stats.chunkCount ?? 0);
  if (taskId && (!task || !["queued", "running"].includes(task.status))) return 0;
  let cursor = typeof task?.stats.cursor === "string" ? task.stats.cursor : null;
  let total = Number(task?.stats.chunkCount ?? 0);

  // PostgreSQL timestamps retain microseconds. Passing a JS Date here could
  // exclude a conversation created just before the task in the same millisecond.
  const cutoff = taskId
    ? sql`(select created_at from background_tasks where id = ${taskId})`
    : sql`${new Date().toISOString()}::timestamptz`;
  if (taskId) {
    await db
      .update(backgroundTasks)
      .set({
        status: "running",
        updatedAt: new Date(),
        totalCount: sql`(select count(*) from conversations where created_at <= ${cutoff})`,
        message: "正在逐个会话重建检索",
      })
      .where(and(eq(backgroundTasks.id, taskId), inArray(backgroundTasks.status, ["queued", "running"])));
  }
  for (;;) {
    const page: { id: string; provider: string; session: string }[] = await db.execute(sql`
      select id, provider, external_session_id as session from conversations where created_at <= ${cutoff}
      ${cursor ? sql`and id > ${cursor}::uuid` : sql``} order by id limit 64`);
    if (!page.length) return total;
    for (const conversation of page) {
      const next = await db.transaction(async (tx) => {
        // Restore takes this lock exclusively before replacing fact and task rows.
        await tx.execute(sql`select pg_advisory_xact_lock_shared(847231955)`);
        if (!taskId) return total + (await rebuildConversation(tx, conversation));

        const [checkpoint] = await tx
          .select({
            status: backgroundTasks.status,
            stats: backgroundTasks.stats,
            processed: backgroundTasks.processedCount,
          })
          .from(backgroundTasks)
          .where(eq(backgroundTasks.id, taskId))
          .for("update");
        if (checkpoint?.status === "completed") return { completed: Number(checkpoint.stats.chunkCount ?? 0) };
        if (!checkpoint || !["queued", "running"].includes(checkpoint.status)) return null;
        const chunkCount = Number(checkpoint.stats.chunkCount ?? 0);
        if (typeof checkpoint.stats.cursor === "string" && checkpoint.stats.cursor >= conversation.id)
          return chunkCount;
        const count = chunkCount + (await rebuildConversation(tx, conversation));
        await tx
          .update(backgroundTasks)
          .set({
            processedCount: checkpoint.processed + 1,
            succeededCount: checkpoint.processed + 1,
            stats: { cursor: conversation.id, chunkCount: count },
            updatedAt: new Date(),
          })
          .where(eq(backgroundTasks.id, taskId));
        return count;
      });
      if (next === null) return total;
      if (typeof next === "object") return next.completed;
      total = next;
      cursor = conversation.id;
    }
  }
}
