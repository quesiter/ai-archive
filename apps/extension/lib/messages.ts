import type { CapturePayloadV1, DeviceKind, Provider } from "@chatarchive/contracts";
import type { ContextCapsule } from "./handoff";
import type { NativeConversationReadDiagnostic } from "./native-conversation";

export const READ_ONLY_TOKEN_PREFIX = "chatarchive_ro_";

export type ExtensionMessage =
  | { type: "enqueueCapture"; payload: CapturePayloadV1; batch?: { itemId: string; operationId: string } }
  | { type: "startBatchCapture"; operationId: string; itemId: string; sessionId: string }
  | { type: "getBatchCaptureState"; operationId: string }
  | { type: "cancelBatchCapture"; operationId: string }
  | { type: "captureState"; state: CaptureUiState }
  | { type: "flushOutbox" }
  | { type: "getOutbox" }
  | { type: "getOutboxCount" }
  | { type: "syncSitePermissions" }
  | { type: "adapterCheck"; provider: Provider; matched: boolean }
  | { type: "retryOutboxItem"; id: string }
  | { type: "removeOutboxItem"; id: string }
  | { type: "retryAllOutbox" }
  | {
      type: "pairDevice";
      code: string;
      kind: DeviceKind;
    }
  | { type: "manualCapture"; sessionId: string | null; pageUrl: string }
  | { type: "manualCaptureAndDelete"; sessionId: string; pageUrl: string }
  | { type: "archiveOriginal"; upload: import("./originals").OriginalUpload }
  | { type: "forceFullCapture"; reason: "incremental_base_mismatch" }
  | { type: "getContentState" }
  | { type: "recallSearch"; q: string; limit?: number }
  | { type: "recallProjects" }
  | { type: "recallProjectContext"; projectId: string }
  | { type: "saveHandoffCapsule"; capsule: ContextCapsule }
  | { type: "getHandoffCapsule" };

export interface CaptureUiState {
  status:
    | "idle"
    | "scanning"
    | "checking"
    | "waiting"
    | "skipped"
    | "queued"
    | "syncing"
    | "complete"
    | "partial"
    | "failed";
  provider?: string;
  sessionId?: string;
  triggerReason?: string;
  captureMode?: "full" | "append" | "import";
  messageCount?: number;
  archiveMessageCount?: number;
  archiveCompleteness?: "complete" | "partial";
  outboxCount?: number;
  message?: string;
  incompleteReason?: string;
  cleanupBlocked?: boolean;
  updatedAt: string;
}

export interface ExtensionSettings {
  serverUrl?: string;
  deviceId?: string;
  deviceToken?: string;
  deviceName?: string;
  pausedHosts?: Record<string, boolean>;
  showFloatingIndicator?: boolean;
  lastStatus?: CaptureUiState;
  lastManualCapture?: CaptureUiState;
  nativeReadDiagnostic?: NativeConversationReadDiagnostic & { updatedAt: string };
  authRevoked?: boolean;
  readOnlyToken?: string;
  batchStatus?: { message: string; jobId?: string; updatedAt: string };
}
