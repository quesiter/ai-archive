import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { drizzle } from "drizzle-orm/pglite";
import { eq } from "drizzle-orm";
import Fastify from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as schema from "../src/schema.js";
import { archiveSearchRoutes } from "../src/routes/search.js";
import { projectRoutes } from "../src/routes/projects.js";
import { ingestCapture } from "../src/services/capture.js";
import { redactReadOnlyResponseForCloud } from "../src/services/access-tokens.js";
import { compileCustomRedactionRules, redactForCloud } from "../src/services/redaction.js";
import { generateProjectContext, reviewProjectDescription } from "../src/services/project-context.js";
import { mergeProjectIntoProject } from "../src/services/project-merge.js";
import {
  createProjectKnowledge, extractProjectKnowledge, knowledgeEmptyReason, listProjectKnowledge,
  projectKnowledgeView, updateProjectKnowledge,
} from "../src/services/project-knowledge.js";
import { zonedDateTimeToUtc } from "../src/services/timezone.js";

const fixture = vi.hoisted(() => ({ db: undefined as any, model: vi.fn(), configured: true, owner: "" }));
vi.mock("../src/http.js", async original => ({
  ...await original<typeof import("../src/http.js")>(),
  requireWebUser: async () => ({ id: fixture.owner }),
}));
vi.mock("../src/db.js", () => ({ get db() { return fixture.db; } }));
vi.mock("../src/services/llm.js", async original => ({
  ...await original<typeof import("../src/services/llm.js")>(),
  completeStructured: fixture.model,
  embedTexts: vi.fn(() => { throw new Error("Unexpected embedding call"); }),
}));
vi.mock("../src/services/settings.js", async original => ({
  ...await original<typeof import("../src/services/settings.js")>(),
  getSetting: async () => fixture.configured ? "https://fixture.invalid" : null,
}));

const pg = new PGlite("memory://", { extensions: { pg_trgm, pgcrypto } });
const app = Fastify();
const database = drizzle(pg, { schema });
// Match postgres-js' execute result for both outer queries and transactions.
function adapt(client: any): any {
  return new Proxy(client, { get(target, key) {
    if (key === "execute") return async (query: unknown) => (await target.execute(query)).rows;
    if (key === "transaction") return (fn: (tx: unknown) => unknown, options: unknown) =>
      target.transaction((tx: unknown) => fn(adapt(tx)), options);
    const value = target[key];
    return typeof value === "function" ? value.bind(target) : value;
  } });
}
const today = zonedDateTimeToUtc({ year: 2026, month: 11, day: 2, hour: 12 });
const midnight = zonedDateTimeToUtc({ year: 2026, month: 11, day: 3 });
const legacy = randomUUID();
beforeAll(async () => {
  const journal = JSON.parse(await readFile(new URL("../migrations/meta/_journal.json", import.meta.url), "utf8"));
  for (const entry of journal.entries) {
    if (entry.idx === 48) {
      await pg.query("insert into projects(id,name,normalized_name,description) values ($1,'旧项目','旧项目','保持原文')", [legacy]);
    }
    await pg.exec(await readFile(new URL(`../migrations/${entry.tag}.sql`, import.meta.url), "utf8"));
  }
  fixture.db = adapt(database);
  await projectRoutes(app);
  await archiveSearchRoutes(app);
  vi.useFakeTimers({ toFake: ["Date"] });
}, 30_000);
afterAll(async () => { vi.useRealTimers(); await app.close(); await pg.close(); });

type Candidate = {
  evidenceConversationId: string; evidenceMessageId: string; body: string; ordinal: number; state: string;
};
type Payload = { active: { id: string }[]; evidence: Candidate[] };
type Request = { user: string; schema: { parse(value: unknown): unknown } };
function selectLatest({ user, schema: response }: Request) {
  const { active, evidence } = JSON.parse(user) as Payload;
  const latest = evidence[0]!;
  return response.parse({ decisions: [{ ...latest, title: "同步方案", oldId: active[0]?.id }] });
}
beforeEach(() => {
  vi.setSystemTime(today);
  fixture.configured = true;
  fixture.model.mockReset().mockImplementation(selectLatest);
});

