import {
  CapturePayloadV1Schema,
  type CaptureDeltaV1,
  type CapturePayloadV1,
} from "@ai-archive/contracts";
import { defineBackground } from "wxt/utils/define-background";
import { startSitePermissions, syncSitePermissions } from "../lib/site-permissions";
import { startBatchBackground } from "../lib/batch-background";
import { startDeviceHeartbeat, recordAdapterCheck } from "../lib/device-heartbeat";
import type {
  CaptureUiState,
  ExtensionMessage,
  ExtensionSettings,
} from "../lib/messages";
import {
  dueRecords,
  enqueue,
  listOutboxSummaries,
  uploadBody,
  markAuthRevoked,
  markFailed,
  outboxCount,
  remove,
  retryAllRecords,
  retryRecord,
} from "../lib/outbox";
import { archiveRequest, isPackagedServer, packagedServerOrigin } from "../lib/packaged-origin";
import { fullCaptureResult, type CaptureReceipt } from "../lib/capture-result";
import { isSourceCleanupBuild } from "../lib/edition";

const AUTH_STORAGE_KEYS: Array<keyof AuthStorage> = [
  "serverUrl",
  "deviceId",
  "deviceToken",
  "deviceName",
];

type AuthStorage = Pick<
  ExtensionSettings,
  "serverUrl" | "deviceId" | "deviceToken" | "deviceName"
>;

async function readAuthState(): Promise<Partial<AuthStorage>> {
  return (await browser.storage.local.get(AUTH_STORAGE_KEYS)) as Partial<AuthStorage>;
}

async function writeAuthState(state: AuthStorage): Promise<void> {
  // Device tokens are bearer credentials. Keep them on this browser profile
  // instead of copying them through the user's Chrome Sync account.
  await browser.storage.local.set(state);
  await browser.storage.sync.remove(AUTH_STORAGE_KEYS);
}

async function clearAuthState(): Promise<void> {
  await Promise.all([
    browser.storage.local.remove(AUTH_STORAGE_KEYS),
    browser.storage.sync.remove(AUTH_STORAGE_KEYS),
  ]);
}

function normalizedServerUrl(value: string): string {
  const url = new URL(value);
  if (!["https:", "http:"].includes(url.protocol)) {
    throw new Error("服务地址必须是 HTTP(S)");
  }
  if (
    url.protocol !== "https:" &&
    !["localhost", "127.0.0.1", "::1"].includes(url.hostname)
  ) {
    throw new Error("远程归档服务必须使用 HTTPS");
  }
  return url.origin;
}

function payloadMessageCount(payload: CapturePayloadV1): number {
  return isDeltaPayload(payload)
    ? payload.baseMessageCount + payload.appendedMessages.length
    : payload.messages.length;
}

function isDeltaPayload(payload: CapturePayloadV1): payload is CaptureDeltaV1 {
  return payload.captureMode === "append" && "appendedMessages" in payload;
}

async function setStatus(state: CaptureUiState): Promise<void> {
  await browser.storage.local.set({ lastStatus: state });
  const badge =
    state.status === "complete"
      ? "✓"
      : state.status === "partial"
        ? "!"
        : state.status === "failed"
          ? "×"
          : ["scanning", "checking", "waiting", "syncing"].includes(state.status)
            ? "…"
            : "";
  await browser.action.setBadgeText({ text: badge });
  await browser.action.setBadgeBackgroundColor({
    color:
      state.status === "complete"
        ? "#16725d"
        : state.status === "partial"
          ? "#b27400"
          : state.status === "failed"
            ? "#a43e3e"
            : "#53615d",
  });
}

interface FlushResult {
  sent: number;
  remaining: number;
  interrupted?: boolean;
  requiresFullCapture?: boolean;
  lastResult?: CaptureReceipt & {
    conversationId?: string;
    revisionId?: string;
    messageCount?: number;
    completeness?: "complete" | "partial";
    captureMode?: "full" | "append" | "import";
  };
}

class UploadHttpError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

class InvalidReceiptError extends UploadHttpError {}

async function readReceipt(response: Response, payload: CapturePayloadV1) {
  const result = await response.json().catch(() => null) as FlushResult["lastResult"] | null;
  // A proxy can return a 200 HTML page. Never invent the message count for
  // a missing receipt, especially when it is used to authorize source cleanup.
  if (!result || typeof result.revisionId !== "string" || !result.revisionId.trim() ||
      result.messageCount !== payloadMessageCount(payload) ||
      (result.completeness !== "complete" && result.completeness !== "partial")) {
    throw new InvalidReceiptError("归档回执缺失或与采集内容不符，已保留待上传记录。", response.status);
  }
  return result;
}

