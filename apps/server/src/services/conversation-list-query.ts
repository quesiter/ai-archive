import { and, sql, type SQL } from "drizzle-orm";
import { conversations } from "../schema.js";
import { literalContainsPattern } from "./search-pattern.js";
import { cjkQueryTerms, isShortCjkQuery, usesFullTextSearch } from "./search-documents.js";
import { sourceDeviceQueryKey } from "./source-devices.js";

/** Expand matches to active ancestors inside PostgreSQL; never transfer hit IDs. */
export function matchingConversationTree(predicate: SQL): SQL {
  return sql`exists (
    select 1 from (with recursive matched as (
      select source.id, source.user_id, source.provider, source.parent_external_session_id
      from conversations source where source.deleted_at is null and ${predicate}
      union
      select parent.id, parent.user_id, parent.provider, parent.parent_external_session_id
      from matched join conversations parent on parent.provider = matched.provider
        and parent.user_id is not distinct from matched.user_id
        and parent.external_session_id = matched.parent_external_session_id
        and parent.deleted_at is null
    ) select id from matched) matching_tree
    where matching_tree.id = ${conversations.id}
  )`;
}

export function searchChunkPredicate(query: string, alias: SQL): SQL {
  if (!usesFullTextSearch(query)) return sql`strpos(${alias}.content, ${query}) > 0`;
  return sql`(${alias}.content ilike ${literalContainsPattern(query)} or ${alias}.search_vector @@ websearch_to_tsquery('simple', ${query}))`;
}

/** Long CJK phrases have useful trigrams. Let the existing index combine
 * with the revision restriction; short words must keep the bounded scan. */
function matchingRevisionChunks(query: string, revisionId: SQL): SQL {
  if (!usesFullTextSearch(query) && !isShortCjkQuery(query))
    return sql`
    select chunk.message_id, chunk.content from conversation_search_chunks chunk
    where chunk.revision_id = ${revisionId} and chunk.content like ${literalContainsPattern(query)}
    limit 1 offset 0`;
  return sql`select chunk.message_id, chunk.content from (
    select * from conversation_search_chunks where revision_id = ${revisionId} offset 0
  ) chunk where ${searchChunkPredicate(query, sql`chunk`)} limit 1 offset 0`;
}

function indexedCjkMatches(query: string, ranked: boolean): SQL {
  const hits = (terms: string[]) => sql`select conversation_id from conversation_search_term_buckets
    where terms @> ${sql.param(terms)}::text[]`;
  if (isShortCjkQuery(query))
    return sql`select conversation_id as id, 0.25::real as score from (${hits([query])}) short_hits`;
  // Each term belongs to exactly one bucket. Intersect its GIN hits with
  // the hits from other required buckets before checking the literal phrase.
  const groups = new Map<number, string[]>();
  for (const term of cjkQueryTerms(query)) {
    const bucket = term.codePointAt(0)! % 32;
    const group = groups.get(bucket);
    if (group) group.push(term);
    else groups.set(bucket, [term]);
  }
  const candidates = sql`with candidate_ids as materialized (
    ${sql.join([...groups.values()].map(hits), sql` intersect `)}
  )`;
  if (ranked) {
    // PostgreSQL's simple parser treats a run of Han characters as one lexeme.
    // Score verified literal occurrences inside the indexed candidate set.
    return sql`${candidates}
      select candidate.conversation_id as id, max(1 - 1.0 / (1 +
        (length(k.content) - length(replace(k.content, ${query}, ''))) / length(${query}::text)))::real as score
      from candidate_ids candidate join conversation_revisions r on r.conversation_id=candidate.conversation_id
      join conversation_search_chunks k on k.revision_id=r.id
      where k.content like ${literalContainsPattern(query)} group by candidate.conversation_id`;
  }
  return sql`${candidates} select candidate.conversation_id as id, 0::real as score from candidate_ids candidate
    cross join lateral (
      select 1 from conversation_revisions revision cross join lateral (
        ${matchingRevisionChunks(query, sql`revision.id`)}
      ) hit where revision.conversation_id = candidate.conversation_id limit 1 offset 0
    ) verified`;
}

function conversationSearchHits(query: string, ranked: boolean): SQL {
  const titleScore = ranked ? sql`case
    when lower(source.external_session_id) = lower(${query}) then 4
    when lower(source.title) = lower(${query}) then 3 else 2 end` : sql`0`;
  const bodyScore = ranked
    ? sql`max(greatest(0.05,ts_rank_cd(chunk.search_vector, websearch_to_tsquery('simple', ${query}),32)))`
    : sql`0`;
  const bodyMatches = usesFullTextSearch(query)
    ? sql`
    select revision.conversation_id as id, ${bodyScore}::real as score from conversation_search_chunks chunk
    join conversation_revisions revision on revision.id = chunk.revision_id
    where ${searchChunkPredicate(query, sql`chunk`)} ${ranked ? sql`group by revision.conversation_id` : sql``}`
    : sql`select id, score from (${indexedCjkMatches(query, ranked)}) indexed_hit`;
  // UNION also terminates on corrupt cyclic parent links. A root inherits
  // its strongest descendant's score without reading descendants per list row.
  return sql`with recursive direct_matches as (
      select source.id, (${titleScore})::real as score from conversations source where source.deleted_at is null
        and (source.title ilike ${literalContainsPattern(query)}
          or source.external_session_id ilike ${literalContainsPattern(query)})
      union
      ${bodyMatches}
    ), matched as (
      select source.id, source.user_id, source.provider, source.parent_external_session_id, hit.score
      from direct_matches hit join conversations source on source.id = hit.id where source.deleted_at is null
      union
      select parent.id, parent.user_id, parent.provider, parent.parent_external_session_id, matched.score
      from matched join conversations parent on parent.provider = matched.provider
        and parent.user_id is not distinct from matched.user_id
        and parent.external_session_id = matched.parent_external_session_id and parent.deleted_at is null
    ) select id,max(score) as score from matched group by id`;
}

