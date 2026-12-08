import { and, desc, eq, ilike, isNull, or, sql } from "drizzle-orm";
import { db } from "../db.js";
import {
  conversationCodeRefs,
  conversationProjects,
  conversationRevisions,
  conversationSummaries,
  conversations,
  messageSegments,
  messages,
  type CodeRefAction,
} from "../schema.js";
import { literalContainsPattern } from "./search-pattern.js";

export interface ExtractedCodeRef {
  messageId: string | null;
  repoRoot: string | null;
  filePath: string;
  action: CodeRefAction;
  toolName: string | null;
}

const FILE_KEY_NAMES = new Set([
  "file_path",
  "filepath",
  "path",
  "targetfile",
  "target_file",
  "absolutepath",
  "absolute_path",
  "filename",
  "file",
]);

function normalizeSlash(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+$/, "");
}

function inferAction(toolName: string | null, segmentType: string): CodeRefAction {
  const lower = (toolName ?? "").toLowerCase();
  if (/(edit|replace|patch|update|modify|diff)/.test(lower)) return "edit";
  if (/(write|create|save|append)/.test(lower)) return "write";
  if (/(read|view|open|cat|grep|find|list|inspect)/.test(lower)) return "read";
  if (/(run|exec|bash|shell|command|terminal)/.test(lower)) return "command";
  if (segmentType === "tool_call" || segmentType === "tool_result") return "read";
  return "mention";
}

function normalizeCandidatePath(raw: string, repoRoot: string | null): string | null {
  const trimmed = raw.trim().replace(/^["'`]+|["'`]+$/g, "");
  if (!trimmed || trimmed.length > 400) return null;
  if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith("data:")) return null;
  if (!/[/.\\]/.test(trimmed)) return null;
  if (!/\.[a-z0-9]{1,12}$/i.test(trimmed)) return null;
  const normalized = normalizeSlash(trimmed);
  if (repoRoot) {
    const prefix = `${repoRoot}/`;
    if (normalized.toLowerCase().startsWith(prefix.toLowerCase())) {
      const rel = normalized.slice(prefix.length);
      if (rel) return rel;
    }
  }
  return normalized;
}

function collectPathsFromJson(
  node: unknown,
  found: string[],
  depth = 0,
): void {
  if (depth > 5 || found.length > 60 || node == null) return;
  if (Array.isArray(node)) {
    for (const item of node) collectPathsFromJson(item, found, depth + 1);
    return;
  }
  if (typeof node === "object") {
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (FILE_KEY_NAMES.has(k.toLowerCase())) {
        if (typeof v === "string") found.push(v);
        else if (Array.isArray(v)) {
          for (const item of v) {
            if (typeof item === "string") found.push(item);
          }
        }
      } else {
        collectPathsFromJson(v, found, depth + 1);
      }
    }
  }
}

const TEXT_PATH_REGEX =
  /(?:^|[\s(`"'])((?:[A-Za-z]:[\\/]|[./])?(?:[\w.-]+[\\/])+[\w.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|swift|sql|json|yaml|yml|toml|md|css|scss|html|sh|ps1))\b/g;

export function extractCodeRefsFromMessages(
  workingDirectory: string | null | undefined,
  msgs: Array<{
    id?: string | undefined;
    externalMessageId?: string | undefined;
    role: string;
    segments: Array<{ type: string; content: string; toolName?: string | undefined }>;
  }>,
): ExtractedCodeRef[] {
  const repoRoot = workingDirectory ? normalizeSlash(workingDirectory) : null;
  const seen = new Set<string>();
  const results: ExtractedCodeRef[] = [];

  for (const msg of msgs) {
    const messageId = msg.externalMessageId ?? msg.id ?? null;
    for (const seg of msg.segments) {
      const toolName = seg.toolName ?? null;
      const action = inferAction(toolName, seg.type);
      const rawCandidates: string[] = [];

      if (seg.type === "tool_call" || seg.type === "tool_result") {
        try {
          const parsed = JSON.parse(seg.content) as unknown;
          collectPathsFromJson(parsed, rawCandidates);
        } catch {
          /* fall back to regex */
        }
      }

      if (!rawCandidates.length && (seg.type === "tool_call" || seg.type === "tool_result" || msg.role === "tool" || msg.role === "assistant")) {
        for (const match of seg.content.matchAll(TEXT_PATH_REGEX)) {
          if (match[1]) rawCandidates.push(match[1]);
          if (rawCandidates.length >= 25) break;
        }
      }

      for (const candidate of rawCandidates) {
        const filePath = normalizeCandidatePath(candidate, repoRoot);
        if (!filePath) continue;
        const dedupKey = `${filePath}|${action}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        results.push({
          messageId,
          repoRoot,
          filePath,
          action,
          toolName,
        });
        if (results.length >= 300) return results;
      }
    }
  }
  return results;
}

