import { sql, type SQL } from "drizzle-orm";
import { db } from "../db.js";
import { searchExcerpt } from "./conversation-search.js";
import { literalContainsPattern } from "./search-pattern.js";
import { currentSearchChunks, searchHeads } from "./search-corpus.js";
import { semanticCandidates } from "./semantic-search.js";

type SearchInput = {
  q: string; limit: number; offset: number; mode: "keyword" | "hybrid";
  userId?: string | undefined; conversationId?: string | undefined; projectId?: string | undefined; role?: string | undefined;
  hideTools?: boolean;
};
type Hit = {
  conversationId: string; title: string; provider: string; revisionId: string;
  messageId: string; messageOrdinal: number; displayOrdinal: number; role: string;
  presentationOrdinal: number | null; evidenceOffset: number | null; source: "transcript" | "evidence";
  content: string; score: number;
};
type Retrieval = { mode: "hybrid" | "keyword"; notice?: string };

const wordSegmenter = new Intl.Segmenter("zh", { granularity: "word" });
const questionWords = new Set(["what","when","where","how","was","were","is","are","did","do","does","which","the",
  "and","in","of","on","to","for","my","our","we","you","me","an","at","that","this","can","could","would","with",
  "什么","怎么","哪些","为什么","如何","何时","我们","请问","一个","关于","可以","是否","归档","聊天","提到"]);
function words(query: string) {
  const tokens = [...wordSegmenter.segment(query.toLowerCase())].filter(part => part.isWordLike)
    .map(part => part.segment).filter(word => word.length > 1 && !questionWords.has(word));
  return [...new Set(tokens)].slice(0, 12);
}

const variantBody = sql`(select string_agg(part->>'content',chr(10) order by position)
  from jsonb_array_elements(v.body->'segments') with ordinality pieces(part,position))`;
const physicalBody = sql`(select string_agg(s.content,chr(10) order by s.ordinal)
  from message_segments s where s.message_id=m.id)`;

// Apply the reader's filter before pagination, including after resolving a reviewed
// message's actual role. Otherwise a long tool run can consume entire pages.
function roleFilter(input: SearchInput, role: SQL) {
  if (input.role) return sql`${role}=${input.role}`;
  return input.hideTools ? sql`${role} not in ('tool','system')` : sql`true`;
}

async function outline(input: SearchInput) {
  const rows = await db.execute<Hit>(sql`with recursive ${searchHeads(input.conversationId, input.userId, input.projectId)}, physical as (
    select distinct on (m.ordinal) m.id,m.ordinal,m.role from (
      select h.head_id as id,0 as depth from heads h where h.storage_kind<>'delta'
      union all select l.id,l.depth from legacy l
    ) chain join messages m on m.revision_id=chain.id order by m.ordinal,chain.depth
  ), entries as (
    select h.*,m.id as physical_id,m.role,m.ordinal as ordinal,m.ordinal as anchor,null::int as variant_index
    from heads h cross join physical m where not h.reviewed
    union all
    select h.*,m.id,coalesce(r.merge_evidence->'variants'->p.variant_index->>'role',m.role),
      p.ordinal,coalesce(p.stored_ordinal,p.ordinal),p.variant_index
    from heads h join conversation_revision_presentation p on p.revision_id=h.head_id
    join conversation_revisions r on r.id=h.head_id left join physical m on m.ordinal=p.stored_ordinal
    where h.reviewed
  ), page as (
    select * from entries where ${roleFilter(input, sql`role`)}
    order by ordinal limit ${input.limit + 1} offset ${input.offset}
  )
  select p.cid as "conversationId",p.title,p.provider,p.head_id as "revisionId",
    coalesce(p.physical_id::text,p.head_id||':review:'||p.ordinal) as "messageId",
    p.anchor as "messageOrdinal",p.ordinal as "displayOrdinal",p.role,
    case when p.reviewed then p.ordinal end as "presentationOrdinal",null::int as "evidenceOffset",
    'transcript' as source,0 as score,coalesce(case when p.variant_index is null then (
      select left(s.content,160) from message_segments s where s.message_id=p.physical_id and s.content<>''
      order by s.ordinal limit 1) else (
      select left(part->>'content',160) from jsonb_array_elements(r.merge_evidence->'variants'->p.variant_index->'segments')
      with ordinality parts(part,n) where part->>'content'<>'' order by n limit 1) end,'') as content
  from page p join conversation_revisions r on r.id=p.head_id order by p.ordinal`);
  return formatPage(rows, input, { mode: "keyword" }, []);
}

