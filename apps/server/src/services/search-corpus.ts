import { sql, type SQL } from "drizzle-orm";

export function searchHeads(conversationId?: string, userId?: string, projectId?: string): SQL {
  return sql`heads as not materialized (
    select c.id as cid,coalesce(c.title,c.external_session_id) as title,c.provider,r.id as head_id,
      r.storage_kind,r.base_revision_id,r.archive_review is not null as reviewed
    from conversations c join conversation_summaries s on s.conversation_id=c.id
    join conversation_revisions r on r.id=s.revision_id
    where c.deleted_at is null ${conversationId ? sql`and c.id=${conversationId}` : sql``} ${userId ? sql`and c.user_id=${userId}` : sql``}
      ${projectId ? sql`and exists (select 1 from conversation_projects cp
        where cp.conversation_id=c.id and cp.project_id=${projectId})` : sql``}
  ), legacy as (
    select h.cid,h.head_id as id,h.base_revision_id,0 as depth,array[h.head_id] as path
    from heads h where h.storage_kind='delta'
    union all
    select l.cid,r.id,case when r.storage_kind='delta' then r.base_revision_id end,l.depth+1,l.path||r.id
    from legacy l join conversation_revisions r on r.id=l.base_revision_id and r.conversation_id=l.cid
    where not r.id=any(l.path) and l.depth<10000
  )`;
}

// A delta may replace an ordinal already present in a base. Superseded rows and unrelated
// historical snapshots have no current detail anchor, so exclude them from both ranking lanes.
export const currentSearchChunks = sql`conversation_search_chunks k
  join messages m on m.id=k.message_id
  join conversation_revisions r on r.id=k.revision_id
  join heads h on h.cid=r.conversation_id and (h.head_id=k.revision_id or exists (
    select from legacy l where l.cid=h.cid and l.id=k.revision_id and not exists (
      select from legacy nearer join messages newer on newer.revision_id=nearer.id
      where nearer.cid=l.cid and nearer.depth<l.depth and newer.ordinal=m.ordinal
    )
  ))`;
