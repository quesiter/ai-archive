import { createHash } from "node:crypto";
import { WorkingDirectorySchema, type CaptureMessage, type CaptureSnapshotV1, type MessageSegment } from "@chatarchive/contracts";
import { Proto } from "./antigravity-protobuf.js";

export const ANTIGRAVITY_ADAPTER_VERSION = "antigravity-sqlite-v1";
const stepStatuses: Record<number, string> = {
  0: "unspecified", 1: "pending", 2: "running", 3: "completed", 6: "cancelled",
  7: "error", 8: "generating", 9: "waiting", 11: "queued", 12: "interrupted",
};

export interface AntigravityStep {
  idx: number;
  step_type: number;
  status: number;
  step_format: number;
  step_payload: Uint8Array | null;
}

export interface AntigravitySummary {
  title?: string;
  parent_conversation_id?: string;
}

export class EmptyAntigravityTranscriptError extends Error {
  constructor(readonly sessionId: string) {
    super("Antigravity transcript contains no readable messages");
    this.name = "EmptyAntigravityTranscriptError";
  }
}

function timestamp(value: Proto): string | undefined {
  if (!value.has(1)) return undefined;
  const seconds = value.number(1);
  const nanos = value.number(2);
  if (nanos >= 1_000_000_000) return undefined;
  const date = new Date(seconds * 1_000 + Math.floor(nanos / 1_000_000));
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function directoryFromUri(uri: string): string | undefined {
  try {
    const url = new URL(uri);
    if (url.protocol !== "file:") return undefined;
    const path = decodeURIComponent(url.pathname);
    const value = url.hostname && url.hostname !== "localhost" ? `\\\\${url.hostname}${path.replaceAll("/", "\\")}`
      : /^\/[A-Za-z]:\//.test(path) ? path.slice(1).replaceAll("/", "\\") : path;
    const parsed = WorkingDirectorySchema.safeParse(value);
    return parsed.success ? parsed.data : undefined;
  } catch { return undefined; }
}

/** Fields verified against Google's installed Antigravity 2.35.2 descriptors:
 * CortexStepUserInput, CortexStepPlannerResponse, CortexStepMetadata,
 * CortexStepGeneric and CortexTrajectoryMetadata. step_format=0 stores the
 * whole step, not just its oneof payload. Never recursively extract strings:
 * those include credentials, binary media, signatures and hidden model context.
 */
export function parseAntigravitySteps(input: {
  sessionId: string;
  steps: AntigravityStep[];
  summary?: AntigravitySummary;
  trajectoryMetadata?: Uint8Array;
  capturedAt: Date;
}): CaptureSnapshotV1 {
  if (!input.sessionId || input.sessionId.length > 1_024) throw new Error("Invalid Antigravity session ID");
  const messages: CaptureMessage[] = [];
  const reasons = new Set<string>();
  const seen = new Set<number>();
  let stable = true;
  let damaged = false;
  let parentSessionId = input.summary?.parent_conversation_id;
  let workingDirectory: string | undefined;
  try {
    const metadata = new Proto(input.trajectoryMetadata);
    parentSessionId ||= metadata.string(5);
    const uris = metadata.blobs(7).map(value => new TextDecoder("utf-8", { fatal: true }).decode(value));
    uris.push(...metadata.blobs(1).map(value => new Proto(value).string(1)));
    const directories = [...new Set(uris.map(directoryFromUri).filter((value): value is string => Boolean(value)))];
    if (directories.length === 1) workingDirectory = directories[0];
  } catch { reasons.add("Unreadable Antigravity workspace metadata"); }

  for (const row of [...input.steps].sort((a, b) => a.idx - b.idx)) {
    try {
      if (!Number.isSafeInteger(row.idx) || row.idx < 0 || seen.has(row.idx)) throw new Error("Invalid step index");
      seen.add(row.idx);
      // Invalidated/cleared steps are no longer part of the displayed trajectory.
      if (row.status === 4 || row.status === 5) continue;
      if (row.step_format !== 0 || !(row.step_payload instanceof Uint8Array)) throw new Error("Unsupported step encoding");
      const step = new Proto(row.step_payload);
      if (step.number(1) !== row.step_type || step.number(4) !== row.status) throw new Error("Inconsistent step metadata");
      if (![3, 6, 7, 12].includes(row.status)) {
        stable = false;
        reasons.add("Antigravity is still updating this conversation");
      }
      const meta = step.message(5);
      const model = meta.message(24).string(20) || meta.message(24).string(8);
      const createdAt = timestamp(meta.message(1));
      const segments: MessageSegment[] = [];
      const add = (type: MessageSegment["type"], content: string) => {
        if (!content.trim()) return;
        for (let offset = 0; offset < content.length; offset += 1_800_000) segments.push({ type, content: content.slice(offset, offset + 1_800_000) });
      };
      let role: CaptureMessage["role"];
      if (row.step_type === 14) {
        role = "user";
        if (!step.has(19)) throw new Error("Missing user input");
        const body = step.message(19);
        add("text", body.string(2) || body.blobs(3).map(item => new Proto(item).string(1)).filter(Boolean).join("\n") || body.string(1));
        if (body.has(5) || body.has(9) || body.has(7) || body.has(10) || body.has(11) ||
            body.blobs(3).some(item => new Proto(item).has(2))) {
          reasons.add("Antigravity attachments or contextual references are not included");
          if (!segments.length) add("text", "[Antigravity attachment or contextual reference]");
        }
      } else if (row.step_type === 15) {
        role = "assistant";
        if (!step.has(20)) throw new Error("Missing planner response");
        const body = step.message(20);
        add("reasoning", body.string(3));
        add("text", body.string(8) || body.string(1));
        const tools = body.blobs(7).map(value => new Proto(value).string(2)).filter(Boolean);
        if (tools.length) add("tool_status", tools.map(name => `Tool: ${name.slice(0, 256)}`).join("\n"));
        if (body.has(20)) {
          reasons.add("Antigravity generated media is not included");
          if (!segments.length) add("text", "[Antigravity generated media]");
        }
        // raw_thinking and provider signatures are deliberately not displayed.
      } else if (row.step_type === 101) {
        role = "system";
        add("text", step.message(114).string(1));
      } else if (row.step_type === 17) {
        role = "system";
        const body = step.message(24);
        // Only the user-visible error; full diagnostics can include requests.
        if (body.number(5) === 0) continue;
        const error = body.message(3);
        add("text", error.string(1) || error.string(2));
      } else if (row.step_type === 132 || meta.has(4)) {
        role = "tool";
        const call = meta.message(4);
        const result = row.step_type === 132 ? step.message(140).message(2) : new Proto();
        const render = result.message(3);
        const name = render.string(1) || meta.string(30) || call.string(2) || `Antigravity tool ${row.step_type}`;
        const output = render.string(2) || result.string(1);
        add("tool_status", `${name.slice(0, 1_200)} (${stepStatuses[row.status] ?? "unknown"})${output ? `\n${output.slice(0, 600)}` : ""}`);
        if (row.step_type !== 132) reasons.add("Some Antigravity tools are available as status summaries only");
      } else if ([1, 2, 23].includes(row.step_type)) {
        continue; // Internal dummy/finish/checkpoint markers have no chat body.
      } else {
        reasons.add(`Unsupported Antigravity step type ${row.step_type}`);
        continue;
      }
      if (!segments.length) {
        // Empty streaming steps are retried when the database/WAL changes.
        if (row.status === 3) reasons.add(`Antigravity step ${row.idx} has no supported display content`);
        continue;
      }
      messages.push({
        externalMessageId: `antigravity:${row.idx}`, ordinal: messages.length, role, segments,
        ...(createdAt ? { createdAt } : {}), ...(model ? { model: model.slice(0, 256) } : {}),
      });
    } catch {
      damaged = true;
      reasons.add(`Unreadable Antigravity step ${row.idx}`);
    }
  }
  if (!messages.length) throw new EmptyAntigravityTranscriptError(input.sessionId);
  const title = input.summary?.title || messages.find(message => message.role === "user")?.segments.find(segment => segment.type === "text")?.content;
  return {
    schemaVersion: 1, provider: "antigravity", sessionId: input.sessionId,
    branchFingerprint: createHash("sha256").update(`antigravity:${input.sessionId}`).digest("hex"),
    adapterVersion: ANTIGRAVITY_ADAPTER_VERSION, capturedAt: input.capturedAt.toISOString(),
    captureMode: "import", triggerReason: "local_file_rewritten",
    ...(title ? { title: title.slice(0, 2_048) } : {}),
    ...(parentSessionId && parentSessionId !== input.sessionId && parentSessionId.length <= 1_024 ? { parentSessionId } : {}),
    ...(workingDirectory ? { workingDirectory } : {}),
    completeness: {
      status: reasons.size ? "partial" : "complete", topReached: !damaged, bottomReached: !damaged && stable, stable,
      ...(reasons.size ? { reason: [...reasons].join("; ").slice(0, 1_000) } : {}),
    },
    messages,
  };
}
