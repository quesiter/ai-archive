import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { vector } from "@electric-sql/pglite-pgvector";
import { drizzle } from "drizzle-orm/pglite";
import { eq } from "drizzle-orm";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { CaptureMessage, CaptureSnapshotV1 } from "@chatarchive/contracts";
import * as schema from "../src/schema.js";
import { archiveSearchRoutes } from "../src/routes/search.js";
import { ingestCapture, writeAccumulatedRevision } from "../src/services/capture.js";
import { sourceReviewBodyHash } from "../src/services/source-review.js";
import { loadCurrentConversationPage, loadConversationEvidencePage } from "../src/services/conversation-page.js";
import { indexPendingEmbeddings, provisionSemanticSearch } from "../src/services/semantic-search.js";
import { setSetting } from "../src/services/settings.js";

const state = vi.hoisted(() => ({ database: undefined as any, embed: vi.fn(), complete: vi.fn() }));
vi.mock("../src/db.js", () => ({ db: new Proxy({}, { get: (_,key) => state.database[key] }) }));
vi.mock("../src/http.js", () => ({ requireWebUser: async () => true }));
vi.mock("../src/services/llm.js", () => ({ embedTexts: state.embed, completeStructured: state.complete }));

const pg = new PGlite({ extensions: { pgcrypto, pg_trgm, vector } });
const app = Fastify();
function adapter(database: any): any {
  return new Proxy(database,{ get(target,key) {
    if (key === "execute") return async (statement: unknown) => (await target.execute(statement)).rows;
    if (key === "transaction") return (fn: (tx: any) => unknown, config: unknown) =>
      target.transaction((tx: any) => fn(adapter(tx)),config);
    const value = target[key];
    return typeof value === "function" ? value.bind(target) : value;
  } });
}
function snapshot(bodies: string[]): CaptureSnapshotV1 {
  const sessionId = randomUUID();
  return { schemaVersion: 1, provider: "chatgpt", sessionId, branchFingerprint: "main-branch", title: "Search fixture",
    canonicalUrl: `https://chatgpt.com/c/${sessionId}`, adapterVersion: "test", captureMode: "full",
    capturedAt: "2026-11-01T00:00:00Z", completeness: { status: "complete", topReached: true, bottomReached: true, stable: true },
    messages: bodies.map((content, ordinal) => ({ ordinal, role: ordinal % 2 ? "assistant" : "user", externalMessageId: `m${ordinal}`,
      segments: [{ type: "text", content }] })) };
}
async function search(query: Record<string,string>) {
  const response = await app.inject(`/api/v1/search/messages?${new URLSearchParams(query)}`);
  expect(response.statusCode,response.body).toBe(200);
  return response.json();
}

beforeAll(async () => {
  const journal = JSON.parse(await readFile(new URL("../migrations/meta/_journal.json",import.meta.url),"utf8"));
  for (const entry of journal.entries) await pg.exec(await readFile(new URL(`../migrations/${entry.tag}.sql`,import.meta.url),"utf8"));
  state.database = adapter(drizzle(pg,{ schema }));
  await archiveSearchRoutes(app);
},30_000);
afterAll(async () => { await app.close(); await pg.close(); });

