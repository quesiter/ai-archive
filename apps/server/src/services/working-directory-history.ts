import { and, eq, isNull, sql } from "drizzle-orm";
import { WorkingDirectorySchema } from "@chatarchive/contracts";
import { z } from "zod";
import { db } from "../db.js";
import { conversations } from "../schema.js";
import { loadEnabledCustomRedactionRules, redactSensitiveTextForStorage } from "./redaction.js";
import { normalizeWorkingDirectory } from "./project-merge-directories.js";

export const WorkingDirectoryHistorySchema = z.object({
  directories: z.array(z.object({ provider: z.enum(["codex", "claude_code"]),
    sessionId: z.string().min(1).max(1_024), workingDirectory: WorkingDirectorySchema })).min(1).max(500),
});

/** Fill missing native source metadata without creating, restoring or rewriting archives. */
export async function backfillHistoryWorkingDirectories(raw: unknown, deviceId: string) {
  const input = WorkingDirectoryHistorySchema.parse(raw);
  const rules = await loadEnabledCustomRedactionRules();
  return db.transaction(async (tx) => {
    for (const key of [...new Set(input.directories.map((item) => `conversation:${item.provider}:${item.sessionId}`))].sort()) {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
    }
    const result = { updated: 0, unchanged: 0, notFound: 0, rejected: 0 };
    for (const item of input.directories) {
      const [conversation] = await tx.select({ id: conversations.id, workingDirectory: conversations.workingDirectory })
        .from(conversations).where(and(eq(conversations.provider, item.provider), eq(conversations.externalSessionId, item.sessionId), isNull(conversations.deletedAt),
          sql`exists (select 1 from conversation_revisions ownership where ownership.conversation_id = ${conversations.id}
            and ownership.source_device_id = ${deviceId}::uuid)`)).limit(1);
      if (!conversation) { result.notFound += 1; continue; }
      const directory = redactSensitiveTextForStorage(item.workingDirectory, rules).text;
      if (!directory || directory !== item.workingDirectory) { result.rejected += 1; continue; }
      if (conversation.workingDirectory && normalizeWorkingDirectory(conversation.workingDirectory) === normalizeWorkingDirectory(directory)) { result.unchanged += 1; continue; }
      if (conversation.workingDirectory) { result.rejected += 1; continue; }
      await tx.update(conversations).set({ workingDirectory: directory }).where(eq(conversations.id, conversation.id));
      result.updated += 1;
    }
    return result;
  });
}
