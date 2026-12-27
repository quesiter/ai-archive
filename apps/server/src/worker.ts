import { listenForRedactionChanges } from "./services/redaction.js";
import { Cron } from "croner";
import { z } from "zod";
import { config } from "./config.js";
import { closeDatabase, sqlClient } from "./db.js";
import {
  cleanupImportArchives,
  processArchive,
  scanImportInbox,
} from "./jobs/import-job.js";
import {
  classifyConversation,
  reclassifyUnlockedConversations,
  retryDeferredAnalysisRuns,
  runAnalysis,
} from "./services/analysis.js";
import { sendReportEmailById } from "./services/email.js";
import {
  NIGHTLY_AI_MAINTENANCE_HOUR,
  ensureOrganizationTask,
  nightlyAiRunKey,
  runNightlyAiMaintenance,
} from "./services/nightly-ai.js";
import {
  enqueueAnalysis,
  enqueueArchiveIntegrity,
  enqueueConversationClassification,
  enqueueNightlyAiMaintenance,
  enqueueUnlockedReclassification,
  getBoss,
  queueNames,
  type NightlyAiMaintenanceJobData,
  type ReclassificationJobData,
  stopBoss,
} from "./services/queue.js";
import {
  deferredAiRetrySchedule,
  isRetryableRateLimitError,
  resolveAiRetrySchedule,
} from "./services/llm.js";
import {
  completeBackgroundTask,
  createBackgroundTask,
  failBackgroundTask,
  failStaleBackgroundTasks,
  getLatestBackgroundTask,
} from "./services/background-tasks.js";
import { getBooleanSetting, getSetting } from "./services/settings.js";
import { redactStoredArchive } from "./services/storage-redaction.js";
import { indexPendingEmbeddings } from "./services/semantic-search.js";
import { runScheduledBackup } from "./services/scheduled-backup.js";
import { safeStoredError, writeOperationLog } from "./services/operation-log.js";
import { cleanupExpiredAuthState } from "./services/auth.js";
import { pruneExpiredNonces } from "./services/access-tokens.js";
import { purgeDeletedConversations } from "./services/capture.js";
import { runArchiveIntegrityTask } from "./services/archive-integrity.js";
import {
  cleanupExpiredRestoreFiles,
  failStaleRestoreJobs,
  processRestoreJob,
} from "./services/restore.js";

import { rebuildConversationSearchChunks } from "./services/search-chunks.js";

await listenForRedactionChanges();
const boss = await getBoss();

async function aiRetrySchedule(error: unknown) {
  return deferredAiRetrySchedule(error) ?? await resolveAiRetrySchedule(error);
}

async function runAnalysisJob(kind: "weekly" | "monthly", data: unknown) {
  const request = z.object({ runId: z.guid().optional(), generationId: z.guid().optional() }).parse(data ?? {});
  const result = await runAnalysis(kind, new Date(), request);
  if ("deferred" in result) {
    await enqueueAnalysis(kind, { startAfter: result.retryAt }, { runId: result.runId, generationId: result.generationId });
  }
  return result;
}

await failStaleBackgroundTasks("classification_rebuild").catch((error) => {
  console.warn("Failed to mark stale classification tasks", safeStoredError(error));
});
await failStaleBackgroundTasks("storage_redaction", 24 * 60 * 60_000).catch((error) => {
  console.warn("Failed to mark stale storage redaction tasks", safeStoredError(error));
});
await failStaleBackgroundTasks("archive_integrity", 24 * 60 * 60_000).catch((error) => {
  console.warn("Failed to mark stale archive integrity tasks", safeStoredError(error));
});
// pg-boss owns search rebuild retries; a worker can resume its committed cursor after downtime.
await failStaleRestoreJobs().catch((error) => {
  console.warn("Failed to mark stale restore jobs", safeStoredError(error));
});

