import { and, asc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db } from "../db.js";
import { requireWebUser } from "../http.js";
import { savedSearches } from "../schema.js";
import { isUniqueViolation } from "../services/projects.js";

const allowedQueryKeys = new Set([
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
]);

const SavedSearchInputSchema = z.object({
  name: z.string().transform((value, context) => {
    const name = value.normalize("NFKC").replace(/\s+/gu, " ").trim();
    if (!name || [...name].length > 100) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: "Saved search name must contain 1 to 100 characters" });
      return z.NEVER;
    }
    return name;
  }),
  // 20 UUIDs plus 19 commas fit in the same filter used by the list.
  query: z.record(z.string(), z.string().max(739)).refine((query) =>
    Object.entries(query).every(([key, value]) => value.length <= (key === "tagIds" ? 739 : key === "sourceDevice" ? 512 : 500)),
  ).transform((query) =>
    Object.fromEntries(
      Object.entries(query).filter(([key, value]) => allowedQueryKeys.has(key) && value),
    ),
  ),
});

export async function savedSearchRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/v1/saved-searches", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    return db.select().from(savedSearches).where(eq(savedSearches.userId, user.id)).orderBy(asc(savedSearches.name));
  });

  app.post("/api/v1/saved-searches", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    const input = SavedSearchInputSchema.parse(request.body);
    try {
      const [saved] = await db.insert(savedSearches).values({
        userId: user.id,
        name: input.name,
        normalizedName: input.name.toLocaleLowerCase("en-US"),
        query: input.query,
        updatedAt: new Date(),
      }).returning();
      return reply.code(201).send(saved);
    } catch (error) {
      if (isUniqueViolation(error)) {
        return reply.code(409).send({ error: "已有同名常用视图，请换个名称" });
      }
      throw error;
    }
  });

  app.delete<{ Params: { id: string } }>(
    "/api/v1/saved-searches/:id",
    async (request, reply) => {
      const user = await requireWebUser(request, reply);
      if (!user) return;
      const params = z.object({ id: z.guid() }).parse(request.params);
      const [deleted] = await db.delete(savedSearches).where(and(eq(savedSearches.id, params.id), eq(savedSearches.userId, user.id))).returning({ id: savedSearches.id });
      if (!deleted) return reply.code(404).send({ error: "Saved search not found" });
      return reply.code(204).send();
    },
  );
}
