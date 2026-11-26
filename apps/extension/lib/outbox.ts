import type { CaptureDeltaV1, CapturePayloadV1 } from "@ai-archive/contracts";

export interface OutboxRecord {
  id: string;
  payload: CapturePayloadV1;
  wireBody?: Blob;
  attempts: number;
  nextAttemptAt: number;
  createdAt: number;
  lastError?: string;
  lastStatusCode?: number | undefined;
  authRevoked?: boolean;
}

export const OUTBOX_CAPACITY = 500;
export interface OutboxSummary {
  id: string;
  provider: CapturePayloadV1["provider"];
  title: string;
  createdAt: number;
  attempts: number;
  nextAttemptAt: number;
  lastStatusCode?: number | undefined;
  authRevoked?: boolean;
}

export async function encodeUpload(payload: CapturePayloadV1): Promise<Blob> {
  const source = new Blob([JSON.stringify(payload)], { type: "application/json" });
  if (typeof CompressionStream === "undefined") return source;
  return new Response(source.stream().pipeThrough(new CompressionStream("gzip"))).blob();
}

const DB_NAME = "ai-conversation-archive";
const STORE_NAME = "outbox";

function isDeltaPayload(payload: CapturePayloadV1): payload is CaptureDeltaV1 {
  return payload.captureMode === "append" && "appendedMessages" in payload;
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

async function database(): Promise<IDBDatabase> {
  const request = indexedDB.open(DB_NAME, 2);
  request.onupgradeneeded = () => {
    const store = request.result.objectStoreNames.contains(STORE_NAME)
      ? request.transaction!.objectStore(STORE_NAME)
      : request.result.createObjectStore(STORE_NAME, { keyPath: "id" });
    if (!store.indexNames.contains("nextAttemptAt")) store.createIndex("nextAttemptAt", "nextAttemptAt");
    if (!store.indexNames.contains("createdAt")) store.createIndex("createdAt", "createdAt");
  };
  return requestResult(request);
}

async function transaction<T>(
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore) => Promise<T>,
): Promise<T> {
  const db = await database();
  try {
    const tx = db.transaction(STORE_NAME, mode);
    const settled = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    });
    const [value] = await Promise.all([operation(tx.objectStore(STORE_NAME)), settled]);
    return value;
  } finally {
    db.close();
  }
}

async function updateRecord(id: string, change: Partial<OutboxRecord>): Promise<void> {
  await transaction("readwrite", async (store) => {
    const record = await requestResult<OutboxRecord | undefined>(store.get(id));
    if (record) await requestResult(store.put({ ...record, ...change }));
  });
}

export async function uploadBody(record: OutboxRecord): Promise<Blob> {
  if (record.wireBody) return record.wireBody;
  // Records written by previous extension versions acquire a reusable body on first retry.
  const wireBody = await encodeUpload(record.payload);
  await updateRecord(record.id, { wireBody });
  return wireBody;
}

export async function enqueue(payload: CapturePayloadV1, batch?: { itemId: string; operationId: string }): Promise<string> {
  const canonical = JSON.stringify({
    provider: payload.provider,
    sessionId: payload.sessionId,
    branchFingerprint: payload.branchFingerprint,
    captureMode: payload.captureMode ?? "full",
    title: payload.title ?? null,
    canonicalUrl: payload.canonicalUrl ?? null,
    adapterVersion: payload.adapterVersion,
    // A new manual observation must reach the server, while retrying that
    // observation keeps its original request identity.
    ...(payload.triggerReason === "manual_retry" ? { manualCapturedAt: payload.capturedAt } : {}),
    body:
      isDeltaPayload(payload)
        ? {
            baseRevisionId: payload.baseRevisionId ?? null,
            baseContentHash: payload.baseContentHash ?? null,
            baseMessageCount: payload.baseMessageCount,
            baseLastMessageId: payload.baseLastMessageId ?? null,
            baseLastMessageTextHash: payload.baseLastMessageTextHash ?? null,
            appendedMessages: payload.appendedMessages,
          }
        : {
            completeness: payload.completeness,
            messages: payload.messages,
          },
  });
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonical),
  );
  const id = `${batch ? `recapture:${batch.itemId}:${batch.operationId}` : "capture"}:${Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")}`;
  const wireBody = await encodeUpload(payload);
  const record: OutboxRecord = {
    id,
    payload,
    wireBody,
    attempts: 0,
    nextAttemptAt: Date.now(),
    createdAt: Date.now(),
  };
  await transaction("readwrite", async (store) => {
    if (await requestResult(store.getKey(id)) !== undefined) return;
    if (await requestResult(store.count()) >= OUTBOX_CAPACITY) {
      throw new Error("待上传队列已满，请在扩展设置中重试上传或清理记录后重新采集。");
    }
    await requestResult(store.add(record));
  });
  return id;
}