export function conversationSearchFilter(query: string): SQL {
  return sql`exists (select 1 from (${conversationSearchHits(query, false)}) matching_tree where matching_tree.id = ${conversations.id})`;
}

/** Count and paginate the same materialized hit set in one snapshot/scan. */
export type ConversationCursor = { time: string; id: string; score: number };

export function conversationSearchPageQuery(
  filters: readonly (SQL | undefined)[],
  limit: number,
  offset: number,
  query = "",
  keyset = false,
  cursor?: ConversationCursor,
): SQL {
  const matches = query
    ? sql`join (${conversationSearchHits(query, true)}) hits on hits.id=conversations.id`
    : sql``;
  // Only materialize expensive ranked hits when count and page both need them.
  // Ordinary paging can seek in updated_at/id order without sorting wide rows.
  const boundary = !cursor ? sql`` : query
    ? sql`where (score,updated_at,id)<(${cursor.score}::real,${cursor.time}::timestamptz,${cursor.id}::uuid)`
    : sql`where (updated_at,id)<(${cursor.time}::timestamptz,${cursor.id}::uuid)`;
  return sql`with filtered as ${query && !keyset ? sql`materialized` : sql`not materialized`} (
    select conversations.id, conversations.updated_at, ${query ? sql`hits.score` : sql`0::real`} as score
    from conversations ${matches} where ${and(...filters)}
  ), window_ids as materialized (
    select id,score from filtered ${boundary}
    order by ${query ? sql`score desc,` : sql``} updated_at desc,id desc
    limit ${limit + (keyset ? 1 : 0)} ${keyset ? sql`` : sql`offset ${offset}`}
  ), page as (
    select c.id, c.provider, c.external_session_id as "externalSessionId", c.title, w.score,
      c.canonical_url as "canonicalUrl", c.updated_at as "updatedAt", to_char(c.updated_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "cursorTime",
      assignment.project_id as "projectId", project.name as "projectName",
      assignment.locked_by_user as "projectLocked", assignment.confidence as "projectConfidence",
      assignment.suggested_name as "suggestedProjectName"
    from window_ids w join conversations c on c.id=w.id
    left join conversation_projects assignment on assignment.conversation_id = c.id
    left join projects project on project.id = assignment.project_id
  ) select ${keyset ? sql`null::int` : sql`(select count(*)::int from filtered)`} as total,
    coalesce((select jsonb_agg(to_jsonb(page) order by score desc, "updatedAt" desc, id desc) from page), '[]'::jsonb) as rows`;
}

export function conversationPageSnippetsQuery(revisionIds: readonly string[], query: string): SQL {
  return sql`select target.conversation_id as "conversationId", target.id as "revisionId", hit.ordinal, hit.content
    from conversation_revisions target cross join lateral (
      select message.ordinal, matching_chunk.content from (
        ${matchingRevisionChunks(query, sql`target.id`)}
      ) matching_chunk join messages message on message.id = matching_chunk.message_id
    ) hit where target.id = any(${sql.param([...revisionIds])}::uuid[])`;
}

export function conversationTagsFilter(tagIds: readonly string[]): SQL {
  return matchingConversationTree(sql.join([...new Set(tagIds)].map(tagId => sql`exists (
    select 1 from conversation_tags tag_link
    where tag_link.conversation_id = source.id and tag_link.tag_id = ${tagId}
  )`), sql` and `));
}

/** Test the same current row the page displays, using its conversation index. */
export function currentConversationRevisionFilter(input: {
  completeness?: string | undefined;
  sourceDevice?: string | undefined;
  captureMode?: string | undefined;
  source?: string | undefined;
}): SQL | undefined {
  const filters: SQL[] = [];
  if (input.completeness) filters.push(sql`current_revision.completeness = ${input.completeness}`);
  if (input.captureMode) filters.push(sql`current_revision.capture_mode = ${input.captureMode}`);
  if (input.source === "historical_import") filters.push(sql`current_revision.capture_mode = 'import'`);
  if (input.sourceDevice) filters.push(sql`current_revision.source_device_key = ${sourceDeviceQueryKey(input.sourceDevice)}`);
  if (!filters.length) return undefined;
  return sql`exists (
    select 1 from lateral (
      select revision.completeness, revision.capture_mode,
        case when device.name is not null then
          'name:' || lower(btrim(regexp_replace(normalize(device.name, NFKC), '[[:space:]]+', ' ', 'g')))
          when revision.trigger_reason = 'historical_import' or revision.adapter_version = 'chat-memo-text-v1'
            then 'historical_import' else 'unrecorded' end as source_device_key
      from conversation_summaries summary
      join conversation_revisions revision on revision.id = summary.revision_id
      left join devices device on device.id = revision.source_device_id
      where summary.conversation_id = ${conversations.id}
    ) current_revision where ${sql.join(filters, sql` and `)}
  )`;
}

export function currentRevisionId(conversationId: string | SQL) {
  return sql`(select s.revision_id from conversation_summaries s where s.conversation_id=${conversationId})`;
}
