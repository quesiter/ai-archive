import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { sqlClient as sql } from "../db.js";
import { requireDevice, requireWebUser } from "../http.js";

const upload = z.object({
  revisionId: z.string().uuid(), sessionId: z.string().min(1).max(512),
  messageKey: z.string().min(1).max(256),
  filename: z.string().min(1).max(256).regex(/^[^\\/\x00-\x1f]+$/),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  size: z.number().int().positive().max(16 * 1024 * 1024),
  data: z.string().max(22369624),
});

export async function attachmentRoutes(app: FastifyInstance) {
  app.post("/api/v1/captures/attachments", { bodyLimit: 23 * 1024 * 1024 }, async (request, reply) => {
    const device = await requireDevice(request, reply);
    if (!device) return;
    if (!device.userId || device.kind !== "chrome_extension") return reply.code(403).send();
    const input = upload.parse(request.body);
    const payload = Buffer.from(input.data, "base64");
    if (payload.length !== input.size || createHash("sha256").update(payload).digest("hex") !== input.digest)
      return reply.code(422).send({ error: "附件摘要或长度不符" });
    const [owner] = await sql`SELECT c.id FROM conversations c
      JOIN conversation_revisions r ON r.conversation_id=c.id
      WHERE r.id=${input.revisionId} AND r.completeness='complete'
      AND c.provider='chatgpt' AND c.external_session_id=${input.sessionId}
      AND c.user_id=${device.userId} AND c.deleted_at IS NULL`;
    if (!owner) return reply.code(404).send();
    await sql`INSERT INTO conversation_attachments (conversation_id,message_key,filename,digest,payload)
      VALUES (${owner.id},${input.messageKey},${input.filename},${input.digest},${payload})
      ON CONFLICT DO NOTHING`;
    // Read from committed storage, including on a repeated request.
    const [saved] = await sql`SELECT a.id, octet_length(a.payload) AS size, encode(sha256(a.payload),'hex') AS digest
      FROM conversation_attachments a JOIN conversations c ON c.id=a.conversation_id
      WHERE a.conversation_id=${owner.id} AND c.user_id=${device.userId} AND c.deleted_at IS NULL
      AND a.message_key=${input.messageKey} AND a.filename=${input.filename} AND a.digest=${input.digest}`;
    if (!saved || saved.digest !== input.digest || saved.size !== input.size) return reply.code(409).send();
    return { id: saved.id, size: saved.size, digest: saved.digest, revisionId: input.revisionId };
  });

  app.get<{ Params: { id: string } }>("/api/v1/conversations/:id/attachments", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    const id = z.string().uuid().parse(request.params.id);
    return await sql`SELECT a.id,a.filename,a.digest,octet_length(a.payload) AS size
      FROM conversation_attachments a JOIN conversations c ON c.id=a.conversation_id
      WHERE c.id=${id} AND c.user_id=${user.id} AND c.deleted_at IS NULL ORDER BY a.created_at`;
  });

  app.get<{ Params: { id: string } }>("/api/v1/attachments/:id", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    const id = z.string().uuid().parse(request.params.id);
    const [file] = await sql`SELECT a.filename,a.payload,a.digest FROM conversation_attachments a
      JOIN conversations c ON c.id=a.conversation_id
      WHERE a.id=${id} AND c.user_id=${user.id} AND c.deleted_at IS NULL`;
    if (!file) return reply.code(404).send();
    if (createHash("sha256").update(file.payload).digest("hex") !== file.digest) return reply.code(409).send();
    const name = encodeURIComponent(file.filename).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16));
    return reply.header("Content-Disposition", "attachment; filename*=UTF-8''" + name)
      .type("application/octet-stream").send(file.payload);
  });
}
