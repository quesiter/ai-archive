import { FilterSchema, checkedSelection, listFilters } from "../services/conversation-selection.js";
import {
  and,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  sql,
} from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db } from "../db.js";
import { requireWebUser, userIdOf } from "../http.js";
import {
  conversationProjects,
  conversationSummaries,
  conversationRevisions,
  conversationTags,
  conversations,
  devices,
  projects,
  tags,
} from "../schema.js";
import {
  hardDeleteConversation,
  restoreConversation,
  softDeleteConversation,
} from "../services/capture.js";
import {
  createConversationTextExport,
  createConversationXlsxExport,
  type ConversationExportFormat,
} from "../services/conversation-export.js";
import { loadConversationTags } from "../services/tags.js";
import {
  buildConversationSearchHit,
} from "../services/conversation-search.js";
import { requestSearchRebuild } from "../services/search-rebuild.js";
import { getLatestBackgroundTask } from "../services/background-tasks.js";
import {
  loadConversationLineage,
  mainConversationFilter,
} from "../services/conversation-lineage.js";

import { buildSourceDeviceOptionsQuery } from "../services/source-devices.js";
import { conversationPageSnippetsQuery, conversationSearchPageQuery } from "../services/conversation-list-query.js";
import { loadConversationEvidencePage, loadCurrentConversationPage } from "../services/conversation-page.js";

