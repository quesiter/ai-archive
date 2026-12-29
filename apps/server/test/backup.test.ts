import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { closeDatabase } from "../src/db.js";
import {
  BACKUP_FORMAT,
  parseBackupArchive,
  prepareRestoredBackupTables,
  sanitizeRestoredBackupTables,
} from "../src/services/backup.js";

const gzipAsync = promisify(gzip);

function backupEnvelope() {
  return {
    format: BACKUP_FORMAT,
    schemaVersion: 1,
    exportedAt: "2026-07-26T00:00:00.000Z",
    metadata: {
      appVersion: "test",
      masterKeyFingerprint: "0123456789abcdef",
    },
    tables: {
      settings: [
        {
          key: "classification.runMode",
          value: "economy",
          encrypted: false,
          updatedAt: "2026-07-26T00:00:00.000Z",
        },
      ],
    },
  };
}

afterAll(async () => {
  await closeDatabase();
});

describe("backup archive parsing", () => {
  it("preserves valid native source directories and drops invalid or redacted directory identities", () => {
    const result = sanitizeRestoredBackupTables({ conversations: [
      { id: "valid", workingDirectory: "F:\\AI_IDE\\ChatArchive" },
      { id: "invalid", workingDirectory: "relative/repo" },
      { id: "private", workingDirectory: "/private/secret-repo" },
    ], redactionRules: [{ pattern: "secret-repo", replacement: "[REDACTED]", enabled: true }] });
    expect(result.conversations?.map((row) => row.workingDirectory)).toEqual(["F:\\AI_IDE\\ChatArchive", null, null]);
  });
  it("restores batch queues paused and invalidates in-flight browser leases", () => {
    const restored = prepareRestoredBackupTables({ recaptureJobs: [{ id: "j", status: "running" }, { id: "done", status: "completed" }],
      recaptureItems: [{ jobId: "j", status: "running", leaseToken: "old", leaseExpiresAt: "later" }, { jobId: "done", status: "complete" }] });
    expect(restored.tables.recaptureJobs?.map(row => row.status)).toEqual(["paused", "completed"]);
    expect(restored.tables.recaptureItems?.[0]).toMatchObject({ status: "pending", leaseToken: null, leaseExpiresAt: null, startedAt: null });
    expect(restored.tables.recaptureItems?.[1]?.status).toBe("complete");
  });
  it("preserves accumulated evidence and immutable receipts while defaulting legacy fields", () => {
    const evidence = { variants: [{ ordinal: 1, role: "assistant", segments: [{ type: "text", content: "Earlier answer" }] }], warnings: [{ type: "content", messageIds: ["answer"] }] };
    const receipt = { conversationId: "conversation", revisionId: "canonical", messageCount: 2, archiveMessageCount: 4 };
    const prepared = prepareRestoredBackupTables({
      conversationRevisions: [{ id: "canonical", isAccumulated: true, mergeEvidence: evidence }, { id: "legacy" }],
      captureRuns: [{ id: "new", requestHash: "a".repeat(64), receipt }, { id: "legacy" }],
    });
    expect(prepared.tables.conversationRevisions?.[0]).toMatchObject({ isAccumulated: true, mergeEvidence: evidence });
    expect(prepared.tables.conversationRevisions?.[1]).toMatchObject({ isAccumulated: false, mergeEvidence: { variants: [], warnings: [] } });
    expect(prepared.tables.captureRuns?.[0]).toMatchObject({ requestHash: "a".repeat(64), receipt });
    expect(prepared.tables.captureRuns?.[1]).toMatchObject({ requestHash: null, receipt: null });
  });

  it("redacts retained alternate observations and invalidates their content integrity proof", () => {
    const result = sanitizeRestoredBackupTables({
      conversationRevisions: [{ id: "canonical", isAccumulated: true, contentIntegrityHash: "old-proof",
        mergeEvidence: { variants: [{ ordinal: 0, role: "assistant", segments: [{ type: "text", content: "password=DemoOnly_123" }] }], warnings: [] } }],
    });
    expect(JSON.stringify(result.conversationRevisions?.[0]?.mergeEvidence)).not.toContain("DemoOnly_123");
    expect(result.conversationRevisions?.[0]?.contentIntegrityHash).toBeNull();
  });
  it("preserves parent session links through backup parsing and restore preparation", async () => {
    const envelope = {
      ...backupEnvelope(),
      tables: { conversations: [
        { id: "root", provider: "codex", externalSessionId: "root-session" },
        { id: "child", provider: "codex", externalSessionId: "child-session", parentExternalSessionId: "root-session" },
      ] },
    };
    const parsed = await parseBackupArchive("backup.json", Buffer.from(JSON.stringify(envelope)));
    const prepared = prepareRestoredBackupTables(parsed.tables);
    const restored = sanitizeRestoredBackupTables(prepared.tables);
    expect(restored.conversations?.[1]?.parentExternalSessionId).toBe("root-session");
    expect(restored.conversations?.[0]?.parentExternalSessionId).toBeUndefined();
  });

  it("accepts gzip-compressed backup JSON", async () => {
    const envelope = backupEnvelope();
    const parsed = await parseBackupArchive(
      "backup.json.gz",
      await gzipAsync(Buffer.from(JSON.stringify(envelope))),
    );

    expect(parsed.format).toBe("chatarchive.backup.v1");
    expect(parsed.tables.settings).toHaveLength(1);
  });

  it("accepts plain JSON backup files with a UTF-8 BOM", async () => {
    const envelope = backupEnvelope();
    const parsed = await parseBackupArchive(
      "backup.json",
      Buffer.from(`\uFEFF${JSON.stringify(envelope)}`),
    );

    expect(parsed.metadata.masterKeyFingerprint).toBe("0123456789abcdef");
  });

  it("rejects archives with an unknown format", async () => {
    const invalid = {
      ...backupEnvelope(),
      format: "not-chatarchive",
    };

    await expect(
      parseBackupArchive("backup.json", Buffer.from(JSON.stringify(invalid))),
    ).rejects.toThrow();
  });

  it("rejects unknown backup tables", async () => {
    const invalid = {
      ...backupEnvelope(),
      tables: { ...backupEnvelope().tables, users: [] },
    };
    await expect(
      parseBackupArchive("backup.json", Buffer.from(JSON.stringify(invalid))),
    ).rejects.toThrow(/Unknown backup table/);
  });

  it("accepts legacy Knowledge tables and strips them with a compatibility warning", async () => {
    const legacy = {
      ...backupEnvelope(),
      tables: {
        ...backupEnvelope().tables,
        knowledgeItems: [{ id: "legacy-item" }],
        backgroundTasks: [
          { id: "old", kind: "knowledge_rebuild" },
          { id: "keep", kind: "classification" },
        ],
      },
    };
    const parsed = await parseBackupArchive(
      "backup.json",
      Buffer.from(JSON.stringify(legacy)),
    );
    const prepared = prepareRestoredBackupTables(parsed.tables);

    expect(prepared.tables.knowledgeItems).toBeUndefined();
    expect(prepared.tables.backgroundTasks).toEqual([
      { id: "keep", kind: "classification" },
    ]);
    expect(prepared.warnings.join(" ")).toMatch(/未导入/);
  });

  it("preserves current decision history and locks separately from obsolete knowledge tables", async () => {
    const history = [{ projectId: "p", id: "old", status: "superseded", supersededById: "new" },
      { projectId: "p", id: "new", decisionState: "terminated", evidenceMessageId: "m", locked: true }];
    const archive = { ...backupEnvelope(), tables: {
      projects: [{ id: "p", name: "旧项目" }], projectKnowledgeItems: history,
    } };
    const parsed = await parseBackupArchive("backup.json", Buffer.from(JSON.stringify(archive)));
    const { tables } = prepareRestoredBackupTables(parsed.tables);
    expect(tables.projectKnowledgeItems).toEqual(history);
    expect(tables.projects?.[0]?.knowledgeExtractionStatus).toBeNull();
  });

  it("redacts archived message secrets before backup rows are restored", () => {
    const sanitized = sanitizeRestoredBackupTables({
      redactionRules: [],
      messageSegments: [
        {
          id: "11111111-1111-1111-1111-111111111111",
          messageId: "33333333-3333-3333-3333-333333333333",
          content: "password=DemoOnly_123",
          href: "https://example.com/path?api_key=DemoOnlyKey",
        },
      ],
      conversationRevisions: [
        {
          id: "22222222-2222-2222-2222-222222222222",
          searchText: "Authorization: Bearer DemoOnlyTokenValue",
          contentIntegrityHash: "previous-integrity-hash",
        },
      ],
      messages: [
        {
          id: "33333333-3333-3333-3333-333333333333",
          revisionId: "22222222-2222-2222-2222-222222222222",
        },
      ],
      savedSearches: [
        {
          id: "44444444-4444-4444-4444-444444444444",
          name: "Secrets",
          normalizedName: "secrets",
          query: { q: "password=DemoOnly_123" },
        },
      ],
    });

    expect(sanitized.messageSegments?.[0]?.content).not.toContain("DemoOnly_123");
    expect(sanitized.messageSegments?.[0]?.href).not.toContain("DemoOnlyKey");
    expect(sanitized.conversationRevisions?.[0]?.searchText).not.toContain(
      "DemoOnlyTokenValue",
    );
    expect(sanitized.conversationRevisions?.[0]?.contentIntegrityHash).toBeNull();
    expect(JSON.stringify(sanitized.savedSearches?.[0]?.query)).not.toContain(
      "DemoOnly_123",
    );
  });

  it("marks legacy revision metadata and content integrity as unknown", () => {
    const prepared = prepareRestoredBackupTables({
      conversationRevisions: [{ id: "legacy-revision" }],
    });
    expect(prepared.tables.conversationRevisions?.[0]).toMatchObject({
      metadataCaptured: false,
      revisionIdentityHash: null,
      contentIntegrityHash: null,
    });
  });

  it("normalizes legacy project names and resolves visual duplicates before restore", () => {
    const prepared = prepareRestoredBackupTables({
      projects: [
        { id: "a", name: "项目 A", createdAt: "2026-01-01T00:00:00.000Z" },
        { id: "b", name: "　项目  A ", createdAt: "2026-01-02T00:00:00.000Z" },
      ],
    });
    expect(prepared.tables.projects?.map((row) => row.name)).toEqual([
      "项目 A",
      "项目 A (2)",
    ]);
    expect(new Set(prepared.tables.projects?.map((row) => row.normalizedName)).size).toBe(2);
  });
});
