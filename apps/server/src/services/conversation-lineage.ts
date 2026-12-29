import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { CapturePayloadV1 } from "@chatarchive/contracts";
import { db } from "../db.js";
import { conversations } from "../schema.js";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export function parentLineageValidationQuery(input: {
  conversationId: string;
  provider: CapturePayloadV1["provider"];
  sessionId: string;
  parentSessionId: string;
}) {
  return sql`
    with recursive ancestry as (
      select user_id, external_session_id, parent_external_session_id,
        array[external_session_id]::text[] as path, false as cycle
      from conversations
      where provider = ${input.provider} and external_session_id = ${input.parentSessionId}
        and user_id is not distinct from (select user_id from conversations where id = ${input.conversationId})
      union all
      select parent.user_id, parent.external_session_id, parent.parent_external_session_id,
        ancestry.path || parent.external_session_id,
        parent.external_session_id = any(ancestry.path)
      from ancestry
      join conversations parent on parent.provider = ${input.provider}
        and parent.user_id is not distinct from ancestry.user_id
        and parent.external_session_id = ancestry.parent_external_session_id
      where not ancestry.cycle
    )
    select true as invalid from ancestry
    where external_session_id = ${input.sessionId} or cycle
    limit 1
  `;
}

/** Parent metadata is mutable conversation metadata, not revision content. */
export async function persistConversationParent(
  tx: Transaction,
  conversationId: string,
  payload: Pick<CapturePayloadV1, "provider" | "sessionId" | "parentSessionId">,
): Promise<void> {
  const parentSessionId = payload.parentSessionId;
  if (!parentSessionId || parentSessionId === payload.sessionId) return;

  // Serialize graph changes so simultaneous A -> B and B -> A captures cannot
  // both validate against the pre-update graph. Missing parents are allowed.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`conversation-lineage:${payload.provider}`}, 0))`);
  const [invalid] = await tx.execute<{ invalid: boolean }>(
    parentLineageValidationQuery({ ...payload, parentSessionId, conversationId }),
  );
  if (invalid) return;
  await tx.update(conversations).set({ parentExternalSessionId: parentSessionId })
    .where(eq(conversations.id, conversationId));
}

/**
 * Orphans remain visible until an active parent is archived. Corrupt imported
 * cycles also remain visible instead of disappearing from every list.
 */
export function mainConversationFilter() {
  return sql`${conversations.isMain}`;
}

export function conversationChildCount() {
  // Single-table SELECT projections strip Drizzle Column qualifiers, which
  // would bind these correlated references to the inner child table instead.
  return sql<number>`(
    select count(*)::int from conversations child
    where child.provider = ${sql.identifier("conversations")}.${sql.identifier("provider")}
      and child.user_id is not distinct from ${sql.identifier("conversations")}.${sql.identifier("user_id")}
      and child.parent_external_session_id = ${sql.identifier("conversations")}.${sql.identifier("external_session_id")}
      and child.id <> ${sql.identifier("conversations")}.${sql.identifier("id")}
      and child.deleted_at is null
  )`;
}

/** Include each hit's active ancestors without matching unrelated conversations. */
export function ancestorConversationQuery(ids: readonly string[]) {
  return sql`
    with recursive ancestry as (
      select id, user_id, provider, parent_external_session_id from conversations
      where ${inArray(conversations.id, [...ids])} and deleted_at is null
      union
      select parent.id, parent.user_id, parent.provider, parent.parent_external_session_id
      from ancestry
      join conversations parent on parent.provider = ancestry.provider
        and parent.user_id is not distinct from ancestry.user_id
        and parent.external_session_id = ancestry.parent_external_session_id
        and parent.deleted_at is null
    )
    select id from ancestry
  `;
}

export async function includeConversationAncestors(ids: readonly string[]): Promise<string[]> {
  if (!ids.length) return [];
  const rows = await db.execute<{ id: string }>(ancestorConversationQuery(ids));
  return rows.map((row) => row.id);
}

export async function loadConversationLineage(conversation: typeof conversations.$inferSelect) {
  const sameOwner = conversation.userId ? eq(conversations.userId, conversation.userId) : isNull(conversations.userId);
  const [parentConversation] = conversation.parentExternalSessionId &&
    conversation.parentExternalSessionId !== conversation.externalSessionId
    ? await db.select({
        id: conversations.id,
        title: conversations.title,
        externalSessionId: conversations.externalSessionId,
      }).from(conversations).where(and(
        sameOwner,
        eq(conversations.provider, conversation.provider),
        eq(conversations.externalSessionId, conversation.parentExternalSessionId),
        isNull(conversations.deletedAt),
      )).limit(1)
    : [];
  const childConversations = await db.select({
    id: conversations.id,
    title: conversations.title,
    externalSessionId: conversations.externalSessionId,
    updatedAt: conversations.updatedAt,
    childCount: conversationChildCount(),
    messageCount: sql<number>`coalesce((
      select summary.message_count from conversation_summaries summary
      where summary.conversation_id = ${sql.identifier("conversations")}.id
    ), 0)::int`,
  }).from(conversations).where(and(
    sameOwner,
    eq(conversations.provider, conversation.provider),
    eq(conversations.parentExternalSessionId, conversation.externalSessionId),
    sql`${conversations.id} <> ${conversation.id}`,
    isNull(conversations.deletedAt),
  )).orderBy(desc(conversations.updatedAt));
  return { parentConversation: parentConversation ?? null, childConversations };
}