export async function syncConversationCodeRefs(
  conversationId: string,
  workingDirectory: string | null | undefined,
  msgs: Array<{
    id?: string | undefined;
    externalMessageId?: string | undefined;
    role: string;
    segments: Array<{ type: string; content: string; toolName?: string | undefined }>;
  }>,
): Promise<number> {
  const refs = extractCodeRefsFromMessages(workingDirectory, msgs);
  await db.transaction(async (tx) => {
    await tx
      .delete(conversationCodeRefs)
      .where(eq(conversationCodeRefs.conversationId, conversationId));
    if (!refs.length) return;
    await tx.insert(conversationCodeRefs).values(
      refs.map((ref) => ({
        conversationId,
        messageId: ref.messageId,
        repoRoot: ref.repoRoot,
        filePath: ref.filePath,
        action: ref.action,
        toolName: ref.toolName,
      })),
    );
  });
  return refs.length;
}

export async function searchCodeRefs(input: {
  userId?: string | undefined;
  file?: string | undefined;
  repo?: string | undefined;
  projectId?: string | undefined;
  limit?: number;
  offset?: number;
}) {
  const limit = Math.min(Math.max(input.limit ?? 30, 1), 100);
  const offset = Math.max(input.offset ?? 0, 0);
  const conditions = [isNull(conversations.deletedAt)];
  if (input.userId) {
    conditions.push(eq(conversations.userId, input.userId));
  }

  if (input.file?.trim()) {
    const normalized = normalizeSlash(input.file.trim());
    conditions.push(ilike(conversationCodeRefs.filePath, literalContainsPattern(normalized)));
  }
  if (input.repo?.trim()) {
    const normalized = normalizeSlash(input.repo.trim());
    const pattern = literalContainsPattern(normalized);
    conditions.push(
      or(
        ilike(conversationCodeRefs.repoRoot, pattern),
        ilike(conversations.workingDirectory, pattern),
      )!,
    );
  }
  if (input.projectId) {
    conditions.push(
      sql`exists (select 1 from ${conversationProjects} cp where cp.conversation_id = ${conversations.id} and cp.project_id = ${input.projectId})`,
    );
  }

  const rows = await db
    .select({
      id: conversationCodeRefs.id,
      conversationId: conversations.id,
      title: conversations.title,
      provider: conversations.provider,
      workingDirectory: conversations.workingDirectory,
      updatedAt: conversations.updatedAt,
      repoRoot: conversationCodeRefs.repoRoot,
      filePath: conversationCodeRefs.filePath,
      action: conversationCodeRefs.action,
      toolName: conversationCodeRefs.toolName,
      messageId: conversationCodeRefs.messageId,
    })
    .from(conversationCodeRefs)
    .innerJoin(conversations, eq(conversations.id, conversationCodeRefs.conversationId))
    .where(and(...conditions))
    .orderBy(desc(conversations.updatedAt), desc(conversationCodeRefs.createdAt))
    .limit(limit + 1)
    .offset(offset);

  return {
    items: rows.slice(0, limit),
    hasMore: rows.length > limit,
  };
}

export async function backfillConversationCodeRefs(limit = 200, userId?: string): Promise<{
  scanned: number;
  indexedRefs: number;
}> {
  const targetConvs = await db
    .select({
      id: conversations.id,
      workingDirectory: conversations.workingDirectory,
      revisionId: conversationSummaries.revisionId,
    })
    .from(conversations)
    .innerJoin(conversationSummaries, eq(conversationSummaries.conversationId, conversations.id))
    .where(and(isNull(conversations.deletedAt), userId ? eq(conversations.userId, userId) : undefined))
    .orderBy(desc(conversations.updatedAt))
    .limit(limit);

  let scanned = 0;
  let indexedRefs = 0;
  for (const conv of targetConvs) {
    const msgRows = await db
      .select({
        id: messages.id,
        externalMessageId: messages.externalMessageId,
        role: messages.role,
      })
      .from(messages)
      .where(eq(messages.revisionId, conv.revisionId));

    if (!msgRows.length) continue;
    const segRows = await db
      .select({
        messageId: messageSegments.messageId,
        type: messageSegments.type,
        content: messageSegments.content,
      })
      .from(messageSegments)
      .innerJoin(messages, eq(messages.id, messageSegments.messageId))
      .where(eq(messages.revisionId, conv.revisionId));

    const segsByMsg = new Map<string, Array<{ type: string; content: string; toolName?: string }>>();
    for (const s of segRows) {
      const list = segsByMsg.get(s.messageId) ?? [];
      list.push({ type: s.type, content: s.content });
      segsByMsg.set(s.messageId, list);
    }

    const hydrated = msgRows.map((m) => ({
      id: m.id,
      ...(m.externalMessageId ? { externalMessageId: m.externalMessageId } : {}),
      role: m.role,
      segments: segsByMsg.get(m.id) ?? [],
    }));
    indexedRefs += await syncConversationCodeRefs(conv.id, conv.workingDirectory, hydrated);
    scanned += 1;
  }

  return { scanned, indexedRefs };
}