function matchText(content: SQL, vector: SQL, query: string, terms: string[]) {
  const literal = sql`${content} ilike ${literalContainsPattern(query)}`;
  const tsquery = sql`websearch_to_tsquery('simple',${query})`;
  const options = terms.map(term => sql`${content} ilike ${literalContainsPattern(term)}`);
  const match = sql`(${sql.join([literal,sql`${vector} @@ ${tsquery}`,...options],sql` or `)})`;
  const counts = [literal,...options].map(condition => sql`case when ${condition} then 1 else 0 end`);
  const strength = sql`ts_rank_cd(${vector},${tsquery},32) + ${sql.join(counts,sql` + `)}`;
  return { match, strength };
}

function formatPage(rows: Hit[], input: SearchInput, retrieval: Retrieval, terms: string[]) {
  const items = rows.slice(0,input.limit).map(({ content, ...row }) => {
    const lower = content.toLowerCase();
    const anchor = [input.q,...terms].find(term => term && lower.includes(term.toLowerCase()));
    return { ...row, score: Number(row.score), excerpt: anchor ? searchExcerpt(content,anchor) : content.slice(0,160),
      // Long evidence stays internal. Both the preview and the model read the same verified source.
      passage: content };
  });
  return { items, hasMore: rows.length > input.limit, retrieval, highlightTerms: [...new Set([input.q,...terms].filter(Boolean))] };
}

