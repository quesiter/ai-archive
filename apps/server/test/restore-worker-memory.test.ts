import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  job: {} as Record<string, unknown>,
  canClaim: true,
  open: vi.fn(),
  readFile: vi.fn(),
  unlink: vi.fn(),
  restore: vi.fn(),
  rebuild: vi.fn(),
}));

vi.mock("node:fs", async original => ({
  ...await original<typeof import("node:fs")>(),
  createReadStream: mocks.open,
}));
vi.mock("node:fs/promises", async original => ({
  ...await original<typeof import("node:fs/promises")>(),
  stat: async () => ({ size: 100 }),
  readFile: mocks.readFile,
  unlink: mocks.unlink,
}));
vi.mock("../src/db.js", () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ ...mocks.job }] }) }) }),
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: () => {
          const changed = !values.startedAt || mocks.canClaim;
          if (changed) Object.assign(mocks.job, values);
          return { returning: async () => changed ? [{ id: mocks.job.id }] : [] };
        },
      }),
    }),
  },
}));
vi.mock("../src/config.js", () => ({ config: {} }));
vi.mock("../src/services/backup-stream.js", () => ({
  restoreBackupStream: mocks.restore, rebuildRestoredArchive: mocks.rebuild,
}));
vi.mock("../src/services/archive-integrity.js", () => ({
  checkArchiveIntegrity: async () => ({ ok: true, errors: [] }),
}));
vi.mock("../src/services/operation-log.js", () => ({
  safeStoredError: (error: Error) => error.message,
  writeOperationLog: async () => undefined,
}));

import { processRestoreJob } from "../src/services/restore.js";

beforeEach(() => {
  vi.resetAllMocks();
  mocks.canClaim = true;
  mocks.job = {
    id: "restore-job", filename: "backup.ndjson.gz", stagedPath: "/staging/fixture.backup",
    status: "queued", factsCommittedAt: null, stagedDeletedAt: null,
  };
  mocks.open.mockReturnValue(Readable.from(["archive"]));
  mocks.restore.mockResolvedValue({ counts: {}, warnings: [] });
  mocks.rebuild.mockResolvedValue(0);
});

describe("streaming restore worker", () => {
  it("passes a single file stream to validation and restore", async () => {
    await processRestoreJob("restore-job");
    expect(mocks.open).toHaveBeenCalledExactlyOnceWith("/staging/fixture.backup");
    expect(mocks.restore).toHaveBeenCalledExactlyOnceWith("backup.ndjson.gz", mocks.open.mock.results[0]?.value,
      expect.objectContaining({ restoreJobId: "restore-job" }));
    expect(mocks.readFile).not.toHaveBeenCalled();
    expect(mocks.job.status).toBe("completed");
    expect(mocks.unlink).toHaveBeenCalledExactlyOnceWith("/staging/fixture.backup");
  });

  it("keeps the staged file when the streaming verification rejects it", async () => {
    const failure = new Error("Incomplete backup");
    mocks.restore.mockRejectedValue(failure);
    await expect(processRestoreJob("restore-job")).rejects.toBe(failure);
    expect(mocks.job).toMatchObject({ status: "failed", factsCommittedAt: null, stagedDeletedAt: null, error: failure.message });
    expect(mocks.unlink).not.toHaveBeenCalled();
  });

  it("does not reopen a restore already claimed by another worker", async () => {
    mocks.canClaim = false;
    await processRestoreJob("restore-job");
    expect(mocks.open).not.toHaveBeenCalled();
    expect(mocks.restore).not.toHaveBeenCalled();
  });

  it("resumes from the facts checkpoint without requiring the staged file", async () => {
    Object.assign(mocks.job, { factsCommittedAt: new Date(), status: "recovery_required" });
    await processRestoreJob("restore-job");
    expect(mocks.open).not.toHaveBeenCalled();
    expect(mocks.readFile).not.toHaveBeenCalled();
    expect(mocks.restore).not.toHaveBeenCalled();
    expect(mocks.rebuild).toHaveBeenCalledOnce();
    expect(mocks.job.status).toBe("completed");
  });
});
