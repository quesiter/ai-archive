import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireWebUser } from "../http.js";
import {
  createReadOnlyAccessToken,
  listReadOnlyAccessTokens,
  revokeReadOnlyAccessToken,
} from "../services/access-tokens.js";

const CreateAccessTokenSchema = z.object({
  name: z.string().trim().min(1).max(128),
  encryptionEnabled: z.boolean().default(false),
  allowedProjectIds: z.array(z.guid()).min(1).max(100).nullable().optional(),
  expiresInDays: z.number().int().min(1).max(3650).nullable().optional(),
});

export async function accessTokenRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/v1/access-tokens", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    return { items: await listReadOnlyAccessTokens(user.id) };
  });

  app.post("/api/v1/access-tokens", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    const input = CreateAccessTokenSchema.parse(request.body);
    const created = await createReadOnlyAccessToken({
      userId: user.id,
      name: input.name,
      encryptionEnabled: input.encryptionEnabled,
      allowedProjectIds: input.allowedProjectIds ?? null,
      expiresInDays: input.expiresInDays ?? null,
    });
    return reply.code(201).send(created);
  });

  app.delete("/api/v1/access-tokens/:id", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    const { id } = z.object({ id: z.guid() }).parse(request.params);
    const revoked = await revokeReadOnlyAccessToken(user.id, id);
    if (!revoked) {
      return reply.code(404).send({ error: "只读访问密钥不存在或已吊销" });
    }
    return reply.code(204).send();
  });
}