export async function searchMessages(input: SearchInput, forAnswer = false) {
  if (!input.q) return outline(input);
  const terms = words(input.q);
  const relaxed = forAnswer ? terms.filter(term => term !== input.q.toLowerCase()) : [];
  const lexical = matchText(sql`k.content`,sql`k.search_vector`,input.q,relaxed);
  const actual = matchText(sql`a.content`,sql`to_tsvector('simple',a.content)`,input.q,relaxed);
  const scopeFilter = input.role || input.hideTools ? sql`(${roleFilter(input, sql`m.role`)} or h.reviewed or exists (
    select from conversation_revision_observations o where o.revision_id=h.head_id))` : sql`true`;
  const semantic = input.mode === "hybrid"
    ? await semanticCandidates(input.q, Math.min(2000, Math.max(120,(input.offset + input.limit + 1) * 3)), scopeFilter)
    : undefined;
  const neighbors = semantic?.neighbors;
  const retrieval: Retrieval = { mode: neighbors ? "hybrid" : "keyword", ...(semantic?.notice ? { notice: semantic.notice } : {}) };
  // Short Chinese terms have no trigrams. Use the capture-time term buckets for an indexed
  // prefilter while allowing pre-backfill archives to be searched directly.
  const shortCjk = !forAnswer && /^[\p{Script=Han}]{1,2}$/u.test(input.q);
  const candidateFilter = shortCjk ? sql`and (not exists(select from conversation_search_documents d
    where d.conversation_id=h.cid and d.terms_ready) or exists(select from conversation_search_term_buckets b
    where b.conversation_id=h.cid and b.terms @> array[${input.q}]::text[]))` : sql``;
  const references = sql`select p.revision_id,p.ordinal,p.stored_ordinal,p.variant_index,null::int as evidence_offset
      from matched_heads h join conversation_revision_presentation p on p.revision_id=h.head_id
    union all
    select o.revision_id,o.ordinal,o.stored_ordinal,o.variant_index,
      (row_number() over(partition by o.revision_id order by
        case o.category when 'inactive' then 0 when 'resolved' then 1 else 2 end,o.ordinal)-1)::int
      from matched_heads h join conversation_revision_observations o on o.revision_id=h.head_id`;
  const rows = await db.execute<Hit>(sql`with recursive ${searchHeads(input.conversationId, input.userId, input.projectId)}, lexical as (
      select k.id,${lexical.strength} as strength from ${currentSearchChunks} where ${scopeFilter} and ${lexical.match} ${candidateFilter}
    ), scores as (
      ${neighbors ? sql`select id,sum(weight)::float8 as score,bool_or(is_vector) as is_vector from (
        select id,1.0/(60+rank() over(order by strength desc)) as weight,false as is_vector from lexical
        union all select id,1.0/(60+rank() over(order by similarity desc)),true from (${neighbors}) n where similarity>0
      ) lanes group by id` : sql`select id,strength as score,false as is_vector from lexical`}
    ), scored as (
      select h.*,m.id as physical_id,m.ordinal,m.external_message_id,m.role,k.content,k.chunk_index,s.score,s.is_vector,
        h.reviewed or exists(select from conversation_revision_observations o where o.revision_id=h.head_id) as has_evidence
      from scores s join conversation_search_chunks k on k.id=s.id join messages m on m.id=k.message_id
      join conversation_revisions r on r.id=k.revision_id join heads h on h.cid=r.conversation_id
    ), matched_heads as (
      select distinct head_id from scored where has_evidence
    ), refs as materialized (${references}), sources as (
      select sr.cid,sr.title,sr.provider,sr.head_id,sr.physical_id::text as mid,sr.ordinal as anchor,sr.ordinal as display,
        sr.role,null::int as presentation,null::int as evidence,sr.content,sr.score,sr.chunk_index
      from scored sr where not sr.has_evidence
      union all
      select sr.cid,sr.title,sr.provider,sr.head_id,
        case when ref.evidence_offset is not null then sr.head_id||':evidence:'||ref.evidence_offset
          when ref.variant_index is not null then sr.head_id||':review:'||ref.ordinal else sr.physical_id::text end,
        coalesce(ref.stored_ordinal,(v.body->>'ordinal')::int,ref.ordinal),
        case when ref.evidence_offset is null then ref.ordinal else coalesce(ref.stored_ordinal,(v.body->>'ordinal')::int,ref.ordinal) end,
        coalesce(v.body->>'role',m.role),
        case when ref.evidence_offset is null and sr.reviewed then ref.ordinal end,ref.evidence_offset,
        case when strpos(a.content,sr.content)>0 then sr.content else substring(a.content from greatest(1,
          coalesce((select min(nullif(strpos(lower(a.content),lower(word)),0))
            from unnest(${sql.param([input.q,...terms])}::text[]) word),1)-250) for 2000) end,
        sr.score,sr.chunk_index
      from scored sr join conversation_revisions r on r.id=sr.head_id join messages m on m.id=sr.physical_id
      cross join lateral (
        select ref.ordinal,ref.stored_ordinal,ref.variant_index,ref.evidence_offset from refs ref
        where ref.revision_id=sr.head_id and (ref.stored_ordinal=sr.ordinal or ref.variant_index is not null)
        union all select sr.ordinal,sr.ordinal,null::int,null::int where not sr.reviewed
      ) ref
      cross join lateral (select r.merge_evidence->'variants'->ref.variant_index as body) v
      cross join lateral (select case when ref.variant_index is null then ${physicalBody} else ${variantBody} end as content) a
      where sr.has_evidence and (
        (ref.variant_index is null and ref.stored_ordinal=sr.ordinal) or
        (ref.variant_index is not null and (ref.stored_ordinal=sr.ordinal or sr.ordinal=0 or v.body->>'externalMessageId'=sr.external_message_id))
      ) and (${actual.match} or (sr.is_vector and strpos(a.content,sr.content)>0))
    ), hits as (
      select distinct on (cid,mid) * from sources
      where ${roleFilter(input, sql`role`)}
      order by cid,mid,score desc,chunk_index
    )
    select cid as "conversationId",title,provider,head_id as "revisionId",mid as "messageId",anchor as "messageOrdinal",
      display as "displayOrdinal",role,presentation as "presentationOrdinal",evidence as "evidenceOffset",
      case when evidence is null then 'transcript' else 'evidence' end as source,content,score
    from hits order by score desc,cid,display,evidence nulls first,mid limit ${input.limit+1} offset ${input.offset}`);
  return formatPage(rows, input, retrieval, terms);
}