const CursorSchema = z.object({
  time: z
    .string()
    .min(1)
    .max(70)
    .refine((s) => Number.isFinite(Date.parse(s.replace(" ", "T")))),
  id: z.guid(),
  score: z.number().finite(),
});
const ListQuerySchema = FilterSchema.extend({
  paginationMode: z.enum(["cursor", "offset"]).default("offset"),
  cursor: z
    .string()
    .max(512)
    .transform((s, ctx) => {
      try {
        return CursorSchema.parse(JSON.parse(Buffer.from(s, "base64url").toString("utf8")));
      } catch {
        ctx.addIssue({ code: "custom", message: "Invalid page cursor" });
        return z.NEVER;
      }
    })
    .optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const ExportQuerySchema = z.object({
  format: z.enum(["csv", "md", "xlsx"]),
});

const BatchConversationIdsSchema = z.array(z.guid()).min(1).max(500);
const BatchTarget = {
  conversationIds: BatchConversationIdsSchema.optional(),
  filter: FilterSchema.strict().optional(),
  expectedCount: z.number().int().nonnegative().optional(),
};
function safeExportFilename(value: string): string {
  const normalized = value
    .normalize("NFKC")
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return normalized || "conversation";
}

function exportMimeType(format: ConversationExportFormat): string {
  if (format === "csv") return "text/csv; charset=utf-8";
  if (format === "md") return "text/markdown; charset=utf-8";
  return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
}

function assignedProjectScope(ids?: readonly string[] | null) {
  if (!ids) return undefined;
  return sql`exists (select 1 from conversation_projects scope
    where scope.conversation_id = ${conversations.id}
      and scope.project_id = any(${sql.param([...ids])}::uuid[]))`;
}

export async function conversationRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/v1/conversations/provider-counts", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    return db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL jit = off`);
    const rows = await tx
      .select({
        provider: conversations.provider,
        count: count(),
      })
      .from(conversations)
      .where(and(eq(conversations.userId, user.id), isNull(conversations.deletedAt), mainConversationFilter()))
      .groupBy(conversations.provider);
    return rows.map((row) => ({
      provider: row.provider,
      count: Number(row.count ?? 0),
    }));
    }, { accessMode: "read only" });
  });

  app.get("/api/v1/conversations/source-devices", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    return db.execute<{ key: string; name: string; count: number }>(buildSourceDeviceOptionsQuery(user.id));
  });

  app.get("/api/v1/conversations", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    let query: z.infer<typeof ListQuerySchema>;
    try {
      query = ListQuerySchema.parse(request.query);
    } catch (error) {
      const issues = (error as { issues?: unknown }).issues;
      return reply.code(400).send({
        error: "Request validation failed",
        ...(Array.isArray(issues) ? { issues } : {}),
      });
    }
    // The ranked page query applies the keyword predicate once and carries
    // the same match scores through parent expansion and pagination.
    const filters = listFilters({ ...query, q: undefined }, userIdOf(user));
    const keyset = query.paginationMode === "cursor" || Boolean(query.cursor);
    const { totalRow, hasExtra, rows, revisionRows, pageTags, pageHits, childCounts } = await db.transaction(
      async (tx) => {
        await tx.execute(sql`SET LOCAL jit = off`);
        const totalQuery = tx
          .select({ total: count() })
          .from(conversations)
          .where(and(...filters));
        const pageQuery = tx
          .select({
            id: conversations.id,
            provider: conversations.provider,
            externalSessionId: conversations.externalSessionId,
            title: conversations.title,
            canonicalUrl: conversations.canonicalUrl,
            updatedAt: conversations.updatedAt,
            projectId: conversationProjects.projectId,
            projectName: projects.name,
            projectLocked: conversationProjects.lockedByUser,
            projectConfidence: conversationProjects.confidence,
            suggestedProjectName: conversationProjects.suggestedName,
          })
          .from(conversations)
          .leftJoin(conversationProjects, eq(conversationProjects.conversationId, conversations.id))
          .leftJoin(projects, eq(projects.id, conversationProjects.projectId))
          .where(and(...filters))
          .orderBy(desc(conversations.updatedAt), desc(conversations.id))
          .limit(query.limit)
          .offset(query.offset);
        let totalRow: { total: number } | undefined;
        let rows: Array<Awaited<typeof pageQuery>[number] & { score?: number; cursorTime?: string }>;
        if (query.q || keyset || query.offset > 0) {
          const [result] = await tx.execute<{ total: number; rows: Awaited<typeof pageQuery> }>(
            conversationSearchPageQuery(filters, query.limit, query.offset, query.q, keyset, query.cursor),
          );
          totalRow = { total: Number(result?.total ?? 0) };
          rows = result?.rows ?? [];
        } else {
          [totalRow] = await totalQuery;
          rows = await pageQuery;
        }

        const hasExtra = keyset && rows.length > query.limit;
        if (hasExtra) rows = rows.slice(0, query.limit);
        const pageIds = rows.map((row) => row.id);
        const revisionRows = pageIds.length
          ? await tx
              .select({
                conversationId: conversationRevisions.conversationId,
                id: conversationRevisions.id,
                completeness: conversationRevisions.completeness,
                messageCount: sql<number>`coalesce(${conversationRevisions.presentationMessageCount}, ${conversationRevisions.messageCount})`,
                storedMessageCount: sql<number>`coalesce(${conversationRevisions.storedMessageCount}, ${conversationRevisions.messageCount})`,
                sourceContentPending: sql<boolean>`coalesce(${conversationRevisions.sourceContentPending}, false)`,
                capturedAt: conversationRevisions.capturedAt,
                captureMode: conversationRevisions.captureMode,
                triggerReason: conversationRevisions.triggerReason,
                adapterVersion: conversationRevisions.adapterVersion,
                sourceDeviceId: conversationRevisions.sourceDeviceId,
                sourceDeviceName: devices.name,
                sourceDeviceKind: devices.kind,
              })
              .from(conversationRevisions)
              .leftJoin(devices, eq(devices.id, conversationRevisions.sourceDeviceId))
              .innerJoin(
                conversationSummaries,
                eq(conversationSummaries.revisionId, conversationRevisions.id),
              )
              .where(inArray(conversationSummaries.conversationId, pageIds))
          : [];
        const pageTags = pageIds.length
          ? await tx
              .select({
                conversationId: conversationTags.conversationId,
                id: tags.id,
                name: tags.name,
                normalizedName: tags.normalizedName,
                confidence: conversationTags.confidence,
                source: conversationTags.source,
                lockedByUser: conversationTags.lockedByUser,
                createdAt: conversationTags.createdAt,
                updatedAt: conversationTags.updatedAt,
              })
              .from(conversationTags)
              .innerJoin(tags, eq(tags.id, conversationTags.tagId))
              .where(inArray(conversationTags.conversationId, pageIds))
              .orderBy(desc(conversationTags.lockedByUser), desc(conversationTags.confidence), tags.name)
          : [];
        const bodySearchIds = query.q
          ? rows
              .filter((row) => !row.title?.toLocaleLowerCase().includes(query.q!.toLocaleLowerCase())
                && !row.externalSessionId.toLocaleLowerCase().includes(query.q!.toLocaleLowerCase()))
              .map((row) => row.id)
          : [];
        const hitRevisions = revisionRows.filter((revision) =>
          bodySearchIds.includes(revision.conversationId),
        );
        const pageHits = hitRevisions.length
          ? await tx.execute<{
              conversationId: string;
              revisionId: string;
              ordinal: number;
              content: string;
            }>(
              conversationPageSnippetsQuery(
                hitRevisions.map((revision) => revision.id),
                query.q!,
              ),
            )
          : [];
        const childCounts = pageIds.length
          ? await tx.execute<{ id: string; childCount: number }>(sql`
        select parent.id, count(child.id)::int as "childCount"
        from conversations parent join conversations child on child.provider = parent.provider
          and child.user_id is not distinct from parent.user_id
          and child.parent_external_session_id = parent.external_session_id
          and child.id <> parent.id and child.deleted_at is null
        where ${inArray(sql`parent.id`, pageIds)} group by parent.id
      `)
          : [];
        return { totalRow, hasExtra, rows, revisionRows, pageTags, pageHits, childCounts };
      },
      { accessMode: "read only", isolationLevel: "repeatable read" },
    );
    const revisionsByConversation = new Map(
      revisionRows.map(({ conversationId, ...revision }) => [conversationId, revision]),
    );
    const hitsByConversation = new Map(pageHits.map(({ conversationId, ...hit }) => [conversationId, hit]));
    const tagsByConversation = new Map<string, Array<Omit<(typeof pageTags)[number], "conversationId">>>();
    for (const { conversationId, ...tag } of pageTags) {
      const associated = tagsByConversation.get(conversationId) ?? [];
      associated.push(tag);
      tagsByConversation.set(conversationId, associated);
    }
    const childCountById = new Map(childCounts.map((row) => [row.id, Number(row.childCount)]));
    const items = rows.map(({ score: _rank, cursorTime: _cursorTime, ...row }) => {
      const revision = revisionsByConversation.get(row.id);
      const titleMatched = Boolean(
        query.q && row.title?.toLocaleLowerCase().includes(query.q.toLocaleLowerCase()),
      );
      const hit = hitsByConversation.get(row.id);
      const tagRows = tagsByConversation.get(row.id) ?? [];
      return {
        ...row,
        childCount: childCountById.get(row.id) ?? 0,
        tags: tagRows,
        latestRevision: revision ?? null,
        searchHit: query.q
          ? (buildConversationSearchHit({
              query: query.q,
              title: row.title,
              titleMatched,
              externalSessionId: row.externalSessionId,
              latestRevisionId: revision?.id ?? null,
              bodyHit: hit ?? null,
            }) ?? {
              reason: "子代理命中",
              revisionId: null,
              messageOrdinal: null,
              excerpt: "匹配内容位于此会话的子代理中，可在详情中查看。",
            })
          : null,
      };
    });
    const total = Number(totalRow?.total ?? 0);
    if (keyset) {
      const last = rows.at(-1) as ((typeof rows)[number] & { score: number; cursorTime: string }) | undefined;
      const nextCursor =
        hasExtra && last
          ? Buffer.from(JSON.stringify({ time: last.cursorTime, score: last.score, id: last.id })).toString(
              "base64url",
            )
          : null;
      return { items, pagination: { limit: query.limit, hasMore: hasExtra, nextCursor } };
    }
    return {
      items,
      pagination: {
        total,
        limit: query.limit,
        offset: query.offset,
        hasMore: query.offset + items.length < total,
      },
    };
  });

  app.get("/api/v1/conversations/trash", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    const query = z.object({
      limit: z.coerce.number().int().min(1).max(200).default(50),
      offset: z.coerce.number().int().min(0).default(0),
    }).parse(request.query);
    const where = and(eq(conversations.userId, user.id), isNotNull(conversations.deletedAt));
    const [[totalRow], items] = await Promise.all([
      db.select({ total: count() }).from(conversations).where(where),
      db.select().from(conversations).where(where).orderBy(desc(conversations.deletedAt)).limit(query.limit).offset(query.offset),
    ]);
    const total = Number(totalRow?.total ?? 0);
    return {
      items,
      retentionDays: 30,
      pagination: { total, limit: query.limit, offset: query.offset, hasMore: query.offset + items.length < total },
    };
  });

  app.get("/api/v1/search/rebuild", async (request, reply) => {
    if (!(await requireWebUser(request, reply))) return;
    return { task: await getLatestBackgroundTask("search_rebuild") };
  });

  app.post("/api/v1/search/rebuild", async (request, reply) => {
    if (!(await requireWebUser(request, reply))) return;
    const task = await requestSearchRebuild();
    return reply.code(202).send({ task, taskId: task.id });
  });

  app.post("/api/v1/conversations/batch/count", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    const { filter } = z.object({ filter: FilterSchema.strict() }).parse(request.body);
    const [row] = await db
      .select({ count: count() })
      .from(conversations)
      .where(and(...listFilters(filter, user.id)));
    return { count: row!.count };
  });
  app.post("/api/v1/conversations/batch/project", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    const input = z.object({ ...BatchTarget, projectId: z.guid().nullable() }).parse(request.body);
    return db.transaction(
      async (tx) => {
        const target = await checkedSelection(tx, input, user.id);
        if (input.projectId) {
          const [project] = await tx
            .select({ id: projects.id })
            .from(projects)
            .where(and(eq(projects.id, input.projectId), eq(projects.userId, user.id), eq(projects.archived, false)))
            .limit(1);
          if (!project) return reply.code(400).send({ error: "Project not found or archived" });
        }
        await tx.execute(sql`insert into conversation_projects(conversation_id,project_id,confidence,locked_by_user)
        select id,${input.projectId}::uuid,1,true from (${target.ids}) target
        on conflict(conversation_id) do update set project_id=excluded.project_id,confidence=1,
          locked_by_user=true,suggested_name=null,updated_at=now()`);
        return { updated: target.count };
      },
      { isolationLevel: "repeatable read" },
    );
  });
  app.post("/api/v1/conversations/batch/tags", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    const input = z
      .object({
        ...BatchTarget,
        tagIds: z.array(z.guid()).min(1).max(50),
        operation: z.enum(["add", "remove"]),
      })
      .parse(request.body);
    return db.transaction(
      async (tx) => {
        const target = await checkedSelection(tx, input, user.id);
        const uniqueTags = [...new Set(input.tagIds)];
        const [found] = await tx.select({ n: count() }).from(tags)
          .where(and(eq(tags.userId, user.id), inArray(tags.id, uniqueTags)));
        if (found?.n !== uniqueTags.length)
          return reply.code(400).send({ error: "所选标签不可用，请刷新后重新选择" });
        if (input.operation === "remove")
          await tx.execute(sql`delete from conversation_tags where
        conversation_id in (${target.ids}) and tag_id=any(${sql.param(uniqueTags)}::uuid[])`);
        else
          await tx.execute(sql`insert into conversation_tags(conversation_id,tag_id,confidence,source,locked_by_user)
        select target.id,tag.id,1,'manual',true from (${target.ids}) target cross join unnest(${sql.param(uniqueTags)}::uuid[]) tag(id)
        on conflict(conversation_id,tag_id) do update set confidence=1,source='manual',locked_by_user=true,updated_at=now()`);
        return { updatedConversations: target.count, tagCount: uniqueTags.length };
      },
      { isolationLevel: "repeatable read" },
    );
  });
  app.post("/api/v1/conversations/batch/delete", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    const input = z.object(BatchTarget).parse(request.body);
    return db.transaction(
      async (tx) => {
        const target = await checkedSelection(tx, input, user.id);
        await tx.execute(sql`update conversations set deleted_at=now() where id in (${target.ids})`);
        return { updated: target.count };
      },
      { isolationLevel: "repeatable read" },
    );
  });
  app.post("/api/v1/conversations/batch/export", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    const { format } = ExportQuerySchema.parse(request.query);
    const target = z.object(BatchTarget).parse(request.body);
    const ids = await db.transaction(
      async (tx) => {
        const selected = await checkedSelection(tx, target, user.id);
        return tx.execute<{ id: string }>(selected.ids);
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
    if (!ids.length) return reply.code(404).send({ error: "没有匹配的会话" });
    const input = { conversationIds: ids.map((row) => row.id) };
    if (format === "xlsx") {
      const xlsx = await createConversationXlsxExport({ conversationIds: input.conversationIds });
      if (!xlsx) return reply.code(404).send({ error: "No conversations found" });
      reply
        .header("Content-Type", exportMimeType(format))
        .header(
          "Content-Disposition",
          `attachment; filename*=UTF-8''${encodeURIComponent(`${safeExportFilename(xlsx.scopeName)}.${format}`)}`,
        );
      return reply.send(xlsx.stream);
    }
    const textExport = await createConversationTextExport({ conversationIds: input.conversationIds }, format);
    if (!textExport) return reply.code(404).send({ error: "No conversations found" });
    reply
      .header("Content-Type", exportMimeType(format))
      .header(
        "Content-Disposition",
        `attachment; filename*=UTF-8''${encodeURIComponent(`${safeExportFilename(textExport.scopeName)}.${format}`)}`,
      );
    return reply.send(textExport.stream);
  });

  app.get<{ Params: { id: string } }>("/api/v1/conversations/:id/evidence", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    const params = z.object({ id: z.guid() }).parse(request.params);
    const query = z.object({
      limit: z.coerce.number().int().min(1).max(200).default(50),
      offset: z.coerce.number().int().min(0).default(0),
      messageOrdinal: z.coerce.number().int().min(0).optional(),
      q: z.string().max(500).optional(),
    }).parse(request.query);
    const userId = userIdOf(user);
    const [conversation] = await db.select({ id: conversations.id }).from(conversations)
      .where(and(eq(conversations.id, params.id), userId ? eq(conversations.userId, userId) : undefined,
        assignedProjectScope(request.readOnlyAccess?.allowedProjectIds), isNull(conversations.deletedAt))).limit(1);
    if (!conversation) return reply.code(404).send({ error: "Conversation not found" });
    return loadConversationEvidencePage(conversation.id, query);
  });

  app.get<{ Params: { id: string } }>(
    "/api/v1/conversations/:id",
    async (request, reply) => {
      const user = await requireWebUser(request, reply);
      if (!user) return;
      const params = z.object({ id: z.guid() }).parse(request.params);
      const query = z.object({
        revisionId: z.guid().optional(),
        messageLimit: z.coerce.number().int().min(1).max(200).default(50),
        messageOffset: z.coerce.number().int().min(0).default(0),
        messageView: z.enum(["transcript", "raw"]).default("raw"),
        messageOrdinal: z.coerce.number().int().min(0).optional(),
        presentationOrdinal: z.coerce.number().int().min(0).optional(),
      }).parse(request.query);
      const userId = userIdOf(user);
      const [conversation] = await db
        .select()
        .from(conversations)
        .where(
          and(
            eq(conversations.id, params.id),
            userId ? eq(conversations.userId, userId) : undefined,
            assignedProjectScope(request.readOnlyAccess?.allowedProjectIds),
            isNull(conversations.deletedAt),
          ),
        )
        .limit(1);
      if (!conversation) {
        return reply.code(404).send({ error: "Conversation not found" });
      }
      const scope = request.readOnlyAccess?.allowedProjectIds;
      const lineage = scope
        ? { parentConversation: null, childConversations: [] }
        : await loadConversationLineage(conversation);
      if (scope) conversation.parentExternalSessionId = null;
      const countBody = query.messageView === "transcript" && conversation.provider === "codex";
      const archive = await loadCurrentConversationPage(conversation.id, { ...query, countBody });
      const revisions = archive ? [archive.revision] : [];
      const sourceDeviceIds = Array.from(
        new Set(revisions.flatMap((revision) => revision.sourceDeviceId ? [revision.sourceDeviceId] : [])),
      );
      const sourceDevices = sourceDeviceIds.length
        ? await db.select({ id: devices.id, name: devices.name, kind: devices.kind })
          .from(devices).where(inArray(devices.id, sourceDeviceIds))
        : [];
      const sourceDeviceById = new Map(sourceDevices.map((device) => [device.id, device]));
      const revisionPayload = revisions.map((revision) => ({
        ...revision,
        sourceDevice: revision.sourceDeviceId
          ? sourceDeviceById.get(revision.sourceDeviceId) ?? null
          : null,
      }));
      const [projectAssignment] = await db
        .select({
          projectId: conversationProjects.projectId,
          projectName: projects.name,
          confidence: conversationProjects.confidence,
          lockedByUser: conversationProjects.lockedByUser,
          suggestedName: conversationProjects.suggestedName,
        })
        .from(conversationProjects)
        .leftJoin(projects, eq(projects.id, conversationProjects.projectId))
        .where(eq(conversationProjects.conversationId, conversation.id))
        .limit(1);
      const selectedRevisionId = archive?.revision.id;
      const selectedRevision = revisions.find(
        (revision) => revision.id === selectedRevisionId,
      );
      const selectedRevisionPayload = revisionPayload.find(
        (revision) => revision.id === selectedRevisionId,
      );
      if (!archive || !selectedRevision) {
        return {
          conversation,
          ...lineage,
          projectAssignment: projectAssignment ?? null,
          tags: await loadConversationTags(conversation.id),
          revisions: revisionPayload,
          selectedRevision: null,
          messages: [],
          messagePagination: { total: 0, limit: query.messageLimit, offset: countBody ? 0 : query.messageOffset, hasMore: false },
          ...(countBody ? { processRanges: [], processTarget: null } : {}),
        };
      }

      return {
        conversation,
        ...lineage,
        projectAssignment: projectAssignment ?? null,
        tags: await loadConversationTags(conversation.id),
        revisions: revisionPayload,
        selectedRevision: selectedRevisionPayload ?? selectedRevision,
        messages: archive.messages,
        messagePagination: archive.messagePagination,
        ...("processRanges" in archive ? { processRanges: archive.processRanges, processTarget: archive.processTarget } : {}),
        ...(selectedRevision.archiveReview ? { archiveReview: selectedRevision.archiveReview } : {}),
      };
    },
  );

  app.get<{ Params: { id: string; revisionId: string } }>(
    "/api/v1/conversations/:id/revisions/:revisionId/diff",
    async (request, reply) => {
      if (!(await requireWebUser(request, reply))) return;
      const params = z.object({
        id: z.guid(),
        revisionId: z.guid(),
      }).parse(request.params);
      return reply.code(410).send({
        error: "会话现维护一份持续更新的正文，不再提供历史版本比较",
        conversationUrl: `/conversations/${params.id}`,
      });
    },
  );

  app.get<{ Params: { id: string }; Querystring: { format?: string } }>(
    "/api/v1/conversations/:id/export",
    async (request, reply) => {
      const user = await requireWebUser(request, reply);
      if (!user) return;
      const params = z.object({ id: z.guid() }).parse(request.params);
      const [owned] = await db
        .select({ id: conversations.id })
        .from(conversations)
        .where(and(eq(conversations.id, params.id), eq(conversations.userId, user.id), isNull(conversations.deletedAt)))
        .limit(1);
      if (!owned) return reply.code(404).send({ error: "Conversation not found" });
      const { format } = ExportQuerySchema.parse(request.query);
      if (format === "xlsx") {
        const xlsx = await createConversationXlsxExport({
          conversationId: params.id,
        });
        if (!xlsx) return reply.code(404).send({ error: "Conversation not found" });
        const filename = `${safeExportFilename(xlsx.scopeName)}.${format}`;
        reply
          .header("Content-Type", exportMimeType(format))
          .header(
            "Content-Disposition",
            `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
          )
          .header("Cache-Control", "no-store");
        return reply.send(xlsx.stream);
      }
      const textExport = await createConversationTextExport(
        { conversationId: params.id },
        format,
      );
      if (!textExport) return reply.code(404).send({ error: "Conversation not found" });
      const filename = `${safeExportFilename(textExport.scopeName)}.${format}`;
      reply
        .header("Content-Type", exportMimeType(format))
        .header(
          "Content-Disposition",
          `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
        )
        .header("Cache-Control", "no-store");
      return reply.send(textExport.stream);
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/api/v1/conversations/:id",
    async (request, reply) => {
      const user = await requireWebUser(request, reply);
      if (!user) return;
      const params = z.object({ id: z.guid() }).parse(request.params);
      const [owned] = await db
        .select({ id: conversations.id })
        .from(conversations)
        .where(and(eq(conversations.id, params.id), eq(conversations.userId, user.id)))
        .limit(1);
      if (!owned || !(await softDeleteConversation(params.id))) {
        return reply.code(404).send({ error: "Conversation not found" });
      }
      return reply.code(204).send();
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/v1/conversations/:id/restore",
    async (request, reply) => {
      const user = await requireWebUser(request, reply);
      if (!user) return;
      const params = z.object({ id: z.guid() }).parse(request.params);
      const [owned] = await db
        .select({ id: conversations.id })
        .from(conversations)
        .where(and(eq(conversations.id, params.id), eq(conversations.userId, user.id)))
        .limit(1);
      if (!owned || !(await restoreConversation(params.id))) {
        return reply.code(404).send({ error: "Deleted conversation not found" });
      }
      return { ok: true };
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/api/v1/conversations/:id/permanent",
    async (request, reply) => {
      const user = await requireWebUser(request, reply);
      if (!user) return;
      const params = z.object({ id: z.guid() }).parse(request.params);
      const input = z.object({ confirmation: z.literal("DELETE") }).parse(request.body);
      const [deleted] = await db.select({ id: conversations.id }).from(conversations).where(
        and(eq(conversations.id, params.id), eq(conversations.userId, user.id), isNotNull(conversations.deletedAt)),
      ).limit(1);
      if (!deleted || input.confirmation !== "DELETE" || !(await hardDeleteConversation(params.id))) {
        return reply.code(404).send({ error: "Conversation not found" });
      }
      return reply.code(204).send();
    },
  );
}