await boss.work(queueNames.weekly, async (jobs) => runAnalysisJob("weekly", jobs[0]?.data));
await boss.work(queueNames.monthly, async (jobs) => runAnalysisJob("monthly", jobs[0]?.data));
await boss.work(
  queueNames.classifyConversation,
  { includeMetadata: true },
  async (jobs) => {
    const conversationId = (
      jobs[0]?.data as { conversationId?: unknown } | undefined
    )?.conversationId;
    if (typeof conversationId !== "string") {
      throw new Error("Classification job conversationId is missing");
    }
    try {
      return await classifyConversation(conversationId);
    } catch (error) {
      if (!isRetryableRateLimitError(error)) throw error;
      const schedule = await aiRetrySchedule(error);
      const jobId = await enqueueConversationClassification(conversationId, {
        startAfter: schedule.retryAt,
      });
      if (!jobId) throw error;
      return { deferred: true, retryAt: schedule.retryAt };
    }
  },
);
await boss.work(
  queueNames.reclassifyUnlocked,
  { includeMetadata: true },
  async (jobs) => {
    const job = jobs[0];
    if (!job) throw new Error("Reclassification job is missing");
    const data = job.data as ReclassificationJobData | undefined;
    const taskId = data?.taskId ?? (await createBackgroundTask("classification_rebuild", "准备整理会话", job.id)).id;
    const mode = data?.mode;
    const input: {
      taskId?: string;
      modeOverride?: "economy" | "full";
      scope?: "incremental" | "all";
      conversationIds?: string[];
      offset?: number;
    } = {};
    if (typeof taskId === "string") input.taskId = taskId;
    if (mode === "economy" || mode === "full") input.modeOverride = mode;
    if (data?.scope === "incremental" || data?.scope === "all") {
      input.scope = data.scope;
    }
    if (Array.isArray(data?.conversationIds)) {
      input.conversationIds = data.conversationIds.filter(
        (id): id is string => typeof id === "string",
      );
    }
    if (typeof data?.offset === "number") input.offset = data.offset;
    try {
      return await reclassifyUnlockedConversations(input);
    } catch (error) {
      if (!isRetryableRateLimitError(error)) throw error;
      const schedule = await aiRetrySchedule(error);
      const jobId = await enqueueUnlockedReclassification(
        { ...data, taskId },
        undefined,
        { startAfter: schedule.retryAt },
      );
      if (!jobId) throw error;
      return { deferred: true, retryAt: schedule.retryAt };
    }
  },
);
await boss.work(
  queueNames.nightlyAiMaintenance,
  { includeMetadata: true },
  async (jobs) => {
    const data = jobs[0]?.data as NightlyAiMaintenanceJobData | undefined;
    if (!data?.runKey || !data.stage) {
      throw new Error("Nightly AI maintenance job data is missing");
    }
    return runNightlyAiMaintenance(data);
  },
);
await boss.work(queueNames.importArchive, { includeMetadata: true }, async (jobs) => {
  const job = jobs[0];
  const path = (job?.data as { path?: unknown } | undefined)?.path;
  if (typeof path !== "string") throw new Error("Import job path is missing");
  await processArchive(path, {
    finalAttempt: Boolean(job && job.retryCount >= job.retryLimit),
  });
});
await boss.work(queueNames.emailReport, async (jobs) => {
  const reportId = (jobs[0]?.data as { reportId?: unknown } | undefined)?.reportId;
  if (typeof reportId !== "string") throw new Error("Email report ID is missing");
  await sendReportEmailById(reportId);
});
await boss.work(queueNames.redactStorage, async (jobs) => {
  const taskId = (jobs[0]?.data as { taskId?: unknown } | undefined)?.taskId;
  if (typeof taskId !== "string") throw new Error("Storage redaction task ID is missing");
  return redactStoredArchive(taskId);
});
await boss.work(queueNames.archiveIntegrity, async (jobs) => {
  const taskId = (jobs[0]?.data as { taskId?: unknown } | undefined)?.taskId;
  if (typeof taskId !== "string") throw new Error("Archive integrity task ID is missing");
  return runArchiveIntegrityTask(taskId);
});
await boss.work<{taskId: string}>(queueNames.searchRebuild, { includeMetadata: true }, async ([job]) => {
  if (!job) return;
  try {
    const count = await rebuildConversationSearchChunks(job.data.taskId);
    await completeBackgroundTask(job.data.taskId, {message: `检索重建完成，共 ${count} 个正文块`});
  } catch (error) {
    if (job.retryCount >= job.retryLimit) await failBackgroundTask(job.data.taskId, safeStoredError(error));
    throw error;
  }
});
await boss.work(queueNames.restoreBackup, async (jobs) => {
  const restoreJobId = (jobs[0]?.data as { restoreJobId?: unknown } | undefined)?.restoreJobId;
  if (typeof restoreJobId !== "string") throw new Error("Restore job ID is missing");
  return processRestoreJob(restoreJobId);
});

