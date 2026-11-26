import { and, asc, gt, inArray, isNull, sql } from "drizzle-orm";
import { db } from "../db.js";
import { messages, messageSegments } from "../schema.js";
import { messageFingerprint } from "./capture-hashes.js";

// Upgrade legacy messages in bounded transactions. Old immutable receipts and
// integrity hashes are intentionally independent of this derived index.
export async function backfillMessageFingerprints() {
  let cursor: string | undefined;
  while (true) {
    const next = await db.transaction(async tx => {
      const page = await tx.select({ id: messages.id, ordinal: messages.ordinal, role: messages.role,
        externalMessageId: messages.externalMessageId }).from(messages)
        .where(and(isNull(messages.fingerprint), cursor ? gt(messages.id, cursor) : undefined))
        .orderBy(asc(messages.id)).limit(32).for("update");
      if (!page.length) return null;
      const segments = await tx.select().from(messageSegments).where(inArray(messageSegments.messageId, page.map(m => m.id)))
        .orderBy(asc(messageSegments.messageId), asc(messageSegments.ordinal));
      const byMessage = new Map<string, typeof segments>();
      for (const segment of segments) {
        const group = byMessage.get(segment.messageId);
        if (group) group.push(segment);
        else byMessage.set(segment.messageId, [segment]);
      }
      const fingerprints = page.map(message => messageFingerprint({
        ordinal: message.ordinal, role: message.role, externalMessageId: message.externalMessageId ?? undefined,
        segments: (byMessage.get(message.id) ?? []).map(s => ({
          type: s.type, content: s.content, href: s.href ?? undefined, language: s.language ?? undefined,
        })),
      }));
      await tx.execute(sql`update messages m set fingerprint = v.fingerprint from
        unnest(${sql.param(page.map(m => m.id))}::uuid[], ${sql.param(fingerprints)}::text[]) as v(id, fingerprint)
        where m.id = v.id`);
      return page.at(-1)!.id;
    });
    if (!next) return;
    cursor = next;
  }
}
