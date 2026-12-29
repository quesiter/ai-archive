import { z } from "zod";
import { webProviders } from "@chatarchive/contracts/presentation";
import { ProviderSchema } from "@chatarchive/contracts";
import { and, count, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import type { db } from "../db.js";
import { conversations } from "../schema.js";
import {
  conversationSearchFilter,
  conversationTagsFilter,
  currentConversationRevisionFilter,
} from "./conversation-list-query.js";
import { mainConversationFilter } from "./conversation-lineage.js";
import { projectConversationFilter } from "./project-lineage.js";
import { parseInstanceDateBoundary } from "./timezone.js";

export const FilterSchema = z.object({
  q: z.string().max(500).optional(),
  provider: ProviderSchema.optional(),
  source: z.enum(["web", "openclaw", "codex", "claude_code", "grok_build", "antigravity", "historical_import"]).optional(),
  sourceDevice: z
    .string()
    .max(512)
    .refine(
      (value) =>
        value === "unrecorded" ||
        value === "historical_import" ||
        (value.startsWith("name:") && value.slice(5).trim().length > 0),
    )
    .optional(),
  completeness: z.enum(["complete", "partial"]).optional(),
  captureMode: z.enum(["full", "append", "import"]).optional(),
  projectId: z.guid().optional(),
  tagIds: z
    .preprocess(
      (value) => (Array.isArray(value) ? value : typeof value === "string" && value ? value.split(",") : []),
      z.array(z.guid()).max(20),
    )
    .default([]),
  from: z
    .string()
    .refine((value) => /^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isNaN(Date.parse(value)))
    .optional(),
  to: z
    .string()
    .refine((value) => /^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isNaN(Date.parse(value)))
    .optional(),
});
export function listFilters(query: z.infer<typeof FilterSchema>, userId?: string) {
  const filters = [isNull(conversations.deletedAt), mainConversationFilter()];
  if (userId) filters.push(eq(conversations.userId, userId));
  if (query.provider) filters.push(eq(conversations.provider, query.provider));
  if (query.source === "web") filters.push(inArray(conversations.provider, [...webProviders]));
  else if (query.source && query.source !== "historical_import") filters.push(eq(conversations.provider, query.source));
  if (query.projectId) filters.push(projectConversationFilter(query.projectId));
  if (query.from) filters.push(gte(conversations.updatedAt, parseInstanceDateBoundary(query.from)));
  if (query.to) filters.push(lt(conversations.updatedAt, parseInstanceDateBoundary(query.to, true)));
  const revisionFilter = currentConversationRevisionFilter(query);
  if (revisionFilter) filters.push(revisionFilter);
  if (query.tagIds.length) filters.push(conversationTagsFilter(query.tagIds));
  if (query.q) filters.push(conversationSearchFilter(query.q));
  return filters;
}

type BatchInput = {
  conversationIds?: string[] | undefined;
  filter?: z.infer<typeof FilterSchema> | undefined;
  expectedCount?: number | undefined;
};
function selection(input: BatchInput, userId?: string) {
  if (Boolean(input.conversationIds) === Boolean(input.filter))
    throw Object.assign(new Error("请选择会话或指定筛选条件"), { statusCode: 400 });
  if (input.filter && input.expectedCount === undefined)
    throw Object.assign(new Error("请确认匹配会话数量"), { statusCode: 400 });
  return input.filter
    ? and(...listFilters(input.filter, userId))!
    : and(
        isNull(conversations.deletedAt),
        userId ? eq(conversations.userId, userId) : undefined,
        inArray(conversations.id, input.conversationIds!),
      )!;
}

export async function checkedSelection(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  input: BatchInput,
  userId?: string,
) {
  const predicate = selection(input, userId);
  const [row] = await tx.select({ n: count() }).from(conversations).where(predicate);
  const n = row?.n ?? 0;
  const expected = input.conversationIds ? new Set(input.conversationIds.map(id => id.toLowerCase())).size : input.expectedCount;
  if (expected !== undefined && n !== expected) {
    throw Object.assign(new Error("匹配会话数量已变化，请重新确认"), { statusCode: 409 });
  }
  return { ids: sql`select id from conversations where ${predicate}`, count: n };
}
