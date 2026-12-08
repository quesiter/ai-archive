import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireWebUser } from "../http.js";
import { backfillConversationCodeRefs, searchCodeRefs } from "../services/code-refs.js";

const CodeRefQuerySchema = z.object({
  file: z.string().trim().max(500).optional(),
  repo: z.string().trim().max(500).optional(),
  projectId: z.guid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  offset: z.coerce.number().int().min(0).default(0),
});

export async function codeRefRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/v1/code-refs", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    const query = CodeRefQuerySchema.parse(request.query);
    return searchCodeRefs({ ...query, userId: user.id });
  });

  app.post("/api/v1/code-refs/backfill", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    const body = z
      .object({ limit: z.coerce.number().int().min(1).max(1000).default(200) })
      .parse(request.body ?? {});
    return backfillConversationCodeRefs(body.limit, user.id);
  });
}
