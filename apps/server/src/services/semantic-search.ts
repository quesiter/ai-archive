import { createHash, randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { config } from "../config.js";
import { db } from "../db.js";
import { currentSearchChunks, searchHeads } from "./search-corpus.js";
import { embedTexts } from "./llm.js";
import { loadEnabledCustomRedactionRules, redactForCloud } from "./redaction.js";
import { getSetting } from "./settings.js";

/** The optional schema keeps migrations usable on stock PostgreSQL. */
export async function provisionSemanticSearch() {
  await db.execute(sql`do $$ begin
    if not exists(select 1 from pg_available_extensions where name='vector') then return; end if;
    begin
      create extension if not exists vector;
    exception when insufficient_privilege then
      raise notice 'An administrator can enable semantic search with CREATE EXTENSION vector';
      return;
    end;
    create schema if not exists archive_semantic;
    create table if not exists archive_semantic.embeddings (
      chunk_id uuid primary key references public.conversation_search_chunks(id) on delete cascade,
      model text not null, embedding vector not null
    );
    create table if not exists archive_semantic.index_state (
      singleton boolean primary key default true check(singleton),
      owner uuid, expires_at timestamptz, failure_model text, failed_at timestamptz
    );
    alter table archive_semantic.index_state add column if not exists pending_model text;
    create index if not exists embeddings_model_idx on archive_semantic.embeddings(model);
    if exists(select from pg_am where amname='hnsw') then
      create index if not exists embeddings_1536_idx on archive_semantic.embeddings using hnsw
        ((embedding::vector(1536)) vector_cosine_ops) where vector_dims(embedding)=1536;
    end if;
  end $$`);
}

type EmbeddingSettings = { model: string; key: string };
async function embeddingSettings(): Promise<EmbeddingSettings | { notice: string }> {
  const model = ((await getSetting("search.embeddingModel")) ?? config.EMBEDDING_MODEL)?.trim();
  if (!model) return { notice: "尚未配置向量模型，本次使用全文检索。" };
  const [row] = await db.execute<{ ready: boolean }>(sql`
    select to_regclass('archive_semantic.index_state') is not null as ready`);
  if (!row?.ready) return { notice: "此数据库尚未启用 pgvector，本次使用全文检索。" };
  const endpoint = await getSetting("llm.baseUrl");
  if (!endpoint) return { notice: "尚未配置模型服务地址，本次使用全文检索。" };
  return { model, key: createHash("sha256").update(JSON.stringify([endpoint, model])).digest("hex") };
}

// A renewable lease coordinates workers without holding a DB transaction or a capture lock
// while waiting for the model. An expired worker cannot overwrite its successor's results.
export async function indexPendingEmbeddings() {
  const settings = await embeddingSettings();
  if ("notice" in settings) return;
  const owner = randomUUID();
  const [lease] = await db.execute(sql`
    insert into archive_semantic.index_state(singleton,owner,expires_at)
    values(true,${owner},now()+interval '5 minutes')
    on conflict(singleton) do update set owner=excluded.owner,expires_at=excluded.expires_at
      where index_state.owner is null or index_state.expires_at <= now()
    returning owner`);
  if (!lease) return;
  const renew = setInterval(() => {
    void db.execute(sql`update archive_semantic.index_state set expires_at=now()+interval '5 minutes'
      where owner=${owner}`).catch(() => { /* The ownership check below still guards the commit. */ });
  }, 60_000);
  renew.unref();
  try {
    const pending = await db.execute<{ id: string; content: string; digest: string }>(sql`
      with recursive ${searchHeads()}
      select k.id,k.content,md5(k.content) as digest from ${currentSearchChunks}
      where not exists(select from archive_semantic.embeddings e
        where e.chunk_id=k.id and e.model=${settings.key})
      order by k.id limit 65`);
    const rows = pending.slice(0,64);
    if (!rows.length) {
      await db.execute(sql`update archive_semantic.index_state set failed_at=null,failure_model=null,pending_model=null
        where owner=${owner}`);
      return;
    }
    const rules = await loadEnabledCustomRedactionRules();
    const texts = await Promise.all(rows.map(async row => (await redactForCloud(row.content, rules)).text));
    const vectors = await embedTexts(settings.model, texts, "batch");
    const values = rows.map((row, i) => sql`(${row.id}::uuid,${row.digest}::text,${JSON.stringify(vectors[i])}::vector)`);
    await db.transaction(async tx => {
      const [stillOwner] = await tx.execute(sql`select from archive_semantic.index_state where owner=${owner} for update`);
      if (!stillOwner) return;
      await tx.execute(sql`with live as materialized (
        select k.id,v.embedding from (values ${sql.join(values, sql`,`)}) v(id,digest,embedding)
        join conversation_search_chunks k on k.id=v.id and md5(k.content)=v.digest
        join conversation_revisions r on r.id=k.revision_id join conversations c on c.id=r.conversation_id
        where c.deleted_at is null order by k.id for key share of k
      ) insert into archive_semantic.embeddings(chunk_id,model,embedding)
        select id,${settings.key},embedding from live
        on conflict(chunk_id) do update set model=excluded.model,embedding=excluded.embedding`);
      await tx.execute(sql`update archive_semantic.index_state set failed_at=null,failure_model=null,
        pending_model=${pending.length > rows.length ? settings.key : null} where owner=${owner}`);
    });
  } catch (error) {
    await db.execute(sql`update archive_semantic.index_state set failed_at=now(),failure_model=${settings.key} where owner=${owner}`);
    throw error;
  } finally {
    clearInterval(renew);
    await db.execute(sql`update archive_semantic.index_state set owner=null,expires_at=null where owner=${owner}`);
  }
}

export async function semanticCandidates(query: string, limit: number, roleScope: SQL): Promise<{ neighbors?: SQL; notice?: string }> {
  const settings = await embeddingSettings();
  if ("notice" in settings) return settings;
  const [state] = await db.execute<{ indexed: boolean; failed: boolean; pending: boolean }>(sql`select
    exists(select from archive_semantic.embeddings where model=${settings.key}) as indexed,
    exists(select from archive_semantic.index_state where failure_model=${settings.key}) as failed,
    exists(select from archive_semantic.index_state where pending_model=${settings.key}) as pending`);
  if (!state?.indexed) return { notice: state?.failed
    ? "生成向量失败，请检查模型配置。本次使用全文检索。"
    : "当前模型的向量索引尚未就绪，本次使用全文检索。" };
  const safeQuery = (await redactForCloud(query)).text;
  let vector: number[];
  try {
    [vector] = await embedTexts(settings.model, [safeQuery], "interactive") as [number[]];
  } catch {
    return { notice: "向量模型暂时不可用，本次使用全文检索。" };
  }
  const [dimensions] = await db.execute<{ found: boolean }>(sql`select exists(select from archive_semantic.embeddings
    where model=${settings.key} and vector_dims(embedding)=${vector.length}) as found`);
  if (!dimensions?.found) return { notice: "模型的向量维度与索引不同，请重建检索。本次使用全文检索。" };
  const distance = vector.length === 1536
    ? sql`e.embedding::vector(1536) <=> ${JSON.stringify(vector)}::vector(1536)`
    : sql`e.embedding <=> ${JSON.stringify(vector)}::vector`;
  return {
    neighbors: sql`select k.id,1-(${distance}) as similarity
      from ${currentSearchChunks} join archive_semantic.embeddings e on e.chunk_id=k.id
      where e.model=${settings.key} and vector_dims(e.embedding)=${vector.length} and ${roleScope}
      order by ${distance} limit ${limit}`,
    ...(state.failed ? { notice: "部分归档的向量生成失败，已建立索引的内容仍参与混合检索。" }
      : state.pending ? { notice: "正在分批建立向量索引，已完成的消息参与混合检索。" } : {}),
  };
}