describe("matched messages, pgvector and grounded answers", () => {
  it("filters tools before slicing outline and search pages and keeps original anchors", async () => {
    const source = snapshot(Array.from({ length: 35 }, () => "dialoguepage"));
    for (const message of source.messages.slice(0, 33)) message.role = message.ordinal % 2 ? "system" : "tool";
    const { conversationId } = await ingestCapture(source, null);
    for (const q of ["", "dialoguepage"]) {
      const input = { conversationId, q, limit: "1", hideTools: "1" };
      expect(await search(input)).toMatchObject({ items: [{ messageOrdinal: 33 }], hasMore: true });
      expect(await search({ ...input, offset: "1" })).toMatchObject({ items: [{ messageOrdinal: 34 }], hasMore: false });
      expect(await search({ conversationId, q, limit: "1" })).toMatchObject({ items: [{ messageOrdinal: 0 }], hasMore: true });
    }
    await state.database.delete(schema.conversations).where(eq(schema.conversations.id, conversationId));
  });

  it("uses an explicit lexical fallback before configuration, installation, and initial indexing", async () => {
    const { conversationId } = await ingestCapture(snapshot(["目标词 中文搜索","提取不同中文搜索位置"]),null);
    const input = { q: "中文", conversationId, mode: "hybrid", limit: "1" };
    expect(await search(input)).toMatchObject({ hasMore:true,retrieval:{mode:"keyword",notice:expect.stringContaining("配置向量模型")},
      items:[{conversationId,source:"transcript",excerpt:expect.stringContaining("中文")}] });
    await setSetting("search.embeddingModel","fixture");
    expect((await search(input)).retrieval.notice).toContain("pgvector");
    await provisionSemanticSearch();
    await provisionSemanticSearch();
    await setSetting("llm.baseUrl","https://example.com/v1");
    expect((await search(input)).retrieval.notice).toContain("尚未就绪");
    const first = (await search(input)).items[0].messageId;
    expect((await search({...input,offset:"1"})).items[0].messageId).not.toBe(first);
    await state.database.delete(schema.conversations).where(eq(schema.conversations.id,conversationId));
  });

  it("matches the reviewed replacement separately from inactive and resolved originals, with exact deep links", async () => {
    const source = snapshot(["retained","old discarded","original answer"]);
    const receipt = await ingestCapture(source,null);
    const [revision] = await state.database.select().from(schema.conversationRevisions).where(eq(schema.conversationRevisions.id,receipt.revisionId));
    const replacement = { ...source.messages[2]!,segments:[{ type:"text" as const, content:"reviewed replacement" }] };
    const selected = [replacement,source.messages[0]!];
    const ref = (m: CaptureMessage) => ({messageId:m.externalMessageId!,bodyHash:sourceReviewBodyHash(m)});
    const evidence: schema.MergeEvidence = { variants:[replacement],warnings:[],sourceReview:{
      version:1,source:"chatgpt_source_ui",contentComplete:true,captureComplete:true,sessionId:source.sessionId,
      verifiedAt:"2026-11-02T00:00:00Z",sourceUrl:source.canonicalUrl!,currentMessageIds:selected.map(m=>m.externalMessageId!),
      inactiveMessages:[{messageId:"m1",replacedByMessageId:"m2"}],selectedBodies:selected.map(ref),
      reviewedBodies:[source.messages[1]!,source.messages[2]!].map(message=>({...ref(message),kind:"source_text"})),
    } };
    await state.database.transaction((tx: any)=>writeAccumulatedRevision(tx,{conversationId:receipt.conversationId,snapshot:source,
      existing:revision,mergeEvidence:evidence,deviceId:null,replaceBody:true}));
    const query = { conversationId:receipt.conversationId };
    const outline = await search({...query,q:"",role:"user"});
    expect(outline.items.map((row: any)=>row.excerpt)).toEqual(["reviewed replacement","retained"]);
    const active = (await search({...query,q:"replacement"})).items;
    expect(active).toMatchObject([{source:"transcript",presentationOrdinal:0,messageOrdinal:2,excerpt:"reviewed replacement"}]);
    const page = await loadCurrentConversationPage(query.conversationId,{messageLimit:1,messageOffset:0,presentationOrdinal:active[0].presentationOrdinal});
    expect(page?.messages[0]?.segments[0]?.content).toBe("reviewed replacement");
    const older = (await search({...query,q:"original"})).items;
    expect(older).toMatchObject([{source:"evidence",evidenceOffset:expect.any(Number),excerpt:"original answer"}]);
    const history = await loadConversationEvidencePage(query.conversationId,{limit:1,offset:older[0].evidenceOffset});
    expect(history.items[0]?.message.segments[0]?.content).toBe("original answer");
    const removed = (await search({...query,q:"discarded"})).items;
    expect(removed[0].source).toBe("evidence");
    await state.database.delete(schema.conversations).where(eq(schema.conversations.id,query.conversationId));
  });

  it("resolves inherited delta messages and excludes superseded rows, unrelated snapshots, and trash", async () => {
    const {conversationId,revisionId} = await ingestCapture(snapshot(["inherited-message","superseded-message"]),null);
    const db=state.database;
    const [base]=await db.select().from(schema.conversationRevisions).where(eq(schema.conversationRevisions.id,revisionId));
    await db.update(schema.conversationRevisions).set({isAccumulated:false}).where(eq(schema.conversationRevisions.id,revisionId));
    const head=randomUUID();
    await db.insert(schema.conversationRevisions).values({...base,id:head,isAccumulated:false,capturedAt:new Date("2026-11-02"),
      snapshotHash:head,revisionIdentityHash:head,baseRevisionId:base.id,storageKind:"delta",baseMessageCount:1,messageCount:2});
    const [message]=await db.insert(schema.messages).values({revisionId:head,ordinal:1,role:"assistant"}).returning();
    await db.insert(schema.messageSegments).values({messageId:message.id,ordinal:0,type:"text",content:"newer-message"});
    await db.insert(schema.conversationSearchChunks).values({revisionId:head,messageId:message.id,chunkIndex:0,content:"newer-message"});
    expect((await search({conversationId,q:"inherited-message"})).items).toMatchObject([{revisionId:head,messageOrdinal:0}]);
    expect((await search({conversationId,q:"superseded-message"})).items).toEqual([]);
    expect((await search({conversationId,q:"",role:"assistant"})).items).toMatchObject([{revisionId:head,excerpt:"newer-message"}]);
    await db.update(schema.conversations).set({deletedAt:new Date()}).where(eq(schema.conversations.id,conversationId));
    expect((await search({q:"inherited-message"})).items).toEqual([]);
    await db.delete(schema.conversations).where(eq(schema.conversations.id,conversationId));
  });

  it("indexes each batch once and uses cosine distance, reciprocal rank fusion and genuine mixed dimensions", async () => {
    await provisionSemanticSearch();
    await setSetting("search.embeddingModel","fixture");
    await setSetting("llm.baseUrl","https://example.com/v1");
    const {conversationId} = await ingestCapture(snapshot(["一个梨和一个苹果","a purple violin"]),null);
    let started!: () => void;
    const indexing = new Promise<void>(resolve=>{started=resolve;});
    let release!: () => void;
    const gate = new Promise<void>(resolve=>{release=resolve;});
    const embeddings = (texts:string[],size:number) => texts.map(text=>
      Array.from({length:size},(_,i)=> i === (text.includes("violin") ? 1 : 0) ? 1 : 0));
    state.embed.mockImplementationOnce(async (_model, texts) => {started();await gate;return embeddings(texts,1536);});
    const first = indexPendingEmbeddings();
    await indexing;
    await indexPendingEmbeddings();
    release(); await first;
    expect(state.embed.mock.calls.filter(call=>call[2]==="batch")).toHaveLength(1);
    state.embed.mockImplementation(async (_model,texts)=>embeddings(texts,1536));
    const query = {conversationId,q:"fruit",mode:"hybrid"};
    expect(await search(query)).toMatchObject({retrieval:{mode:"hybrid"},items:[{messageOrdinal:0,excerpt:"一个梨和一个苹果"}]});
    state.embed.mockRejectedValueOnce(new Error("provider unavailable"));
    expect(await search({...query,q:"violin"})).toMatchObject({retrieval:{mode:"keyword",notice:expect.stringContaining("不可用")},
      items:[{messageOrdinal:1}]});
    state.embed.mockImplementation(async (_model,texts)=>embeddings(texts,3));
    expect((await search(query)).retrieval.notice).toContain("维度");
    await setSetting("search.embeddingModel","fixture-small");
    await indexPendingEmbeddings();
    expect((await search(query)).items[0].messageOrdinal).toBe(0);
    const count = await pg.query<{ n:number }>("select count(*)::int as n from archive_semantic.embeddings");
    expect(count.rows[0]?.n).toBe(2);
    await state.database.delete(schema.conversations).where(eq(schema.conversations.id,conversationId));
    expect((await pg.query("select from archive_semantic.embeddings")).rows).toHaveLength(0);
  });

  it("reports incomplete indexing and failed batches, retries, and skips chunks removed during embedding", async () => {
    await provisionSemanticSearch();
    await setSetting("llm.baseUrl","https://example.com/v1");
    await setSetting("search.embeddingModel","retry-test");
    const {conversationId} = await ingestCapture(snapshot(Array.from({length:65},(_,i)=>`pending item ${i}`)),null);
    state.embed.mockImplementation(async (_model,texts:string[])=>texts.map(()=>[1,0]));
    await indexPendingEmbeddings();
    const query = {q:"pending",mode:"hybrid",conversationId};
    expect((await search(query)).retrieval.notice).toContain("分批");
    state.embed.mockRejectedValueOnce(new Error("transient"));
    await expect(indexPendingEmbeddings()).rejects.toThrow("transient");
    expect((await search(query)).retrieval.notice).toContain("失败");
    await indexPendingEmbeddings();
    expect((await search(query)).retrieval).toEqual({mode:"hybrid"});
    await setSetting("search.embeddingModel","while-deleted");
    state.embed.mockImplementationOnce(async (_model,texts:string[])=>{
      await state.database.delete(schema.conversations).where(eq(schema.conversations.id,conversationId));
      return texts.map(()=>[1,0]);
    });
    await indexPendingEmbeddings();
    expect((await pg.query("select from archive_semantic.embeddings")).rows).toHaveLength(0);
  });

  it("returns redacted, passage-length evidence and validates citation numbers before publishing an answer", async () => {
    await setSetting("search.embeddingModel","");
    const body = "香蕉采购 ".repeat(100)+"交货日期为五月六日，联系地址 foo@example.org。";
    const {conversationId} = await ingestCapture(snapshot([body]),null);
    state.complete.mockImplementation(async ({user,schema})=>{
      const input = JSON.parse(user);
      expect(input.evidence[0].text).toContain("五月六日");
      expect(input.evidence[0].text).not.toContain("foo@example.org");
      return schema.parse({answer:"五月六日交货。[1]",sufficient:true});
    });
    const ask = () => app.inject({method:"POST",url:"/api/v1/search/ask",payload:{question:"香蕉何时交货？"}});
    expect((await ask()).json()).toMatchObject({answer:"五月六日交货。[1]",answered:true,sources:[{conversationId}],retrieval:{mode:"keyword"}});
    state.complete.mockImplementation(async ({schema})=>schema.parse({answer:"六月 [9]",sufficient:true}));
    expect((await ask()).json()).toMatchObject({answered:false,sources:[{conversationId}]});
    await state.database.delete(schema.conversations).where(eq(schema.conversations.id,conversationId));
  });
});
