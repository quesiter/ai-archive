import { and, count, desc, eq, gte, inArray, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { providerLabels, type Provider } from "@chatarchive/contracts";
import { db } from "../db.js";
import { requireWebUser } from "../http.js";
import {
  analysisRuns,
  backgroundTasks,
  captureRuns,
  devices,
  importJobs,
} from "../schema.js";

function boundedPercent(value: number): number {
  return Math.min(100, Math.max(0, Math.round(value)));
}

function ratioPercent(processed: unknown, total: unknown, fallback = 0): number {
  const processedCount = Number(processed ?? 0);
  const totalCount = Number(total ?? 0);
  if (totalCount <= 0) return fallback;
  return boundedPercent((processedCount / totalCount) * 100);
}

function stageLabel(stage: unknown): string {
  return (
    {
      queued: "等待 Worker 接手",
      preparing: "准备数据",
      extracting: "整理材料",
      reporting: "生成报告",
      completed: "完成",
    } as Record<string, string>
  )[String(stage)] ?? String(stage ?? "");
}

function analysisProgress(run: typeof analysisRuns.$inferSelect): number {
  if (run.status === "completed") return 100;
  const stats = run.stats ?? {};
  const total = Number(stats.totalConversations ?? 0);
  const processed = Number(stats.processedConversations ?? 0);
  if (total > 0) return ratioPercent(processed, total, 12);
  return 0;
}

function importProgress(job: typeof importJobs.$inferSelect): number {
  if (job.status === "completed") return 100;
  const stats = job.stats ?? {};
  return ratioPercent(
    Number(stats.imported ?? 0) + Number(stats.unchanged ?? 0) + Number(stats.failed ?? 0),
    stats.snapshots,
  );
}

function taskProgress(task: typeof backgroundTasks.$inferSelect): number {
  if (task.status === "completed") return 100;
  return ratioPercent(
    task.processedCount,
    task.totalCount,
  );
}

function capErrorText(value: string | null | undefined): string | null | undefined {
  if (typeof value !== "string" || value.length <= 1_200) return value;
  return `${value.slice(0, 1_200)}…`;
}

function providerLabel(provider: Provider): string {
  return providerLabels[provider] ?? provider;
}

export async function activityRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/v1/activity", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    const admin = user.role === "admin";
    const systemTasks = sql`${admin}`;
    const ownRuns = eq(analysisRuns.userId, user.id);
    const ownImports = eq(importJobs.userId, user.id);
    const query = z
      .object({
        limit: z.coerce.number().int().min(1).max(60).default(20),
        offset: z.coerce.number().int().min(0).max(10_000).default(0),
      })
      .parse(request.query);
    const captureSince = new Date(Date.now() - 24 * 60 * 60_000);
    const sourceLimit = query.offset + query.limit;
    const [tasks, runs, imports, captures, taskCount, runCount, importCount] = await Promise.all([
      db
        .select()
        .from(backgroundTasks)
        .where(systemTasks)
        .orderBy(desc(backgroundTasks.updatedAt))
        .limit(sourceLimit),
      db
        .select()
        .from(analysisRuns)
        .where(ownRuns)
        .orderBy(desc(analysisRuns.updatedAt))
        .limit(sourceLimit),
      db.select().from(importJobs).where(ownImports).orderBy(desc(importJobs.updatedAt)).limit(sourceLimit),
      db
        .select()
        .from(captureRuns)
        .where(and(gte(captureRuns.createdAt, captureSince),
          inArray(captureRuns.deviceId, db.select({ id: devices.id }).from(devices).where(eq(devices.userId, user.id)))))
        .orderBy(desc(captureRuns.createdAt))
        .limit(200),
      db.select({ total: count() }).from(backgroundTasks).where(systemTasks),
      db.select({ total: count() }).from(analysisRuns).where(ownRuns),
      db.select({ total: count() }).from(importJobs).where(ownImports),
    ]);
    const captureAnomalies = captures.filter(
      (capture) => capture.status !== "complete",
    );
    const failedCaptures = captureAnomalies.filter(
      (capture) => capture.status === "failed",
    ).length;
    const partialCaptures = captureAnomalies.filter(
      (capture) => capture.status === "partial",
    ).length;
    const captureProviders = Array.from(
      new Set(captureAnomalies.map((capture) => providerLabel(capture.provider))),
    ).slice(0, 4);
    const latestCaptureAnomaly = captureAnomalies[0];

    const allItems = [
      ...tasks.map((task) => ({
        id: task.id,
        type: task.kind === "storage_redaction" ? "system" : "classification",
        title:
          ({ storage_redaction: "敏感信息清理", archive_integrity: "归档完整性检查",
            search_rebuild: "检索重建", classification_rebuild: "项目与标签整理" })[task.kind],
        status: task.status,
        severity: task.status === "failed" ? "error" : "normal",
        message: task.message ?? task.error ?? "",
        progress: taskProgress(task),
        updatedAt: task.updatedAt,
        createdAt: task.createdAt,
        completedAt: task.completedAt,
        error: capErrorText(task.error),
        href: task.kind === "classification_rebuild" ? "/projects" : "/settings",
      })),
      ...runs.map((run) => {
        const stats = run.stats ?? {};
        return {
          id: run.id,
          type: "analysis",
          title:
            run.kind === "weekly"
              ? "周报生成"
              : run.kind === "monthly"
                ? "月报生成"
                : "手动分析",
          status: run.status,
          severity: run.status === "failed" ? "error" : "normal",
          message: [
            stageLabel(stats.stage),
            typeof stats.processedConversations === "number" &&
            typeof stats.totalConversations === "number"
              ? `会话 ${stats.processedConversations}/${stats.totalConversations}`
              : "",
            typeof stats.tagCount === "number"
              ? `标签 ${stats.tagCount}`
              : "",
          ]
            .filter(Boolean)
            .join(" · "),
          progress: analysisProgress(run),
          updatedAt: run.updatedAt,
          createdAt: run.createdAt,
          completedAt: run.completedAt,
          error: capErrorText(run.error),
          href: "/reports",
        };
      }),
      ...imports.map((job) => {
        const stats = job.stats ?? {};
        return {
          id: job.id,
          type: "import",
          title: `历史导入 · ${job.provider ? providerLabel(job.provider) : "待识别"}`,
          status: job.status,
          severity: job.status === "failed" ? "error" : job.status === "partial" ? "warning" : "normal",
          message: [
            job.filename,
            typeof stats.snapshots === "number"
              ? `快照 ${Number(stats.imported ?? 0) + Number(stats.unchanged ?? 0) + Number(stats.failed ?? 0)}/${stats.snapshots}`
              : "",
          ]
            .filter(Boolean)
            .join(" · "),
          progress: importProgress(job),
          updatedAt: job.updatedAt,
          createdAt: job.createdAt,
          completedAt: job.completedAt,
          error: capErrorText(job.error),
          href: "/imports",
        };
      }),
      ...(latestCaptureAnomaly
        ? [
            {
              id: "capture-anomalies-24h",
              type: "capture",
              title: "近 24 小时采集异常",
              status: failedCaptures > 0 ? "failed" : "partial",
              severity: failedCaptures > 0 ? "error" : "warning",
              message: [
                partialCaptures ? `不完整 ${partialCaptures}` : "",
                failedCaptures ? `失败 ${failedCaptures}` : "",
                captureProviders.length ? captureProviders.join("、") : "",
              ]
                .filter(Boolean)
                .join(" · "),
              progress: failedCaptures > 0 ? 100 : 50,
              updatedAt: latestCaptureAnomaly.createdAt,
              createdAt: latestCaptureAnomaly.createdAt,
              completedAt: latestCaptureAnomaly.createdAt,
              error: failedCaptures > 0 ? (admin ? "存在采集失败，请查看日志" : "存在采集失败，请检查设备状态") : null,
              href: admin ? "/logs?scope=capture" : "/devices",
            },
          ]
        : []),
    ]
      .sort(
        (left, right) =>
          new Date(right.updatedAt).getTime() - new Date(left.updatedAt).getTime(),
      );
    const items = allItems.slice(query.offset, query.offset + query.limit);
    const total =
      Number(taskCount[0]?.total ?? 0) +
      Number(runCount[0]?.total ?? 0) +
      Number(importCount[0]?.total ?? 0) +
      (latestCaptureAnomaly ? 1 : 0);

    return {
      generatedAt: new Date().toISOString(),
      summary: {
        active: allItems.filter((item) =>
          ["queued", "running", "processing"].includes(String(item.status)),
        ).length,
        failed: allItems.filter((item) => item.severity === "error").length,
        warnings: allItems.filter((item) => item.severity === "warning").length,
      },
      items,
      pagination: {
        total,
        limit: query.limit,
        offset: query.offset,
        hasMore: query.offset + items.length < total,
      },
    };
  });
}
