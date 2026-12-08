import { and, desc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db.js";
import {
  conversationProjects,
  conversations,
  projectKnowledgeItems,
  projects,
  type ProjectKnowledgeKind,
  type ProjectKnowledgeStatus,
} from "../schema.js";
import { loadAnalysisMaterials } from "./analysis-materials.js";
import { completeStructured } from "./llm.js";
import { loadEnabledCustomRedactionRules, redactForCloud } from "./redaction.js";
import { getSetting } from "./settings.js";

export interface ProjectKnowledgeFilter {
  kind?: ProjectKnowledgeKind | undefined;
  status?: ProjectKnowledgeStatus | undefined;
}

export async function listProjectKnowledge(
  projectId: string,
  filter: ProjectKnowledgeFilter = {},
) {
  const conditions = [eq(projectKnowledgeItems.projectId, projectId)];
  if (filter.kind) conditions.push(eq(projectKnowledgeItems.kind, filter.kind));
  if (filter.status) conditions.push(eq(projectKnowledgeItems.status, filter.status));

  return db
    .select({
      id: projectKnowledgeItems.id,
      projectId: projectKnowledgeItems.projectId,
      kind: projectKnowledgeItems.kind,
      title: projectKnowledgeItems.title,
      summary: projectKnowledgeItems.summary,
      status: projectKnowledgeItems.status,
      supersededById: projectKnowledgeItems.supersededById,
      evidenceConversationId: projectKnowledgeItems.evidenceConversationId,
      evidenceMessageId: projectKnowledgeItems.evidenceMessageId,
      validFrom: projectKnowledgeItems.validFrom,
      validUntil: projectKnowledgeItems.validUntil,
      source: projectKnowledgeItems.source,
      locked: projectKnowledgeItems.locked,
      createdAt: projectKnowledgeItems.createdAt,
      updatedAt: projectKnowledgeItems.updatedAt,
      evidenceTitle: conversations.title,
      evidenceProvider: conversations.provider,
    })
    .from(projectKnowledgeItems)
    .leftJoin(
      conversations,
      eq(conversations.id, projectKnowledgeItems.evidenceConversationId),
    )
    .where(and(...conditions))
    .orderBy(desc(projectKnowledgeItems.updatedAt));
}

export async function createProjectKnowledge(input: {
  projectId: string;
  kind: ProjectKnowledgeKind;
  title: string;
  summary: string;
  status?: ProjectKnowledgeStatus | undefined;
  evidenceConversationId?: string | null | undefined;
  evidenceMessageId?: string | null | undefined;
  source?: "auto" | "manual" | undefined;
  locked?: boolean | undefined;
}) {
  const [created] = await db
    .insert(projectKnowledgeItems)
    .values({
      projectId: input.projectId,
      kind: input.kind,
      title: input.title.trim(),
      summary: input.summary.trim(),
      status: input.status ?? "active",
      evidenceConversationId: input.evidenceConversationId ?? null,
      evidenceMessageId: input.evidenceMessageId ?? null,
      source: input.source ?? "manual",
      locked: Boolean(input.locked),
    })
    .returning();
  return created;
}

export async function updateProjectKnowledge(
  projectId: string,
  itemId: string,
  patch: {
    kind?: ProjectKnowledgeKind | undefined;
    title?: string | undefined;
    summary?: string | undefined;
    status?: ProjectKnowledgeStatus | undefined;
    locked?: boolean | undefined;
  },
) {
  const [existing] = await db
    .select()
    .from(projectKnowledgeItems)
    .where(
      and(
        eq(projectKnowledgeItems.id, itemId),
        eq(projectKnowledgeItems.projectId, projectId),
      ),
    )
    .limit(1);
  if (!existing) return null;

  const nextStatus = patch.status ?? existing.status;
  const validUntil =
    nextStatus !== "active" && existing.status === "active"
      ? new Date()
      : nextStatus === "active"
        ? null
        : existing.validUntil;

  const [updated] = await db
    .update(projectKnowledgeItems)
    .set({
      kind: patch.kind ?? existing.kind,
      title: patch.title !== undefined ? patch.title.trim() : existing.title,
      summary: patch.summary !== undefined ? patch.summary.trim() : existing.summary,
      status: nextStatus,
      validUntil,
      locked: patch.locked ?? existing.locked,
      updatedAt: new Date(),
    })
    .where(eq(projectKnowledgeItems.id, itemId))
    .returning();
  return updated;
}

export async function deleteProjectKnowledge(
  projectId: string,
  itemId: string,
): Promise<boolean> {
  const deleted = await db
    .delete(projectKnowledgeItems)
    .where(
      and(
        eq(projectKnowledgeItems.id, itemId),
        eq(projectKnowledgeItems.projectId, projectId),
      ),
    )
    .returning({ id: projectKnowledgeItems.id });
  return deleted.length > 0;
}

const ExtractionResultSchema = z.object({
  additions: z
    .array(
      z.object({
        kind: z.enum(["decision", "pitfall", "open_question", "prompt_template"]),
        title: z.string().trim().min(1).max(200),
        summary: z.string().trim().min(1).max(2000),
        evidenceConversationId: z.string().uuid().optional().nullable(),
      }),
    )
    .max(12)
    .default([]),
  supersede: z
    .array(
      z.object({
        oldId: z.string().uuid(),
        newKind: z.enum(["decision", "pitfall", "open_question", "prompt_template"]),
        newTitle: z.string().trim().min(1).max(200),
        newSummary: z.string().trim().min(1).max(2000),
        evidenceConversationId: z.string().uuid().optional().nullable(),
      }),
    )
    .max(8)
    .default([]),
});

export async function extractProjectKnowledge(projectId: string): Promise<{
  added: number;
  superseded: number;
  notice?: string;
}> {
  const [project] = await db
    .select({ id: projects.id, name: projects.name, description: projects.description })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  if (!project) {
    return { added: 0, superseded: 0, notice: "项目不存在" };
  }

  const baseUrl = await getSetting("llm.baseUrl");
  if (!baseUrl) {
    return { added: 0, superseded: 0, notice: "尚未配置分析模型（LLM），已跳过自动提炼。" };
  }

  const recentConvs = await db
    .select({
      id: conversations.id,
      title: conversations.title,
      provider: conversations.provider,
      updatedAt: conversations.updatedAt,
    })
    .from(conversationProjects)
    .innerJoin(conversations, eq(conversations.id, conversationProjects.conversationId))
    .where(and(eq(conversationProjects.projectId, projectId), isNull(conversations.deletedAt)))
    .orderBy(desc(conversations.updatedAt))
    .limit(25);

  if (!recentConvs.length) {
    return { added: 0, superseded: 0, notice: "该项目暂无可提炼的归档会话。" };
  }

  const convIds = new Set(recentConvs.map((c) => c.id));
  const materials = await loadAnalysisMaterials([...convIds], 3_000);
  const rules = await loadEnabledCustomRedactionRules();

  const existingActive = await listProjectKnowledge(projectId, { status: "active" });
  const existingMap = new Map(existingActive.map((item) => [item.id, item]));

  const sanitizedMaterials = await Promise.all(
    materials.map(async (m) => ({
      conversationId: m.conversationId,
      title: (await redactForCloud(m.title, rules)).text,
      provider: m.provider,
      excerpt: (await redactForCloud(m.text, rules)).text,
    })),
  );

  try {
    const result = await completeStructured({
      priority: "interactive",
      maxAttempts: 2,
      schema: ExtractionResultSchema,
      system:
        "你是项目知识库整理专家。基于提供的脱敏会话材料和已有 active 知识条目，提取新的高价值条目：\n" +
        "- decision: 已确认的架构/技术/产品决策\n" +
        "- pitfall: 踩坑原因与最终解法\n" +
        "- open_question: 尚未收尾的待办或未决问题\n" +
        "- prompt_template: 反复使用的规范或可复用提示词模板\n" +
        "若某条新结论明确推翻或更新了已有 active 条目（且该条目未重复），可将其列入 supersede。不要重复输出已有条目。严格返回 JSON。",
      user: JSON.stringify({
        projectName: project.name,
        projectDescription: project.description,
        existingActive: existingActive.map((item) => ({
          id: item.id,
          kind: item.kind,
          title: item.title,
          summary: item.summary,
          locked: item.locked,
        })),
        conversations: sanitizedMaterials,
      }),
    });

    let added = 0;
    let superseded = 0;

    for (const item of result.additions) {
      const evidenceConversationId =
        item.evidenceConversationId && convIds.has(item.evidenceConversationId)
          ? item.evidenceConversationId
          : null;
      await db.insert(projectKnowledgeItems).values({
        projectId,
        kind: item.kind,
        title: item.title,
        summary: item.summary,
        status: "active",
        evidenceConversationId,
        source: "auto",
        locked: false,
      });
      added += 1;
    }

    for (const item of result.supersede) {
      const target = existingMap.get(item.oldId);
      if (!target || target.locked || target.status !== "active") continue;
      const evidenceConversationId =
        item.evidenceConversationId && convIds.has(item.evidenceConversationId)
          ? item.evidenceConversationId
          : null;
      const [replacement] = await db
        .insert(projectKnowledgeItems)
        .values({
          projectId,
          kind: item.newKind,
          title: item.newTitle,
          summary: item.newSummary,
          status: "active",
          evidenceConversationId,
          source: "auto",
          locked: false,
        })
        .returning({ id: projectKnowledgeItems.id });

      await db
        .update(projectKnowledgeItems)
        .set({
          status: "superseded",
          supersededById: replacement?.id ?? null,
          validUntil: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(projectKnowledgeItems.id, target.id));
      superseded += 1;
    }

    return { added, superseded };
  } catch (error) {
    return {
      added: 0,
      superseded: 0,
      notice: `自动提炼失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