export async function dueRecords(
  limit = 10,
  includeDeferred = false,
): Promise<OutboxRecord[]> {
  if (limit <= 0) return [];
  return transaction("readonly", (store) => {
    const index = store.index(includeDeferred ? "createdAt" : "nextAttemptAt");
    return requestResult(index.getAll(includeDeferred ? undefined : IDBKeyRange.upperBound(Date.now()), limit));
  });
}

export async function remove(id: string): Promise<void> {
  await transaction("readwrite", (store) => requestResult(store.delete(id)));
}

export async function markFailed(
  id: string,
  error: string,
  attempts: number,
  statusCode?: number,
): Promise<void> {
  const delay = Math.min(60 * 60_000, 2 ** Math.min(attempts, 10) * 5_000);
  await updateRecord(id, {
    attempts, lastError: error.slice(0, 1_000),
    lastStatusCode: statusCode,
    authRevoked: false, nextAttemptAt: Date.now() + delay,
  });
}

export async function markAuthRevoked(id: string, error: string, attempts: number): Promise<void> {
  await updateRecord(id, {
    attempts, lastError: error.slice(0, 1_000), lastStatusCode: 401,
    authRevoked: true, nextAttemptAt: Number.MAX_SAFE_INTEGER,
  });
}

export async function listOutboxSummaries(): Promise<OutboxSummary[]> {
  return transaction("readonly", (store) => new Promise((resolve, reject) => {
    const items: OutboxSummary[] = [];
    const scan = store.index("createdAt").openCursor();
    scan.onerror = () => reject(scan.error);
    scan.onsuccess = () => {
      const cursor = scan.result;
      if (!cursor) return resolve(items);
      const { id, payload, createdAt, attempts, nextAttemptAt, lastStatusCode, authRevoked } = cursor.value as OutboxRecord;
      items.push({
        id, provider: payload.provider, title: payload.title ?? payload.sessionId, createdAt, attempts, nextAttemptAt,
        ...(lastStatusCode === undefined ? {} : { lastStatusCode }), ...(authRevoked ? { authRevoked } : {}),
      });
      cursor.continue();
    };
  }));
}

export function retryRecord(id: string): Promise<void> {
  return updateRecord(id, { nextAttemptAt: 0, authRevoked: false });
}

export async function retryAllRecords(): Promise<void> {
  await transaction("readwrite", (store) => new Promise<void>((resolve, reject) => {
    const scan = store.openCursor();
    scan.onerror = () => reject(scan.error);
    scan.onsuccess = () => {
      const cursor = scan.result;
      if (!cursor) return resolve();
      if (cursor.value.nextAttemptAt > Date.now() || cursor.value.authRevoked) {
        cursor.update({ ...cursor.value, nextAttemptAt: cursor.value.createdAt, authRevoked: false });
      }
      cursor.continue();
    };
  }));
}

export async function outboxCount(): Promise<number> {
  return transaction("readonly", (store) => requestResult(store.count()));
}
