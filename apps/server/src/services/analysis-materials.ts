import { sql } from "drizzle-orm";
import { db } from "../db.js";

type MaterialRow = {
  conversationId: string;
  userId: string | null;
  revisionId: string;
  provider: string;
  title: string;
  parentExternalSessionId: string | null;
  capturedAt: string;
  archiveUpdatedAt: string;
  projectId: string | null;
  projectName: string;
  tags: string[];
  recentRequests: string[];
  samples: { role: "user" | "assistant"; ordinal: number; content: string }[];
};

/** Bound the text crossing the database boundary, including an individual very long segment.
 * Legacy deltas are resolved by nearest ordinal in the same SQL snapshot as the chosen metadata. */
export async function loadAnalysisMaterials(
  ids: string[],
  budget: number,
  windowEnd?: Date,
  forClassification = false,
) {
  const observedAt = new Date();
  if (!ids.length) return [];
  const head = Math.ceil(budget * 0.7),
    tail = budget - head;
  const cleaned = forClassification
    ? sql`case when k.content like '%<%' then
    regexp_replace(regexp_replace(k.content,${String.raw`(^|\n)#[[:blank:]]*AGENTS\.md instructions for[^\n]*\n[[:space:]]*<INSTRUCTIONS>.*?</INSTRUCTIONS>[[:space:]]*`},'','gis'),
      ${String.raw`<(environment_context|recommended_plugins|app-context|skills_instructions|permissions instructions|collaboration_mode|multi_agent_mode|apps_instructions|plugins_instructions|external_codex_apps_open_page|in-app-browser-context)([[:space:]][^>]*)?>.*?</\1[[:space:]]*>`},'','gis')
    else k.content end`
    : sql`k.content`;
  const rows = await db.execute<MaterialRow>(sql`with recursive selected as materialized (
    select c.id,c.user_id,c.provider,c.external_session_id,c.parent_external_session_id,s.revision_id,r.captured_at,
      coalesce(case when r.metadata_captured then r.captured_title else c.title end,c.provider||':'||c.external_session_id) title,
      greatest(r.captured_at,(select max(cr.created_at) from capture_runs cr
        where cr.provider=c.provider and cr.external_session_id=c.external_session_id and cr.status in ('complete','partial')
        and (cr.receipt->>'conversationId'=c.id::text or (cr.receipt->>'conversationId' is null
          and (c.user_id is null and cr.device_id is null or exists(select 1 from devices d where d.id=cr.device_id and d.user_id is not distinct from c.user_id))))
        and coalesce(cr.receipt->>'unchanged','false')<>'true')) archive_updated_at
    from conversations c join conversation_summaries s on s.conversation_id=c.id join conversation_revisions r on r.id=s.revision_id
    where c.id=any(${sql.param(ids)}::uuid[]) and c.deleted_at is null
  ), chain as (
    select s.id as cid,r.id,r.base_revision_id,r.storage_kind,0 as depth,array[r.id] as path from selected s join conversation_revisions r on r.id=s.revision_id
    union all select ch.cid,b.id,b.base_revision_id,b.storage_kind,ch.depth+1,ch.path||b.id from chain ch
    join conversation_revisions b on b.id=ch.base_revision_id and b.conversation_id=ch.cid where ch.storage_kind='delta' and not b.id=any(ch.path)
  ), physical as (
    select distinct on (ch.cid,m.ordinal) ch.cid,m.ordinal,m.role,m.id,m.created_at from chain ch
      join messages m on m.revision_id=ch.id order by ch.cid,m.ordinal,ch.depth
  ), positions as (
    select m.cid,m.role,m.ordinal,k.id,k.ordinal as pos,
      row_number() over(partition by m.cid order by m.ordinal,k.ordinal) as seq,
      count(*) over(partition by m.cid) as segments,
      row_number() over(partition by m.cid,m.ordinal order by k.ordinal) as part
    from physical m join message_segments k on k.message_id=m.id
    where m.role in ('user','assistant') and k.type not in ('reasoning','tool_status')
      ${windowEnd ? sql`and m.created_at<=${windowEnd.toISOString()}` : sql``}
  ), edges as materialized (
    -- Each segment accounts for at least one separator. The middle cannot fit
    -- in either excerpt, so never detoast or redact its body just to measure it.
    select * from positions where seq<=${head} or seq>segments-${tail}
  ), sizes as (
    select e.cid,e.role,e.ordinal,e.id,e.pos,
      1+length(${cleaned})+coalesce(length(k.href)+3,0)
        + case when e.part=1 then 18+length(e.role)+length(e.ordinal::text) else 0 end as n
    from edges e join message_segments k on k.id=e.id
  ), spans as (
    select sizes.*, sum(n) over(partition by cid order by ordinal,pos) as stop,
      sum(n) over(partition by cid) as total from sizes
  ), excerpts as (
    select b.cid,b.role,b.ordinal,b.pos,
      case when b.total <= ${budget} then t.body
        else concat_ws(E'\n…\n',
          case when b.stop-b.n < ${head} then left(t.body,(${head}-b.stop+b.n)::int) end,
          case when b.stop>b.total-${tail} then right(t.body,(b.stop-b.total+${tail})::int) end)
      end as content
    from spans b join message_segments k on k.id=b.id
    cross join lateral (select (${cleaned})||coalesce(' ('||k.href||')','') as body) t
    where b.stop-b.n<${head} or b.stop>b.total-${tail}
  ), body as (
    select cid,ordinal,role,string_agg(content,E'\n' order by pos) as content from excerpts group by cid,ordinal,role
  )
  select s.id as "conversationId",s.user_id as "userId",s.revision_id as "revisionId",s.provider,s.title,
    s.parent_external_session_id as "parentExternalSessionId",s.captured_at as "capturedAt",s.archive_updated_at as "archiveUpdatedAt",
    p.id as "projectId",coalesce(p.name,'未归类') as "projectName",
    array(select t.name from conversation_tags ct join tags t on t.id=ct.tag_id
      where ct.conversation_id=s.id and t.user_id is not distinct from s.user_id order by t.name) as tags,
    ${
      forClassification
        ? sql`array(select left(string_agg(part.body,E'\n' order by part.pos),2000)
      from (select m.id,m.ordinal from physical m where m.cid=s.id and m.role='user'
        and exists(select 1 from message_segments k where k.message_id=m.id and k.type not in ('reasoning','tool_status') and btrim(${cleaned})<>'')
        order by m.ordinal desc limit 2) recent
      cross join lateral (select k.ordinal as pos,left(${cleaned},2000) as body from message_segments k
        where k.message_id=recent.id and k.type not in ('reasoning','tool_status') order by k.ordinal limit 64) part
      group by recent.ordinal order by recent.ordinal)`
        : sql`array[]::text[]`
    } as "recentRequests",
    coalesce((select jsonb_agg(jsonb_build_object('role',b.role,'ordinal',b.ordinal,'content',b.content)
      order by b.ordinal) from body b where b.cid=s.id),'[]'::jsonb) as samples
  from selected s left join conversation_projects a on a.conversation_id=s.id
  left join projects p on p.id=a.project_id and p.user_id is not distinct from s.user_id`);
  return rows.map(({ samples, capturedAt, archiveUpdatedAt, ...meta }) => ({
    ...meta,
    observedAt,
    capturedAt: new Date(capturedAt),
    archiveUpdatedAt: new Date(archiveUpdatedAt),
    classificationMessages: samples,
    text: samples
      .filter((m) => m.content)
      .map((m) => `[message:${m.ordinal} role:${m.role}]\n${m.content}`)
      .join("\n\n"),
  }));
}
