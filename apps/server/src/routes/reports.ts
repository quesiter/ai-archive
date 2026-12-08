import { and, count, desc, eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db } from "../db.js";
import { requireWebUser } from "../http.js";
import { analysisRuns, reports } from "../schema.js";
import { analysisWindow } from "../services/analysis.js";
import { writeOperationLog } from "../services/operation-log.js";
import { enqueueAnalysis, enqueueReportEmail } from "../services/queue.js";
import { queueReportRegeneration, ReportRegenerationQueueError } from "../services/report-regeneration.js";

function safeReportFilename(value: string): string {
  return value.normalize("NFKC").replace(/[<>:"/\\|?*\u0000-\u001F]/g, "-").replace(/\s+/g, " ").trim().slice(0, 100) || "report";
}

async function queueAnalysisRun(kind: "weekly" | "monthly", userId: string) {
  const { windowStart, windowEnd } = analysisWindow(kind, new Date());
  let [run] = await db
    .insert(analysisRuns)
    .values({
      userId,
      kind,
      status: "queued",
      windowStart,
      windowEnd,
      stats: { stage: "queued", generationId: randomUUID(), sendEmail: true, responseDiagnostics: [] },
      updatedAt: new Date(),
    })
    .onConflictDoNothing({
      target: [analysisRuns.userId, analysisRuns.kind, analysisRuns.windowStart, analysisRuns.windowEnd],
    })
    .returning();
  if (run) return { run, shouldEnqueue: true };

  const [existing] = await db
    .select()
    .from(analysisRuns)
    .where(
      and(
        eq(analysisRuns.userId, userId),
        eq(analysisRuns.kind, kind),
        eq(analysisRuns.windowStart, windowStart),
        eq(analysisRuns.windowEnd, windowEnd),
      ),
    )
    .limit(1);
  if (!existing) throw new Error("Failed to resolve queued analysis run");
  if (["completed", "running", "queued"].includes(existing.status)) return { run: existing, shouldEnqueue: false };

  [run] = await db
    .update(analysisRuns)
    .set({
      status: "queued",
      error: null,
      completedAt: null,
      stats: { ...existing.stats, stage: "queued", generationId: randomUUID(), responseDiagnostics: [],
        previousGeneration: { generationId: existing.stats.generationId ?? null, status: existing.status,
          responseDiagnostics: Array.isArray(existing.stats.responseDiagnostics) ? existing.stats.responseDiagnostics.slice(-6) : [] },
      },
      updatedAt: new Date(),
    })
    .where(and(eq(analysisRuns.id, existing.id), eq(analysisRuns.status, "failed")))
    .returning();
  if (run) return { run, shouldEnqueue: true };
  const [current] = await db.select().from(analysisRuns).where(eq(analysisRuns.id, existing.id)).limit(1);
  return { run: current ?? existing, shouldEnqueue: false };
}

export async function reportRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Params: { id: string } }>("/api/v1/reports/:id/regenerate", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    const { id } = z.object({ id: z.guid() }).parse(request.params);
    const [owned] = await db.select({ id: reports.id }).from(reports)
      .where(and(eq(reports.id, id), eq(reports.userId, user.id))).limit(1);
    if (!owned) return reply.code(404).send({ error: "Report not found" });
    try {
      const result = await queueReportRegeneration(id);
      if (!result) return reply.code(404).send({ error: "Report not found" });
      return reply.code(202).send(result);
    } catch (error) {
      if (error instanceof ReportRegenerationQueueError) return reply.code(503).send({ error: error.message });
      throw error;
    }
  });

  app.get<{ Params: { id: string } }>("/api/v1/reports/:id/generation", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    const { id } = z.object({ id: z.guid() }).parse(request.params);
    const [report] = await db.select().from(reports).where(and(eq(reports.id, id), eq(reports.userId, user.id))).limit(1);
    if (!report) return reply.code(404).send({ error: "Report not found" });
    const [run] = await db.select().from(analysisRuns).where(and(
      eq(analysisRuns.userId, user.id),
      eq(analysisRuns.kind, report.kind),
      eq(analysisRuns.windowStart, report.periodStart),
      eq(analysisRuns.windowEnd, report.periodEnd),
    )).limit(1);
    return { run: run ?? null };
  });
  app.get("/api/v1/reports", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    const query = z.object({
      limit: z.coerce.number().int().min(1).max(200).default(50),
      offset: z.coerce.number().int().min(0).default(0),
    }).parse(request.query);
    const [[totalRow], items] = await Promise.all([
      db.select({ total: count() }).from(reports).where(eq(reports.userId, user.id)),
      db.select({
        id: reports.id,
        kind: reports.kind,
        periodStart: reports.periodStart,
        periodEnd: reports.periodEnd,
        title: reports.title,
        summary: reports.summary,
        createdAt: reports.createdAt,
        emailStatus: reports.emailStatus,
        emailError: reports.emailError,
      }).from(reports).where(eq(reports.userId, user.id)).orderBy(desc(reports.createdAt)).limit(query.limit).offset(query.offset),
    ]);
    const total = Number(totalRow?.total ?? 0);
    return {
      items,
      pagination: { total, limit: query.limit, offset: query.offset, hasMore: query.offset + items.length < total },
    };
  });

  app.get("/api/v1/analysis/runs", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    const query = z
      .object({
        kind: z.enum(["weekly", "monthly"]).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(20),
        offset: z.coerce.number().int().min(0).default(0),
      })
      .parse(request.query);
    const where = and(eq(analysisRuns.userId, user.id), query.kind ? eq(analysisRuns.kind, query.kind) : undefined);
    const [[totalRow], items] = await Promise.all([
      db.select({ total: count() }).from(analysisRuns).where(where),
      db.select().from(analysisRuns).where(where).orderBy(desc(analysisRuns.createdAt)).limit(query.limit).offset(query.offset),
    ]);
    const total = Number(totalRow?.total ?? 0);
    return {
      items,
      pagination: { total, limit: query.limit, offset: query.offset, hasMore: query.offset + items.length < total },
    };
  });

  app.get<{ Params: { id: string } }>(
    "/api/v1/reports/:id",
    async (request, reply) => {
      const user = await requireWebUser(request, reply);
      if (!user) return;
      const params = z.object({ id: z.guid() }).parse(request.params);
      const [report] = await db
        .select()
        .from(reports)
        .where(and(eq(reports.id, params.id), eq(reports.userId, user.id)))
        .limit(1);
      if (!report) return reply.code(404).send({ error: "Report not found" });
      return report;
    },
  );

  app.get<{ Params: { id: string } }>("/api/v1/reports/:id/download", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    const params = z.object({ id: z.guid() }).parse(request.params);
    const [report] = await db.select().from(reports).where(and(eq(reports.id, params.id), eq(reports.userId, user.id))).limit(1);
    if (!report) return reply.code(404).send({ error: "Report not found" });
    const content = `# ${report.title}\n\n> ${report.summary}\n\n${report.bodyMarkdown}\n`;
    reply.header("Content-Type", "text/markdown; charset=utf-8")
      .header("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(`${safeReportFilename(report.title)}.md`)}`)
      .header("Cache-Control", "no-store");
    return reply.send(content);
  });

  app.post<{ Params: { id: string } }>("/api/v1/reports/:id/email/retry", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    const params = z.object({ id: z.guid() }).parse(request.params);
    const [report] = await db.update(reports).set({
      emailStatus: "queued",
      emailError: null,
    }).where(and(eq(reports.id, params.id), eq(reports.userId, user.id))).returning();
    if (!report) return reply.code(404).send({ error: "Report not found" });
    const jobId = await enqueueReportEmail(report.id);
    if (!jobId) {
      await db.update(reports).set({ emailStatus: "failed", emailError: "邮件任务未成功进入队列" }).where(eq(reports.id, report.id));
      return reply.code(503).send({ error: "Email delivery was not enqueued" });
    }
    return reply.code(202).send({ jobId, reportId: report.id });
  });

  app.post("/api/v1/analysis/run", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    const input = z
      .object({ kind: z.enum(["weekly", "monthly"]).default("weekly") })
      .parse(request.body ?? {});
    const { run, shouldEnqueue } = await queueAnalysisRun(input.kind, user.id);
    if (!shouldEnqueue) return reply.code(202).send({ jobId: null, run, alreadyActive: run.status !== "completed" });
    const jobId = await enqueueAnalysis(input.kind, undefined, { runId: run.id,
      ...(typeof run.stats.generationId === "string" ? { generationId: run.stats.generationId } : {}),
    });
    if (!jobId) {
      const [failedRun] = await db
        .update(analysisRuns)
        .set({
          status: "failed",
          error: "报告生成任务没有成功进入队列",
          stats: { stage: "failed", reason: "enqueue_returned_null" },
          completedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(eq(analysisRuns.id, run.id), eq(analysisRuns.status, "queued")))
        .returning();
      await writeOperationLog({
        scope: "analysis",
        level: "error",
        message: `${input.kind === "weekly" ? "周报" : "月报"}生成入队失败，可重新发起`,
        status: "failed",
        entityType: "analysis_run",
        entityId: run.id,
        metadata: {
          kind: input.kind,
          reason: "enqueue_returned_null",
          windowStart: run.windowStart,
          windowEnd: run.windowEnd,
        },
      });
      return reply.code(503).send({
        error: "Failed to queue report generation; retry is allowed",
        run: failedRun ?? run,
      });
    }
    await writeOperationLog({
      scope: "analysis",
      message: `${input.kind === "weekly" ? "周报" : "月报"}生成已入队`,
      status: run.status,
      entityType: "analysis_run",
      entityId: run.id,
      metadata: {
        kind: input.kind,
        jobId,
        windowStart: run.windowStart,
        windowEnd: run.windowEnd,
      },
    });
    return reply.code(202).send({ jobId, run });
  });
}