const weeklyCron = new Cron(
  "30 7 * * 1",
  { timezone: config.TZ, protect: true },
  async () => {
    if ((await getSetting("reports.weeklyEnabled")) !== "false") {
      await enqueueAnalysis("weekly");
    }
  },
);

const monthlyCron = new Cron(
  "0 8 1 * *",
  { timezone: config.TZ, protect: true },
  async () => {
    if ((await getSetting("reports.monthlyEnabled")) !== "false") {
      await enqueueAnalysis("monthly");
    }
  },
);

// Revisit unlocked historical assignments even when no report is requested.
// This picks up newly configured models and richer project context over time.
const reclassificationCron = new Cron(
  "15 6 * * 0",
  { timezone: config.TZ, protect: true },
  async () => {
    if (await getBooleanSetting("classification.autoReclassify", false)) {
      await ensureOrganizationTask("每周日 06:15 自动增量整理项目与标签");
    }
  },
);

const nonceCleanupCron = new Cron("*/5 * * * *", { protect: true }, async () => {
  await pruneExpiredNonces().catch(error => console.warn("Failed to prune expired nonces", safeStoredError(error)));
});

const analysisRetryCron = new Cron("*/5 * * * *", { timezone: config.TZ, protect: true }, async () => {
  await retryDeferredAnalysisRuns();
});

const nightlyAiMaintenanceCron = new Cron(
  `0 ${NIGHTLY_AI_MAINTENANCE_HOUR} * * *`,
  { timezone: config.TZ, protect: true },
  async () => {
    if (await getBooleanSetting("ai.nightlyMaintenanceEnabled", true)) {
      await enqueueNightlyAiMaintenance({
        runKey: nightlyAiRunKey(new Date(), config.TZ),
        stage: "classification",
      });
    }
  },
);

const inboxCron = new Cron("*/5 * * * *", { protect: true }, async () => {
  await scanImportInbox();
});
await scanImportInbox();

const embeddingCron = new Cron("* * * * *", {protect:true}, async () => {
  await indexPendingEmbeddings().catch(error => console.warn("Embedding indexing failed",safeStoredError(error)));
});
const backupCron = new Cron("*/10 * * * *", { timezone: config.TZ, protect:true }, async () => {
  try { await runScheduledBackup(); }
  catch (error) {
    await writeOperationLog({
      scope: "system", level: "error", status: "failed", entityType: "backup",
      message: `定时备份失败：${safeStoredError(error)}`,
    });
  }
});
const housekeepingCron = new Cron(
  "20 3 * * *",
  { timezone: config.TZ, protect: true },
  async () => {
    await cleanupExpiredAuthState();
    await cleanupImportArchives();
    await cleanupExpiredRestoreFiles();
    await sqlClient`DELETE FROM attachment_upload_parts WHERE touched_at < now() - interval '2 hours'`;
    await purgeDeletedConversations(30);
  },
);
const archiveIntegrityCron = new Cron(
  "40 3 * * *",
  { timezone: config.TZ, protect: true },
  async () => {
    const active = await getLatestBackgroundTask("archive_integrity", ["queued", "running"]);
    if (active) return;
    const task = await createBackgroundTask("archive_integrity", "每日归档完整性检查等待执行");
    const jobId = await enqueueArchiveIntegrity(task.id);
    if (!jobId) {
      await failBackgroundTask(task.id, "归档完整性检查未成功进入队列");
    }
  },
);
await cleanupExpiredAuthState().catch((error) => {
  console.warn("Failed to clean expired authentication state", safeStoredError(error));
});

async function shutdown(): Promise<void> {
  weeklyCron.stop();
  monthlyCron.stop();
  reclassificationCron.stop();
  analysisRetryCron.stop();
  nonceCleanupCron.stop();
  nightlyAiMaintenanceCron.stop();
  inboxCron.stop();
  housekeepingCron.stop();
  backupCron.stop();
  embeddingCron.stop();
  archiveIntegrityCron.stop();
  await stopBoss();
  await closeDatabase();
}

process.once("SIGINT", () => void shutdown().finally(() => process.exit(0)));
process.once("SIGTERM", () => void shutdown().finally(() => process.exit(0)));

console.log(`Worker started with timezone ${config.TZ}`);