async function project() {
  const owner = randomUUID(), id = randomUUID();
  await database.insert(schema.users).values({ id: owner, username: owner, passwordHash: "test", totpSecretEncrypted: "test" });
  await database.insert(schema.projects).values({ id, userId: owner, name: "同名", normalizedName: "同名" });
  return { owner, id, session: randomUUID() };
}

async function capture(p: Awaited<ReturnType<typeof project>>, texts: string[], parent?: string) {
  const data = {
    schemaVersion: 1, provider: "codex", sessionId: p.session, parentSessionId: parent,
    title: "相同标题", branchFingerprint: "main-branch", adapterVersion: "test", captureMode: "full",
    capturedAt: today.toISOString(), completeness: { status: "complete", topReached: true, bottomReached: true, stable: true },
    messages: texts.map((text, ordinal) => ({
      ordinal, externalMessageId: `msg-${ordinal}`, role: text.startsWith("助手") ? "assistant" : "user",
      createdAt: new Date(today.getTime() - 60_000 + ordinal * 1000).toISOString(),
      segments: [{ type: "text", content: text }],
    })),
  };
  const receipt = await ingestCapture(data, null, randomUUID(), undefined, p.owner);
  await database.insert(schema.conversationProjects)
    .values({ projectId: p.id, conversationId: receipt.conversationId }).onConflictDoNothing();
  return receipt;
}
const active = (projectId: string, now = new Date()) => listProjectKnowledge(projectId, { status: "active" }, now);
const replaced = (id: string) => listProjectKnowledge(id, { status: "superseded" });
const start = "同步方案确认用甲";
const reply = "助手建议改用乙";
const contexts = ["单会话", "同名异主", "父子", "重复同步", "同名父子重复", "二次反转乱序"];
const feedback = [
  ["以后彻底不做", "terminated"], ["今天不想聊", "deferred"], ["已经开工", "in_progress"],
  ["改用乙", "confirmed"], ["不采纳乙，仍用甲", "confirmed"],
] as const;

