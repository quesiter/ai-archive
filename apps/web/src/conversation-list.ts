export type ConversationListQuery = {
  limit: number;
  offset: number;
  cursor?: string;
  paginationMode?: "cursor";
  q: string;
  provider: string;
  source: string;
  sourceDevice?: string;
  completeness: string;
  captureMode: string;
  projectId: string;
  tagIds: string;
  from: string;
  to: string;
};

const conversationListFilterKeys = [
  "q",
  "provider",
  "source",
  "sourceDevice",
  "completeness",
  "captureMode",
  "projectId",
  "tagIds",
  "from",
  "to",
] as const;

export function countActiveConversationListFilters(query: ConversationListQuery): number {
  return conversationListFilterKeys.filter((key) => Boolean(query[key])).length;
}

export function filterConversationTags<T extends { name?: unknown }>(
  tags: T[],
  query: string,
): T[] {
  const terms = query
    .normalize("NFKC")
    .trim()
    .toLocaleLowerCase("zh-CN")
    .split(/\s+/)
    .filter(Boolean);
  if (!terms.length) return tags;
  return tags.filter((tag) => {
    const name = String(tag.name ?? "").normalize("NFKC").toLocaleLowerCase("zh-CN");
    return terms.every((term) => name.includes(term));
  });
}

export function buildConversationListSearch(query: ConversationListQuery): string {
  // The server resolves calendar dates in the instance zone, including the whole end day.
  const { from, to } = query;
  return new URLSearchParams({
    limit: String(query.limit),
    ...(query.paginationMode === "cursor" ? { paginationMode: "cursor", ...(query.cursor ? { cursor: query.cursor } : {}) } : { offset: String(Math.max(0, query.offset)) }),
    ...(query.q ? { q: query.q } : {}),
    ...(query.provider ? { provider: query.provider } : {}),
    ...(query.source ? { source: query.source } : {}),
    ...(query.sourceDevice ? { sourceDevice: query.sourceDevice } : {}),
    ...(query.completeness ? { completeness: query.completeness } : {}),
    ...(query.captureMode ? { captureMode: query.captureMode } : {}),
    ...(query.projectId ? { projectId: query.projectId } : {}),
    ...(query.tagIds ? { tagIds: query.tagIds } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
  }).toString();
}
