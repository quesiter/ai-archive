import { createHash } from "node:crypto";
import type { CaptureMessage, CaptureSnapshotV1 } from "@chatarchive/contracts";
import type { MergeEvidence } from "../schema.js";
import { sanitizeDatabaseText } from "./text-safety.js";

function normalizedSegmentContent(type: string, content: string): string {
  const normalized = sanitizeDatabaseText(content).replace(/\r+\n/g, "\n");
  return type === "code" ? normalized : normalized.trim();
}

export function messageFingerprint(message: CaptureMessage): string {
  const canonical = JSON.stringify({
    externalMessageId: message.externalMessageId ?? null,
    role: message.role,
    segments: message.segments.map((segment) => ({
      type: segment.type,
      content: normalizedSegmentContent(segment.type, segment.content),
      href: segment.href ?? null,
      language: segment.language ?? null,
    })),
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export function legacySnapshotHash(snapshot: CaptureSnapshotV1): string {
  const canonical = JSON.stringify({
    provider: snapshot.provider,
    sessionId: snapshot.sessionId,
    branchFingerprint: snapshot.branchFingerprint,
    completeness: snapshot.completeness,
    messages: [...snapshot.messages]
      .sort((left, right) => left.ordinal - right.ordinal)
      .map((message) => ({
        ordinal: message.ordinal,
        role: message.role,
        segments: message.segments.map((segment) => ({
          type: segment.type,
          content: normalizedSegmentContent(segment.type, segment.content),
          href: segment.href ?? null,
          language: segment.language ?? null,
        })),
      })),
  });
  return createHash("sha256").update(canonical).digest("hex");
}

/** Stable revision identity: content identity plus the captured title/URL. */
export function revisionIdentityHash(snapshot: CaptureSnapshotV1): string {
  return revisionIdentityFromSnapshotHash(snapshot, snapshotHash(snapshot));
}

export function revisionIdentityFromSnapshotHash(snapshot: CaptureSnapshotV1, hash: string): string {
  return createHash("sha256").update(JSON.stringify({
    snapshotHash: hash,
    title: snapshot.title ?? null,
    canonicalUrl: snapshot.canonicalUrl ?? null,
  })).digest("hex");
}

/**
 * Hashes the exact reconstructable archive facts. This is deliberately
 * separate from snapshotHash, whose stable identity semantics ignore mutable
 * capture metadata for deduplication.
 */
function integrityMetadata(snapshot: CaptureSnapshotV1, evidence?: MergeEvidence) {
  return {
    schemaVersion: snapshot.schemaVersion,
    provider: snapshot.provider,
    sessionId: snapshot.sessionId,
    branchFingerprint: snapshot.branchFingerprint,
    title: snapshot.title ?? null,
    canonicalUrl: snapshot.canonicalUrl ?? null,
    adapterVersion: snapshot.adapterVersion,
    capturedAt: new Date(snapshot.capturedAt).toISOString(),
    captureMode: snapshot.captureMode,
    triggerReason: snapshot.triggerReason ?? null,
    baseRevisionId: snapshot.baseRevisionId ?? null,
    baseMessageCount: snapshot.baseMessageCount ?? null,
    completeness: {
      status: snapshot.completeness.status,
      topReached: snapshot.completeness.topReached,
      bottomReached: snapshot.completeness.bottomReached,
      stable: snapshot.completeness.stable,
      reason: snapshot.completeness.reason ?? null,
    },
    ...(evidence ? { reportedTokenUsage: snapshot.tokenUsage ?? null, mergeEvidence: {
      variants: evidence.variants.map((message) => ({
        ordinal: message.ordinal, externalMessageId: message.externalMessageId ?? null,
        role: message.role, model: message.model ?? null,
        createdAt: message.createdAt ? new Date(message.createdAt).toISOString() : null,
        segments: message.segments.map((segment) => ({
          type: segment.type, content: normalizedSegmentContent(segment.type, segment.content),
          href: segment.href ?? null, language: segment.language ?? null,
        })),
      })),
      warnings: evidence.warnings,
      ...(evidence.sourceReview ? { sourceReview: {
        version: evidence.sourceReview.version, source: evidence.sourceReview.source,
        ...(evidence.sourceReview.contentComplete !== undefined ? { contentComplete: evidence.sourceReview.contentComplete } : {}),
        ...(evidence.sourceReview.captureComplete !== undefined ? { captureComplete: evidence.sourceReview.captureComplete } : {}),
        sessionId: evidence.sourceReview.sessionId, verifiedAt: evidence.sourceReview.verifiedAt,
        sourceUrl: evidence.sourceReview.sourceUrl, currentMessageIds: evidence.sourceReview.currentMessageIds,
        inactiveMessages: evidence.sourceReview.inactiveMessages.map((message) => ({
          messageId: message.messageId, replacedByMessageId: message.replacedByMessageId,
        })),
        ...(evidence.sourceReview.inactiveAnonymousBodies !== undefined
          ? { inactiveAnonymousBodies: evidence.sourceReview.inactiveAnonymousBodies } : {}),
        selectedBodies: evidence.sourceReview.selectedBodies.map((message) => ({ messageId: message.messageId, bodyHash: message.bodyHash })),
        reviewedBodies: evidence.sourceReview.reviewedBodies.map((message) => ({
          messageId: message.messageId, bodyHash: message.bodyHash, kind: message.kind,
        })),
        ...(evidence.sourceReview.invalidatedByCapture ? { invalidatedByCapture: {
          capturedAt: evidence.sourceReview.invalidatedByCapture.capturedAt,
          reason: evidence.sourceReview.invalidatedByCapture.reason,
        } } : {}),
      } } : {}),
    } } : {}),
  };
}

export function legacyContentIntegrityHash(snapshot: CaptureSnapshotV1, evidence?: MergeEvidence): string {
  const hash = createHash("sha256");
  const serializedMetadata = JSON.stringify(integrityMetadata(snapshot, evidence));
  hash.update(serializedMetadata.slice(0, -1));
  hash.update(',"messages":[');
  const orderedMessages = [...snapshot.messages]
    .sort((left, right) => left.ordinal - right.ordinal);
  for (const [index, message] of orderedMessages.entries()) {
    if (index > 0) hash.update(",");
    hash.update(JSON.stringify({
      ordinal: message.ordinal,
      externalMessageId: message.externalMessageId ?? null,
      role: message.role,
      model: message.model ?? null,
      createdAt: message.createdAt
        ? new Date(message.createdAt).toISOString()
        : null,
      segments: message.segments.map((segment) => ({
        type: segment.type,
        content: normalizedSegmentContent(segment.type, segment.content),
        href: segment.href ?? null,
        language: segment.language ?? null,
      })),
    }));
  }
  hash.update("]}");
  return hash.digest("hex");
}

export interface BodyHashState {
  identity: string;
  integrity: string;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

// Two domain-separated chains let us append without rereading the prefix.
// Identity deliberately omits source IDs and timestamps. Integrity includes
// all reconstructable message fields, including their order and repetition.
const EMPTY_BODY: BodyHashState = {
  identity: digest("archive/body/identity/v2"),
  integrity: digest("archive/body/integrity/v2"),
};

export function bodyHashState(ordered: readonly CaptureMessage[], previous = EMPTY_BODY): BodyHashState {
  let { identity, integrity } = previous;
  for (const message of ordered) {
    const segments = message.segments.map(segment => ({
      type: segment.type, content: normalizedSegmentContent(segment.type, segment.content),
      href: segment.href ?? null, language: segment.language ?? null,
    }));
    const body = digest(JSON.stringify([message.ordinal, message.role, segments]));
    identity = digest(identity + body);
    integrity = digest(integrity + JSON.stringify([body, message.externalMessageId ?? null,
      message.model ?? null, message.createdAt ? new Date(message.createdAt).toISOString() : null]));
  }
  return { identity, integrity };
}

function orderedBody(snapshot: CaptureSnapshotV1) {
  return bodyHashState([...snapshot.messages].sort((a, b) => a.ordinal - b.ordinal));
}

export function snapshotHash(snapshot: CaptureSnapshotV1, state = orderedBody(snapshot)): string {
  const { status, topReached, bottomReached, stable, reason } = snapshot.completeness;
  return digest(JSON.stringify(["archive/snapshot/v2", snapshot.provider, snapshot.sessionId,
    snapshot.branchFingerprint, status, topReached, bottomReached, stable, reason ?? null, state.identity]));
}

export function contentIntegrityHash(snapshot: CaptureSnapshotV1, evidence?: MergeEvidence, state = orderedBody(snapshot)): string {
  const metadata = integrityMetadata(snapshot, evidence);
  const usage = snapshot.tokenUsage;
  if (usage && evidence) metadata.reportedTokenUsage = {
    scope: usage.scope, inputTokens: usage.inputTokens, cachedInputTokens: usage.cachedInputTokens,
    cacheWriteInputTokens: usage.cacheWriteInputTokens, outputTokens: usage.outputTokens,
    reasoningOutputTokens: usage.reasoningOutputTokens, totalTokens: usage.totalTokens,
  };
  return digest(JSON.stringify(["archive/integrity/v2", metadata, state.integrity]));
}

export function archiveHashes(snapshot: CaptureSnapshotV1, evidence: MergeEvidence, state: BodyHashState) {
  const identity = snapshotHash(snapshot, state);
  return {
    bodyHashState: state, snapshotHash: identity, revisionIdentityHash: revisionIdentityFromSnapshotHash(snapshot, identity),
    contentIntegrityHash: contentIntegrityHash(snapshot, evidence, state),
  };
}