describe("decision history in a real archive", { timeout: 20_000 }, () => {
  it.each(contexts.flatMap((group, index) => feedback.map(([text, expected]) => ({ group, index, text, expected }))))
  ("$group • $text", async ({ index, text, expected }) => {
    const p = await project();
    const messages = [index === 5 ? "同步方案确认用丙" : start, reply];
    const root = await capture(p, messages);
    if (index === 1 || index === 4) {
      const twin = await project();
      await capture({ ...twin, session: p.session }, ["同步方案确认用丙"]);
    }
    if (index === 2 || index === 4) {
      await capture({ ...p, session: randomUUID() }, ["同步方案确认用丙", reply], p.session);
    }
    expect(await extractProjectKnowledge(p.id)).toEqual({ added: 1, superseded: 0 });
    const firstPrompt = JSON.parse(fixture.model.mock.calls[0]![0].user) as Payload;
    expect(firstPrompt.evidence).toHaveLength(1);
    expect(firstPrompt.evidence[0]).toMatchObject({ evidenceConversationId: root.conversationId, body: messages[0] });
    if (index === 5) {
      messages.push("改用甲");
      await capture(p, messages);
      expect((await extractProjectKnowledge(p.id)).superseded).toBe(1);
    }
    const [prior] = await active(p.id);
    expect(prior?.summary).toContain("用甲");
    messages.push(text);
    const latest = await capture(p, messages);
    if (index >= 3) {
      expect(await capture(p, messages)).toMatchObject({ unchanged: true, revisionId: latest.revisionId });
    }
    const pause = expected === "deferred";
    expect(await extractProjectKnowledge(p.id)).toEqual({ added: pause ? 1 : 0, superseded: pause ? 0 : 1 });
    expect(await extractProjectKnowledge(p.id)).toEqual({ added: 0, superseded: 0 });
    const view = await projectKnowledgeView(p.id, { status: "active" });
    expect(view.items).toHaveLength(expected === "confirmed" ? 1 : 0);
    fixture.owner = p.owner;
    const ask = await app.inject({ method: "POST", url: "/api/v1/search/ask",
      payload: { projectId: p.id, question: "当前建议是什么？" } });
    expect(ask.statusCode).toBe(200);
    expect(ask.json().answered).toBe(expected === "confirmed");
    expect(ask.json().sources).toHaveLength(expected === "confirmed" ? 1 : 0);
    if (expected === "terminated") expect(ask.body).not.toMatch(/同步方案|用甲|不做/);
    const [latestItem] = [...view.items, ...view.otherDecisions];
    expect(latestItem).toMatchObject({
      summary: text, decisionState: expected, evidenceConversationId: root.conversationId,
      evidenceMessageOrdinal: messages.length - 1, confirmedAt: new Date(today.getTime() - 60_000 + (messages.length - 1) * 1000),
    });
    const [source] = await database.select().from(schema.messages).where(eq(schema.messages.id, latestItem!.evidenceMessageId!));
    expect(source?.role).toBe("user");
    const old = await replaced(p.id);
    expect(old).toHaveLength((index === 5 ? 1 : 0) + (pause ? 0 : 1));
    if (pause) {
      expect(latestItem?.validUntil).toEqual(midnight);
      expect(await active(p.id, new Date(midnight.getTime() - 1))).toEqual([]);
      expect((await active(p.id, midnight))[0]?.id).toBe(prior!.id);
    } else {
      expect(old.find(item => item.id === prior!.id)?.supersededById).toBe(latestItem?.id);
    }
    if (expected === "terminated") expect(await active(p.id, midnight)).toEqual([]);
    const context = (await generateProjectContext(p.id, { ai: false }))!.markdown;
    expect(context).toContain("1 个会话。");
    expect(context).toContain(`#message-${messages.length - 1}`);
    expect(context).not.toContain("待办");
    expect(context).not.toContain(prior!.summary);
    if (expected !== "confirmed") expect(context).not.toContain("用户确认的当前决定");
    if (expected === "in_progress") expect(context).toContain("### 项目进度");
    if (index === 5) {
      fixture.model.mockReturnValueOnce({ decisions: [{ ...firstPrompt.evidence[0], title: "同步方案", oldId: latestItem!.id }] });
      expect(await extractProjectKnowledge(p.id)).toEqual({ added: 0, superseded: 0 });
    }
  });

  it("leaves legacy metadata unknown, and distinguishes skipped, successful-empty, and failed runs", async () => {
    const [old] = await database.select().from(schema.projects).where(eq(schema.projects.id, legacy));
    expect(old).toMatchObject({ description: "保持原文", descriptionSource: null,
      descriptionConfirmedAt: null, knowledgeExtractionStatus: null });
    expect(knowledgeEmptyReason(old!.knowledgeExtractionStatus)).toContain("暂不能判断");
    const p = await project();
    const context = async () => (await generateProjectContext(p.id, { ai: false }))!.markdown;
    expect(await context()).toContain("尚未提炼");
    fixture.configured = false;
    await extractProjectKnowledge(p.id);
    expect(await context()).toContain("上次未提炼");
    fixture.configured = true;
    await capture(p, ["用这个场景做反例。“今天不想聊”“以后彻底不做”“已经开工”", "是否确认改用乙？", reply]);
    await extractProjectKnowledge(p.id);
    expect(fixture.model).not.toHaveBeenCalled();
    await capture(p, [start]);
    fixture.model.mockResolvedValueOnce({ decisions: [] });
    await extractProjectKnowledge(p.id);
    expect(await context()).toContain("当前没有有效项");
    fixture.model.mockRejectedValueOnce(new Error("model offline"));
    await extractProjectKnowledge(p.id);
    expect(await context()).toContain("上次提炼失败");
  });

  it("keeps mismatched descriptions for review and never promotes them into current goals", async () => {
    const p = await project();
    const description = "另一个项目在 F:/work/other";
    const review = reviewProjectDescription({ name: "归档", description, descriptionSource: "manual",
      descriptionConfirmedAt: today }, [{ title: "归档同步", workingDirectory: "F:/work/archive" }]);
    expect(review).toContain("待核");
    await database.update(schema.projects).set({ description }).where(eq(schema.projects.id, p.id));
    const output = await generateProjectContext(p.id, { ai: false });
    expect(output?.markdown.split(description)).toHaveLength(2);
    expect(output?.markdown).toContain("最近确认：未记录");
  });

  it("protects numeric IDs only inside generated read-only source links", async () => {
    const id = "abcdef12-3456-4789-8123-456789abcdef";
    const path = `/conversations/${id}`;
    const anchor = `${path}#message-19`;
    const links = new Set([path, anchor]);
    const forged = path.replace("abcdef12", "aaaaaa12");
    const markdown = `[来源](${path}) [原话](${anchor}) [伪造](${forged}) ${id} 6222021234567890123 13812345678 demo.example`;
    const masked = await redactReadOnlyResponseForCloud({
      markdown, content: `[正文](${path})`, projectName: "demo.example",
    }, links) as Record<string, string>;
    expect(masked.markdown).toContain(`[来源](${path}) [原话](${anchor})`);
    expect(masked.markdown!.split(id)).toHaveLength(3);
    expect(masked.markdown).not.toContain(forged);
    expect(masked.markdown).toMatch(/\[CARD_NUMBER\]\s*\[PHONE\] \[DOMAIN\]$/);
    expect(masked.markdown).not.toMatch(/6222021234567890123|13812345678|demo\.example/);
    expect(masked.content).not.toContain(id);
    expect(masked.projectName).toBe("[DOMAIN]");
    expect((await redactForCloud(markdown, [])).text).not.toContain(id);
    const rules = compileCustomRedactionRules([{ pattern: "abcdef12", replacement: "[CUSTOM]" }]);
    expect((await redactForCloud(markdown, rules, links)).text).toContain("/conversations/[CUSTOM]");
  });

  it("keeps the web export absolute and scopes relative links to accessible conversations", async () => {
    const p = await project();
    const root = await capture(p, [start]);
    await extractProjectKnowledge(p.id);
    const web = await generateProjectContext(p.id, { ai: false });
    expect(web?.markdown).toMatch(/\]\(https?:\/\/[^/]+\/conversations\//);
    const readOnlyLinks = new Set<string>();
    const relative = await generateProjectContext(p.id, { ai: false, readOnlyLinks, allowedProjectIds: [p.id] });
    const path = `/conversations/${root.conversationId}`;
    expect(readOnlyLinks).toEqual(new Set([path, path + "#message-0"]));
    expect(relative?.markdown).toContain(`[用户原话](${path}#message-0)`);
    const other = randomUUID();
    await database.insert(schema.projects).values({ id: other, userId: p.owner, name: "另一个项目", normalizedName: "另一个项目" });
    await capture({ ...p, id: other, session: randomUUID() }, ["独立子任务"], p.session);
    const scoped = new Set<string>();
    const child = await generateProjectContext(other, { ai: false, readOnlyLinks: scoped, allowedProjectIds: [other] });
    expect(scoped.size).toBe(0);
    expect(child?.markdown).not.toContain(root.conversationId);
    expect((await generateProjectContext(other, { ai: false }))?.markdown).toContain(root.conversationId);
  });

  it("keeps the original confirmation across renaming and guards the public active query", async () => {
    const p = await project();
    fixture.owner = p.owner;
    const url = `/api/v1/projects/${p.id}`;
    const patch = (payload: Record<string, string>) => app.inject({ method: "PATCH", url, payload });
    const description = "同步项目说明";
    const edited = await patch({ description });
    expect(edited.statusCode, edited.body).toBe(200);
    expect(edited.json().descriptionSource).toBe("manual");
    expect(edited.json().descriptionConfirmedAt).toBeTruthy();
    const renamed = await patch({ description, name: "改名" });
    expect(renamed.json().descriptionConfirmedAt).toBe(edited.json().descriptionConfirmedAt);
    const confirm = (value: string) => app.inject({ method: "PATCH", url,
      payload: { confirmDescription: true, description: value } });
    expect((await confirm("已过时")).statusCode).toBe(409);
    expect((await confirm(description)).json()).toMatchObject({ description, descriptionSource: "manual" });
    await capture(p, [start]);
    await extractProjectKnowledge(p.id);
    await capture(p, [start, "以后彻底不做"]);
    await extractProjectKnowledge(p.id);
    const current = await app.inject(url + "/knowledge?status=active");
    expect(current.json().items).toEqual([]);
    expect(current.body).not.toMatch(/用甲|不做/);
    expect((await app.inject(url + "/knowledge?status=superseded")).json().items[0].summary).toBe(start);
    const details = await app.inject(url + "/knowledge?status=active&includeOtherDecisions=1");
    expect(details.json().otherDecisions[0].decisionState).toBe("terminated");
    fixture.owner = randomUUID();
    expect((await app.inject(url + "/knowledge?status=active")).statusCode).toBe(404);
  });

  it("does not apply a stale reply after a new user turn during inference", async () => {
    const p = await project();
    await capture(p, [start]);
    await extractProjectKnowledge(p.id);
    await capture(p, [start, "改用乙"]);
    fixture.model.mockImplementationOnce(async (request: Request) => {
      await capture(p, [start, "改用乙", "以后彻底不做"]);
      return selectLatest(request);
    });
    expect(await extractProjectKnowledge(p.id)).toEqual({ added: 0, superseded: 0 });
    expect((await active(p.id))[0]?.summary).toBe(start);
    expect((await extractProjectKnowledge(p.id)).superseded).toBe(1);
    expect(await active(p.id)).toEqual([]);
  });

  it("moves both chains and the lock on merge without deciding between conflicting titles", async () => {
    const p = await project();
    const q = { ...p, id: randomUUID(), session: randomUUID() };
    await database.insert(schema.projects).values({ id: q.id, name: "另一项目", normalizedName: "另一项目", userId: q.owner });
    await capture(p, [start]);
    await extractProjectKnowledge(p.id);
    await capture(p, [start, "以后彻底不做"]);
    await extractProjectKnowledge(p.id);
    const closed = (await replaced(p.id))[0]!;
    await updateProjectKnowledge(p.id, closed.supersededById!, { locked: true });
    await capture(q, [start]);
    await extractProjectKnowledge(q.id);
    await mergeProjectIntoProject({ userId: p.owner, sourceProjectId: p.id, targetProjectId: q.id });
    expect(await active(q.id)).toEqual([]);
    const merged = await listProjectKnowledge(q.id);
    expect(merged).toHaveLength(3);
    expect(merged.find(row => row.id === closed.id)?.supersededById).toBe(closed.supersededById);
    expect(merged.find(row => row.id === closed.supersededById)).toMatchObject({
      locked: true, decisionState: "terminated", evidenceMismatch: false,
    });
  });

  it("does not guess a topic for a short reply when multiple decisions share a thread", async () => {
    const p = await project();
    const messages = [start, "上传方案确认用乙"];
    await capture(p, messages);
    fixture.model.mockImplementationOnce(({ user }: Request) => ({
      decisions: (JSON.parse(user) as Payload).evidence.map(row => ({ ...row, title: row.body.slice(0, 4) })),
    }));
    expect((await extractProjectKnowledge(p.id)).added).toBe(2);
    await capture(p, [...messages, "已经开工"]);
    const target = (await active(p.id)).find(row => row.title === "同步方案")!;
    fixture.model.mockImplementationOnce(({ user }: Request) => ({
      decisions: [{ ...(JSON.parse(user) as Payload).evidence[0], title: target.title, oldId: target.id }],
    }));
    expect((await extractProjectKnowledge(p.id)).superseded).toBe(0);
    expect(await active(p.id)).toHaveLength(2);
  });

  it("rejects foreign evidence, child echoes and assistant text and hides links after regrouping", async () => {
    const a = await project(), b = await project();
    const main = await capture(a, [start, reply]);
    const other = await capture(b, [start]);
    const input = { projectId: a.id, kind: "decision" as const, title: "方案", summary: start };
    await expect(createProjectKnowledge({ ...input, evidenceConversationId: other.conversationId }))
      .rejects.toMatchObject({ statusCode: 400 });
    const assistant = (await database.select().from(schema.messages)
      .where(eq(schema.messages.revisionId, main.revisionId))).find(m => m.role === "assistant")!;
    await expect(createProjectKnowledge({ ...input, evidenceConversationId: main.conversationId,
      evidenceMessageId: assistant.id })).rejects.toMatchObject({ statusCode: 400 });
    await database.insert(schema.projectKnowledgeItems).values({
      ...input, evidenceConversationId: main.conversationId, evidenceMessageId: assistant.id,
    });
    expect((await projectKnowledgeView(a.id, { status: "active" })).otherDecisions[0]?.decisionState).toBe("suggestion");
    expect(await active(a.id)).toEqual([]);
    await extractProjectKnowledge(a.id);
    await database.update(schema.conversationProjects).set({ projectId: null })
      .where(eq(schema.conversationProjects.conversationId, main.conversationId));
    expect(await active(a.id)).toEqual([]);
    const all = await listProjectKnowledge(a.id);
    expect(all).toHaveLength(2);
    for (const item of all) expect(item).toMatchObject({ evidenceMismatch: true,
      evidenceConversationId: null, evidenceTitle: null, confirmedAt: null });
  });

  it("rechecks locks acquired during inference and rolls back both writes on failure", async () => {
    const p = await project();
    await capture(p, [start]);
    await extractProjectKnowledge(p.id);
    const [first] = await active(p.id);
    await capture(p, [start, "改用乙"]);
    fixture.model.mockImplementationOnce(async (request: Request) => {
      await updateProjectKnowledge(p.id, first!.id, { locked: true });
      return selectLatest(request);
    });
    expect(await extractProjectKnowledge(p.id)).toEqual({ added: 0, superseded: 0 });
    expect((await active(p.id))[0]).toMatchObject({ id: first!.id, locked: true });
    await updateProjectKnowledge(p.id, first!.id, { locked: false });
    await pg.exec(`create function reject_close() returns trigger language plpgsql as $$
      begin raise exception 'fixture'; end; $$;
      create trigger reject_close before update on project_knowledge_items
      for each row execute function reject_close();`);
    try {
      expect((await extractProjectKnowledge(p.id)).notice).toContain("失败");
      expect(await listProjectKnowledge(p.id)).toHaveLength(1);
      expect((await active(p.id))[0]?.id).toBe(first!.id);
    } finally {
      await pg.exec("drop trigger reject_close on project_knowledge_items; drop function reject_close()");
    }
    fixture.model.mockImplementationOnce((request: Request) => {
      const { decisions } = selectLatest(request) as { decisions: unknown[] };
      return { decisions: [...decisions, ...decisions] };
    });
    expect((await extractProjectKnowledge(p.id)).superseded).toBe(1);
    expect(await listProjectKnowledge(p.id)).toHaveLength(2);
    await expect(updateProjectKnowledge(p.id, first!.id, { status: "active" })).rejects.toMatchObject({ statusCode: 409 });
  });

  it("surfaces a failed read without inventing an empty result", async () => {
    const p = await project();
    await pg.exec("alter table project_knowledge_items rename to offline_knowledge");
    try {
      await expect(active(p.id)).rejects.toThrow();
      const context = await generateProjectContext(p.id, { ai: true });
      expect(context?.markdown).toContain("读取失败");
      expect(context?.markdown).not.toContain("尚未提炼");
      expect(fixture.model).not.toHaveBeenCalled();
    } finally {
      await pg.exec("alter table offline_knowledge rename to project_knowledge_items");
    }
  });
});
