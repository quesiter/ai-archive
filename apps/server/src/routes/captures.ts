import type { FastifyInstance } from "fastify";
import { ZodError } from "zod";
import { errorMessage, requireDevice } from "../http.js";
import {
  IncrementalBaseMismatchError,
  BatchCaptureExpiredError,
  ingestCapture,
  recordCaptureFailure,
} from "../services/capture.js";
import { CaptureTriggerReasonSchema, ProviderSchema } from "@chatarchive/contracts";
import { writeOperationLog } from "../services/operation-log.js";
import { enqueueConversationClassification } from "../services/queue.js";
import { getBooleanSetting } from "../services/settings.js";
import { backfillCodexHistoryLineage } from "../services/codex-history-lineage.js";
import { backfillHistoryWorkingDirectories } from "../services/working-directory-history.js";

export async function captureRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/v1/captures/working-directories", async (request, reply) => {
    const device = await requireDevice(request, reply);
    if (!device) return;
    const result = await backfillHistoryWorkingDirectories(request.body, device.id);
    if (result.updated) await writeOperationLog({ scope: "capture", message: `历史会话工作目录已补齐：${result.updated} 条`,
      status: "complete", entityType: "device", entityId: device.id, metadata: result });
    return result;
  });

  app.post("/api/v1/captures/codex-lineage", async (request, reply) => {
    const device = await requireDevice(request, reply);
    if (!device) return;
    const result = await backfillCodexHistoryLineage(request.body);
    if (result.updated) {
      await writeOperationLog({
        scope: "capture", message: `Codex 历史父子关系已补齐：${result.updated} 条`,
        status: "complete", entityType: "device", entityId: device.id,
        metadata: result,
      });
    }
    return result;
  });

  app.post("/api/v1/captures", async (request, reply) => {
    const device = await requireDevice(request, reply);
    if (!device) return;
    const rawIdempotencyKey = request.headers["idempotency-key"];
    const idempotencyKey =
      typeof rawIdempotencyKey === "string" && rawIdempotencyKey.length <= 512
        ? rawIdempotencyKey
        : undefined;
    if (rawIdempotencyKey && !idempotencyKey) {
      return reply.code(400).send({ error: "Idempotency-Key must be at most 512 characters" });
    }
    try {
      const startedAt = Date.now();
      const result = await ingestCapture(request.body, device.id, idempotencyKey, undefined, device.userId);
      const durationMs = Date.now() - startedAt;
      if (durationMs >= 1_000) {
        const bodyObj = request.body as Record<string, unknown> | null;
        request.log.warn({
          durationMs,
          conversationId: result.conversationId,
          provider: typeof bodyObj?.provider === "string" ? bodyObj.provider : undefined,
          captureMode: result.captureMode,
          messageCount: result.messageCount,
          deviceId: device.id,
        }, "Slow capture ingest");
      }
      const candidate = request.body as Record<string, unknown> | null;
      if (!result.unchanged) {
        await writeOperationLog({
          scope: "capture",
          message:
            result.captureMode === "append"
              ? `增量采集已归档：${result.messageCount} 条消息`
              : `完整采集已归档：${result.messageCount} 条消息`,
          status: result.completeness,
          entityType: "conversation",
          entityId: result.conversationId,
          metadata: {
            provider: candidate?.provider,
            sessionId: candidate?.sessionId,
            revisionId: result.revisionId,
            captureMode: result.captureMode,
            triggerReason: result.triggerReason,
            completeness: result.completeness,
            messageCount: result.messageCount,
            deviceId: device.id,
          },
        });
      }
      if (
        !result.unchanged &&
        (await getBooleanSetting("classification.autoOnCapture", false))
      ) {
        try {
          await enqueueConversationClassification(result.conversationId);
        } catch (error) {
          // Archiving is the source of truth. A temporarily unavailable analysis
          // queue must not turn a successful capture into a client-visible error.
          request.log.warn({ error: errorMessage(error) }, "Failed to queue AI classification");
          await writeOperationLog({
            scope: "classification",
            level: "warning",
            message: "采集后自动归类入队失败",
            status: "failed",
            entityType: "conversation",
            entityId: result.conversationId,
            metadata: { error: errorMessage(error) },
          });
        }
      }
      return reply.code(result.unchanged ? 200 : 201).send(result);
    } catch (error) {
      if (error instanceof BatchCaptureExpiredError) return reply.code(409).send({ error: error.message, batchExpired: true });
      const candidate = request.body as Record<string, unknown> | null;
      if (error instanceof IncrementalBaseMismatchError) {
        await writeOperationLog({
          scope: "capture",
          level: "warning",
          message: "增量采集基线不一致，需要回退完整采集",
          status: "failed",
          entityType: "capture",
          entityId: typeof candidate?.sessionId === "string" ? candidate.sessionId : null,
          metadata: {
            provider: candidate?.provider,
            sessionId: candidate?.sessionId,
            baseRevisionId: candidate?.baseRevisionId,
            baseMessageCount: candidate?.baseMessageCount,
            error: error.message,
          },
        });
        return reply.code(409).send({
          error: error.code,
          message: error.message,
          requiresFullCapture: true,
        });
      }
      const providerResult = ProviderSchema.safeParse(candidate?.provider);
      if (providerResult.success && typeof candidate?.sessionId === "string") {
        const triggerReason = CaptureTriggerReasonSchema.safeParse(
          candidate.triggerReason,
        );
        await recordCaptureFailure({
          deviceId: device.id,
          provider: providerResult.data,
          sessionId: candidate.sessionId,
          capturedAt:
            typeof candidate.capturedAt === "string"
              ? new Date(candidate.capturedAt)
              : new Date(),
          error: errorMessage(error),
          captureMode: candidate.captureMode === "append" ? "append" : "full",
          ...(triggerReason.success ? { triggerReason: triggerReason.data } : {}),
          ...(typeof candidate.adapterVersion === "string"
            ? { adapterVersion: candidate.adapterVersion }
            : {}),
          ...((Array.isArray(candidate.messages) || Array.isArray(candidate.appendedMessages))
            ? {
                messageCount:
                  (typeof candidate.baseMessageCount === "number" ? candidate.baseMessageCount : 0) +
                  (Array.isArray(candidate.messages)
                    ? candidate.messages.length
                    : Array.isArray(candidate.appendedMessages)
                      ? candidate.appendedMessages.length
                      : 0),
              }
            : {}),
        });
        await writeOperationLog({
          scope: "capture",
          level: "error",
          message: "采集快照解析失败",
          status: "failed",
          entityType: "capture",
          entityId: candidate.sessionId,
          metadata: {
            provider: providerResult.data,
            sessionId: candidate.sessionId,
            deviceId: device.id,
            error: errorMessage(error),
          },
        });
      }
      return reply.code(400).send({
        error: errorMessage(error),
        issues:
          error instanceof ZodError ||
          (error instanceof Error &&
            error.name === "ZodError" &&
            "issues" in error &&
            Array.isArray(error.issues))
            ? (error as { issues: unknown[] }).issues
            : undefined,
      });
    }
  });
}
