import { expect, it } from "vitest";
import type { CaptureSnapshotV1 } from "@chatarchive/contracts";
import { verifyBranch, sourceDeletionBlocker } from "../lib/source-cleanup";
import type { CaptureReceipt } from "../lib/capture-result";

it("agrees with the server 6+2 receipt without granting a physical append baseline", async () => {
  const rows = Array.from({length: 8}, (_, ordinal) => ({
    externalMessageId: "00000000-0000-4000-8000-" + String(ordinal).padStart(12, "0"),
    ordinal, role: ordinal % 2 ? "assistant" as const : "user" as const,
    segments: [{ type: "text" as const, content: "Message " + ordinal }],
  }));
  const source = { provider: "chatgpt", sourceKind: "chatgpt_current_branch",
    sessionId: "order-evidence", capturedAt: "2026-10-08T00:00:00.000Z", messages: rows.slice(0,6),
    captureMode: "full", triggerReason: "manual_retry",
    completeness: { status: "complete", topReached: true, bottomReached: true, stable: true }
  } as CaptureSnapshotV1;
  const receipt: CaptureReceipt = { revisionId: "r", messageCount: 6, archiveMessageCount: 8,
    completeness: "partial", archiveCompleteness: "complete", branchProof: {
      version: 2, sessionId: source.sessionId, capturedAt: source.capturedAt, inactiveCount: 2,
      digest: "249be79c7074ecc5af2325d14eae7e878e9273873fbf557342c0d3ab94cbdc44" } };
  expect(sourceDeletionBlocker(source, receipt)).toBeTruthy();
  const verified = await verifyBranch(source, receipt);
  expect(verified).toBe(true);
  expect(sourceDeletionBlocker(source, receipt, false, false, verified)).toBeUndefined();
  expect(await verifyBranch(source, { ...receipt, archiveMessageCount: 7 })).toBe(false);
  expect(await verifyBranch({ ...source, capturedAt: "later" }, receipt)).toBe(false);
  expect(await verifyBranch({ ...source, messages: [...source.messages].reverse() }, receipt)).toBe(false);
  expect(await verifyBranch(source, { ...receipt, archiveCompleteness: "partial" })).toBe(false);
  source.messages[0]!.segments[0]!.content += " later edit";
  expect(await verifyBranch(source, receipt)).toBe(false);
  expect(receipt.completeness).toBe("partial");
});