let flushInFlight: Promise<FlushResult> = Promise.resolve({ sent: 0, remaining: 0 });
const captureOutcomes = new Map<string, Pick<FlushResult, "lastResult" | "requiresFullCapture">>();

function rememberCaptureOutcome(id: string, outcome: Pick<FlushResult, "lastResult" | "requiresFullCapture">): void {
  captureOutcomes.set(id, outcome);
  if (captureOutcomes.size > 100) captureOutcomes.delete(captureOutcomes.keys().next().value!);
}

function flushOutbox(force = false, targetId?: string): Promise<FlushResult> {
  // Alarms, multiple tabs and manual retries share one queue. Serial uploads
  // keep dependent append revisions ordered and avoid simultaneous retries.
  const next = flushInFlight.catch(() => ({ sent: 0, remaining: 0 }))
    .then(() => performFlushOutbox(force, targetId));
  flushInFlight = next;
  return next;
}

async function performFlushOutbox(force = false, targetId?: string): Promise<FlushResult> {
  const previousOutcome = targetId ? captureOutcomes.get(targetId) : undefined;
  if (previousOutcome) return { sent: 0, remaining: await outboxCount(), ...previousOutcome };
  const settings = await readAuthState();
  if (!settings.deviceToken || !isPackagedServer(settings.serverUrl)) {
    return { sent: 0, remaining: await outboxCount() };
  }
  let sent = 0;
  let lastResult: FlushResult["lastResult"];
  for (const record of await dueRecords(10, force)) {
    try {
      const captureMode = isDeltaPayload(record.payload) ? "append" : "full";
      await setStatus({
        status: "syncing",
        provider: record.payload.provider,
        sessionId: record.payload.sessionId,
        captureMode,
        message: captureMode === "append" ? "正在上传增量采集" : "正在上传完整快照",
        updatedAt: new Date().toISOString(),
      });
      const body = await uploadBody(record);
      const gzip = body.type !== "application/json";
      const response = await archiveRequest("/api/v1/captures", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${settings.deviceToken}`,
          "Content-Type": "application/json",
          ...(gzip ? { "Content-Encoding": "gzip" } : {}),
          "Idempotency-Key": record.id,
        },
        body,
      }, 90_000, true);
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as {
          error?: string;
          requiresFullCapture?: boolean;
          batchExpired?: boolean;
        };
        if (response.status === 409 && payload.batchExpired && record.id.startsWith("recapture:")) {
          await markFailed(record.id, payload.error ?? "补采任务已失效", record.attempts + 1, 409);
          await setStatus({
            status: "failed", provider: record.payload.provider, sessionId: record.payload.sessionId,
            captureMode, message: "补采任务已失效，请在批量补采页核对任务。", updatedAt: new Date().toISOString(),
          });
          continue;
        }
        if (
          response.status === 409 &&
          payload.requiresFullCapture &&
          isDeltaPayload(record.payload)
        ) {
          await remove(record.id);
          rememberCaptureOutcome(record.id, { requiresFullCapture: true });
          await setStatus({
            status: "failed",
            provider: record.payload.provider,
            sessionId: record.payload.sessionId,
            captureMode: "append",
            message: "增量基线不一致，将重新读取已加载的会话数据",
            updatedAt: new Date().toISOString(),
          });
          return {
            sent,
            remaining: await outboxCount(),
            requiresFullCapture: !targetId || targetId === record.id,
            ...(lastResult ? { lastResult } : {}),
          };
        }
        if (response.status === 401) {
          const authMessage = "设备授权已失效，需要重新配对；待上传数据已保留";
          await markAuthRevoked(record.id, authMessage, record.attempts + 1);
          await clearAuthState();
          await browser.storage.local.set({ authRevoked: true });
          await setStatus({
            status: "failed",
            provider: record.payload.provider,
            sessionId: record.payload.sessionId,
            captureMode,
            message: authMessage,
            updatedAt: new Date().toISOString(),
          });
          return { sent, remaining: await outboxCount(), ...(lastResult ? { lastResult } : {}) };
        }
        throw new UploadHttpError(payload.error ?? `上传失败 (${response.status})`, response.status);
      }
      const result = { ...await readReceipt(response, record.payload), captureMode } as const;
      await remove(record.id);
      if (!targetId || targetId === record.id) lastResult = result;
      rememberCaptureOutcome(record.id, { lastResult: result });
      sent += 1;
      await setStatus({
        ...fullCaptureResult(record.payload, result),
        provider: record.payload.provider,
        sessionId: record.payload.sessionId,
        captureMode,
        updatedAt: new Date().toISOString(),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await recordAdapterCheck(record.payload.provider, error instanceof UploadHttpError ? `HTTP_${error.status}` : "UPLOAD_FAILED").catch(() => {});
      await markFailed(
        record.id,
        message,
        record.attempts + 1,
        error instanceof UploadHttpError ? error.status : undefined,
      );
      await setStatus({
        status: "failed",
        provider: record.payload.provider,
        sessionId: record.payload.sessionId,
        captureMode: isDeltaPayload(record.payload) ? "append" : "full",
        message: error instanceof InvalidReceiptError ? error.message : error instanceof UploadHttpError ? ({
          400: "服务器未接受这次采集，请检查扩展版本。",
          403: "服务器拒绝了设备访问，请检查设备授权。",
          413: "这次采集超出服务器允许的上传大小。",
          429: "上传请求过于频繁，将稍后重试。",
        } as Record<number,string>)[error.status] ?? "归档服务暂时无法完成上传，将稍后重试。"
          : "暂时无法连接归档服务，将稍后重试。",
        updatedAt: new Date().toISOString(),
      });
      // A connection failure or server-wide backpressure applies to the batch.
      // Keep unattempted records eligible for the next scheduled sync.
      if (!(error instanceof UploadHttpError) || [429, 502, 503, 504].includes(error.status)) {
        return { sent, remaining: await outboxCount(), interrupted: true, ...(lastResult ? { lastResult } : {}) };
      }
    }
  }
  return { sent, remaining: await outboxCount(), ...(lastResult ? { lastResult } : {}) };
}

async function retryQueue(): Promise<FlushResult> {
  await retryAllRecords();
  const count = await outboxCount();
  let sent = 0;
  let remaining = count;
  for (let offset = 0; offset < count && remaining > 0; offset += 10) {
    const batch = await flushOutbox();
    sent += batch.sent;
    remaining = batch.remaining;
    if (batch.interrupted) break;
  }
  return { sent, remaining };
}

export default defineBackground(() => {
  // Remove credentials written by older builds to Chrome Sync.
  void browser.storage.sync.remove(AUTH_STORAGE_KEYS);

  browser.alarms.create("flush-outbox", { periodInMinutes: 1 });
  browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === "flush-outbox") void flushOutbox();
  });

  browser.runtime.onMessage.addListener((rawMessage: unknown, sender) => {
    if (sender.id !== browser.runtime.id) return undefined;
    if (!rawMessage || typeof rawMessage !== "object" || !("type" in rawMessage)) {
      return undefined;
    }
    const message = rawMessage as ExtensionMessage;
    if (message.type === "archiveOriginal") {
      if (!sender.tab || sender.frameId !== 0 || !sender.url) return undefined;
      const source = new URL(sender.url);
      if (!["https://chatgpt.com", "https://chat.openai.com"].includes(source.origin)) return undefined;
      return (async () => {
        if (!await browser.permissions.contains({ origins: [source.origin + "/*"] })) return null;
        const settings = await readAuthState();
        if (!settings.deviceToken || !isPackagedServer(settings.serverUrl)) return null;
        const response = await archiveRequest("/api/v1/captures/attachments", {
          method: "POST", headers: { Authorization: `Bearer ${settings.deviceToken}`, "Content-Type": "application/json" },
          body: JSON.stringify(message.upload),
        }, 90000, true);
        if (response.status === 204 && message.upload.reuse) return null;
        if (!response.ok && message.upload.reuse) throw new Error("附件核验请求失败");
        return response.ok ? response.json() : null;
      })();
    }
    if (message.type === "syncSitePermissions") return syncSitePermissions();
    if (message.type === "enqueueCapture") {
      return (async () => {
        if (sender.tab && sender.url && !await browser.permissions.contains({ origins: [`${new URL(sender.url).origin}/*`] })) {
          throw new Error("本站采集权限已撤销");
        }
        const payload = CapturePayloadV1Schema.parse(message.payload);
        const captureId = await enqueue(payload, message.batch);
        captureOutcomes.delete(captureId);
        await setStatus({
          status: "queued",
          provider: payload.provider,
          sessionId: payload.sessionId,
          captureMode: isDeltaPayload(payload) ? "append" : "full",
          message: isDeltaPayload(payload) ? "增量采集等待上传" : "会话快照等待上传",
          updatedAt: new Date().toISOString(),
        });
        return { ...await flushOutbox(false, captureId), captureId };
      })();
    }
    if (message.type === "adapterCheck") return recordAdapterCheck(message.provider, message.matched ? "matched" : "zero");
    if (message.type === "getOutboxCount") return outboxCount();
    if (message.type === "captureState") {
      return setStatus(message.state).then(() => ({ ok: true }));
    }
    if (message.type === "flushOutbox" || message.type === "retryAllOutbox") return retryQueue();
    if (message.type === "getOutbox") return listOutboxSummaries();
    if (message.type === "retryOutboxItem") {
      return retryRecord(message.id).then(() => flushOutbox(false, message.id));
    }
    if (message.type === "removeOutboxItem") {
      return remove(message.id).then(() => ({ ok: true }));
    }
async function recallArchiveFetch<T = unknown>(path: string): Promise<T> {
  const { readOnlyToken } = (await browser.storage.local.get("readOnlyToken")) as {
    readOnlyToken?: string;
  };
  const token = readOnlyToken?.trim();
  if (!token) {
    throw new Error("请先在扩展弹窗中配置只读召回密钥（archive_ro_...）");
  }
  const response = await archiveRequest(
    path,
    { headers: { Authorization: `Bearer ${token}` } },
    15_000,
  );
  const data = (await response.json()) as T & { error?: string };
  if (!response.ok) {
    throw new Error((data as { error?: string }).error ?? `归档查询失败 (${response.status})`);
  }
  return data;
}

    if (message.type === "pairDevice") {
      return (async () => {
        const serverUrl = normalizedServerUrl(packagedServerOrigin());
        const response = await archiveRequest("/api/v1/devices/claim", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            code: message.code,
            kind: message.kind,
          }),
        }, 15_000);
        const payload = (await response.json()) as {
          deviceId?: string;
          token?: string;
          name?: string;
          error?: string;
        };
        if (!response.ok || !payload.deviceId || !payload.token) {
          throw new Error(payload.error ?? "设备配对失败");
        }
        await writeAuthState({
          serverUrl,
          deviceId: payload.deviceId,
          deviceToken: payload.token,
          deviceName: payload.name ?? "Chrome",
        });
        await browser.storage.local.set({ authRevoked: false });
        await retryAllRecords();
        await flushOutbox();
        return { ok: true, deviceId: payload.deviceId };
      })();
    }
    if (message.type === "saveHandoffCapsule") {
      return browser.storage.local
        .set({ contextCapsule: message.capsule })
        .then(() => ({ ok: true }));
    }
    if (message.type === "getHandoffCapsule") {
      return browser.storage.local
        .get("contextCapsule")
        .then((res) => ({ capsule: res.contextCapsule ?? null }));
    }
    if (message.type === "recallSearch") {
      const qs = new URLSearchParams({
        q: message.q,
        mode: "hybrid",
        limit: String(message.limit ?? 8),
      });
      return recallArchiveFetch(`/api/v1/search/messages?${qs.toString()}`);
    }
    if (message.type === "recallProjects") {
      return recallArchiveFetch("/api/v1/projects?archived=false&limit=30");
    }
    if (message.type === "recallProjectContext") {
      return recallArchiveFetch(`/api/v1/projects/${encodeURIComponent(message.projectId)}/context`);
    }
    return undefined;
  });

  startSitePermissions();
  if (isSourceCleanupBuild) {
    void browser.action.setBadgeText({ text: "清" });
  } else {
    startBatchBackground();
  }
  startDeviceHeartbeat();
  void (async () => {
    const packagedUrl = normalizedServerUrl(packagedServerOrigin());
    const settings = await readAuthState();
    if (settings.deviceToken && settings.serverUrl && !isPackagedServer(settings.serverUrl)) {
      await clearAuthState();
      await setStatus({
        status: "failed",
        message: "归档服务地址已更新，请使用新的配对码重新配对",
        updatedAt: new Date().toISOString(),
      });
      return;
    }
    if (settings.deviceToken && (!settings.serverUrl || settings.serverUrl !== packagedUrl)) {
      await writeAuthState({
        serverUrl: packagedUrl,
        deviceId: settings.deviceId ?? "",
        deviceToken: settings.deviceToken,
        deviceName: settings.deviceName ?? "Chrome",
      });
    }
    await flushOutbox();
  })();
});
