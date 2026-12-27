import {
  AttachmentNameSchema, attachmentImageType, CodexAttachmentSourceSchema,
  codexFileName, codexMessageKey, isVideoAttachment, MAX_ATTACHMENT_BYTES, MAX_INLINE_ATTACHMENT_BYTES,
} from "@ai-archive/contracts";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { sqlClient as sql } from "../db.js";
import { requireDevice, requireWebUser } from "../http.js";
import { ensureContent, streamContent, validateTransfer } from "../services/attachment-content.js";

const key = z.string().min(1).max(256).regex(/^[^\x00-\x1f]+$/);
const metadata = z.object({
  messageKey: key.optional(),
  filename: AttachmentNameSchema,
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  size: z.number().int().positive().max(MAX_ATTACHMENT_BYTES),
  reuse: z.literal(true).optional(),
  part: z.number().int().min(0).max(127).optional(),
});
const encodedLimit = Math.ceil(MAX_INLINE_ATTACHMENT_BYTES / 3) * 4;
const transfer = metadata.extend({ data: z.string().max(encodedLimit).optional() });
const deviceUpload = transfer.extend({
  sessionId: z.string().min(1).max(512).regex(/^[^\x00-\x1f]+$/),
});
const extension = deviceUpload.extend({ revisionId: z.uuid(), messageKey: key }).strict();
const sync = deviceUpload.extend({ conversationId: z.uuid() }).strict();

const codex = deviceUpload.omit({ messageKey: true }).extend({
  provider: z.literal("codex"), revisionId: z.guid(), conversationId: z.guid().optional(),
  sessionId: z.string().min(1).max(1024).regex(/^[^\x00-\x1f]+$/),
  filename: AttachmentNameSchema.refine(codexFileName),
  modifiedAt: z.string().datetime({ offset: true }).optional(),
  source: CodexAttachmentSourceSchema,
}).strict();

type Target = { conversationId?: string | undefined; sessionId?: string; revisionId?: string };
async function store(reply: FastifyReply, userId: string, actor: string, target: Target,
  input: z.infer<typeof metadata>, payload: Buffer | undefined, local?: z.infer<typeof codex>) {
  validateTransfer(input, payload);

  let messageKey = input.messageKey ?? "";
  const { sessionId, conversationId, revisionId } = target;
  const manualCodexId = !sessionId && messageKey.startsWith("codex:") && z.guid().safeParse(messageKey.slice(6)).success
    ? messageKey.slice(6) : undefined;
  const id = await sql.begin(async tx => {
    // Lock the conversation while reconciling a historical copy with a message attachment.
    const [owner] = await tx`SELECT c.id FROM conversations c
      WHERE c.user_id=${userId} AND c.deleted_at IS NULL
      ${conversationId ? tx`AND c.id=${conversationId}` : tx``}
      ${sessionId ? tx`AND c.provider=${local ? "codex" : "chatgpt"} AND c.external_session_id=${sessionId}` : tx``}
      ${messageKey ? tx`AND EXISTS (SELECT 1 FROM conversation_revisions r
        JOIN messages m ON m.revision_id=r.id WHERE r.conversation_id=c.id
        AND ${manualCodexId ? tx`c.provider='codex' AND m.id=${manualCodexId} AND m.role IN ('assistant','user')`
          : tx`m.external_message_id=${messageKey}`} ${revisionId ? tx`AND r.id=${revisionId}` : tx``})` : tx``}
      FOR UPDATE`;
    if (!owner) return null;
    if (local) {
      // Capture can redact segments or renumber a merged history. A unique
      // source timestamp survives both. Break ties only with an exact fingerprint.
      const { role, createdAt, fingerprint } = local.source;
      const rows = await tx`SELECT m.id, m.fingerprint FROM messages m
        JOIN conversation_revisions r ON r.id=m.revision_id
        WHERE r.conversation_id=${owner.id} AND r.id=${local.revisionId} AND m.role=${role}
          AND ${createdAt ? tx`m.source_created_at=${createdAt}` : tx`m.fingerprint=${fingerprint}`}
        ORDER BY (m.fingerprint IS NOT DISTINCT FROM ${fingerprint}) DESC LIMIT 2`;
      if (!rows[0] || (rows[1] && (rows[0].fingerprint !== fingerprint || rows[1].fingerprint === fingerprint))) return null;
      messageKey = codexMessageKey(String(rows[0].id));
    }
    const content = await ensureContent(tx, userId, actor, input, payload);
    if (content !== "ready") return content;
    // An unbound import can reuse an already linked file, never guess its message.
    const [match] = await tx`SELECT id,message_key FROM conversation_attachments
      WHERE conversation_id=${owner.id} AND filename=${input.filename} AND digest=${input.digest}
      AND (${messageKey}='' OR message_key IN ('',${messageKey}))
      ORDER BY (message_key=${messageKey}) DESC,created_at,id LIMIT 1`;
    if (match) {
      if (local?.modifiedAt) await tx`UPDATE conversation_attachments SET source_modified_at=${local.modifiedAt}
        WHERE id=${match.id} AND source_modified_at IS NULL`;
      if (messageKey && !match.message_key)
        await tx`UPDATE conversation_attachments SET message_key=${messageKey} WHERE id=${match.id}`;
      return String(match.id);
    }
    const [created] = await tx`INSERT INTO conversation_attachments (conversation_id,message_key,filename,digest,source_modified_at)
      VALUES (${owner.id},${messageKey},${input.filename},${input.digest},${local?.modifiedAt ?? null}) RETURNING id`;
    return String(created!.id);
  });
  if (!id) return reply.code(404).send({ error: "找不到对应的会话或消息" });
  if (id === "missing") return reply.code(204).send();
  if (id === "pending") return reply.code(202).send({ part: input.part, digest: input.digest });
  if (id === "invalid") return reply.code(422).send({ error: "附件摘要或长度不符" });
  const [saved] = await sql`SELECT a.id,a.conversation_id AS "conversationId",a.filename,
    NULLIF(a.message_key,'') AS "messageKey",b.byte_size AS size,b.digest
    FROM conversation_attachments a JOIN conversations c ON c.id=a.conversation_id
    JOIN attachment_blobs b ON b.digest=a.digest
    WHERE a.id=${id} AND c.user_id=${userId} AND c.deleted_at IS NULL`;
  if (!saved || saved.digest !== input.digest || saved.size !== input.size ||
      (messageKey && saved.messageKey !== messageKey)) return reply.code(409).send({ error: "服务器附件校验失败" });
  return { ...saved, revisionId, sessionId, ...(local ? { provider: local.provider, source: local.source } : {}) };
}

export async function attachmentRoutes(app: FastifyInstance) {
  app.post("/api/v1/captures/attachments", { bodyLimit: encodedLimit + 16384 }, async (request, reply) => {
    const device = await requireDevice(request, reply);
    if (!device) return;
    if (!device.userId || !["chrome_extension", "openclaw_sync"].includes(device.kind)) return reply.code(403).send();
    const input = device.kind === "chrome_extension" ? extension.parse(request.body)
      : (request.body as { provider?: unknown } | null)?.provider === "codex" ? codex.parse(request.body) : sync.parse(request.body);
    const payload = input.data === undefined ? undefined : Buffer.from(input.data, "base64");
    if (payload && payload.toString("base64") !== input.data) return reply.code(422).send({ error: "附件编码无效" });
    return store(reply, device.userId, device.userId + ":" + device.id, input, input, payload, "provider" in input ? input : undefined);
  });

  app.post<{ Params: { id: string } }>("/api/v1/conversations/:id/attachments", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    const conversationId = z.uuid().parse(request.params.id);
    if (!request.isMultipart()) {
      const input = transfer.strict().parse(request.body);
      return store(reply, user.id, user.id, { conversationId }, input,
        input.data === undefined ? undefined : Buffer.from(input.data, "base64"));
    }
    const part = await request.file({ limits: { fileSize: MAX_INLINE_ATTACHMENT_BYTES + 1, files: 1, fields: 1, parts: 2, fieldSize: 4096 } });
    if (!part || part.fieldname !== "file") return reply.code(400).send({ error: "请选择一个文件" });
    const field = part.fields.metadata;
    if (!field || Array.isArray(field) || field.type !== "field" || typeof field.value !== "string")
      return reply.code(400).send({ error: "缺少附件信息" });
    let info: unknown;
    try { info = JSON.parse(field.value); } catch { return reply.code(400).send({ error: "附件信息格式错误" }); }
    const input = metadata.strict().parse(info);
    if (isVideoAttachment(part.filename, undefined, part.mimetype)) return reply.code(415).send({ error: "不采集视频文件" });
    const payload = await part.toBuffer();
    if (part.file.truncated) return reply.code(413).send({ error: "大文件请分片上传" });
    return store(reply, user.id, user.id, { conversationId }, input, payload);
  });

  app.get<{ Params: { id: string } }>("/api/v1/conversations/:id/attachments", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    const id = z.uuid().parse(request.params.id);
    const files = await sql`SELECT a.id,a.filename,a.digest,NULLIF(a.message_key,'') AS "messageKey",
      b.byte_size AS size,substring(p.payload FROM 1 FOR 12) AS prefix,
      a.created_at AS "collectedAt",a.source_modified_at AS "modifiedAt",
      (a.source_modified_at > m.source_created_at) AS "changedSinceMessage"
      FROM conversation_attachments a JOIN conversations c ON c.id=a.conversation_id
      JOIN attachment_blobs b ON b.digest=a.digest
      JOIN attachment_parts p ON p.digest=a.digest AND p.part=0
      LEFT JOIN messages m ON m.id=CASE WHEN a.message_key ~ '^codex:[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
        THEN substring(a.message_key FROM 7)::uuid END
        AND EXISTS(SELECT 1 FROM conversation_revisions r WHERE r.id=m.revision_id AND r.conversation_id=c.id)
      WHERE c.id=${id} AND c.user_id=${user.id} AND c.deleted_at IS NULL ORDER BY a.created_at,a.id`;
    return files.map(({ prefix, ...file }) => ({ ...file, previewType: attachmentImageType(prefix) }));
  });

  app.get<{ Params: { id: string }; Querystring: { preview?: string } }>("/api/v1/attachments/:id", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    const id = z.uuid().parse(request.params.id);
    const [file] = await sql`SELECT a.filename,b.byte_size,substring(p.payload FROM 1 FOR 12) AS prefix,a.digest
      FROM conversation_attachments a
      JOIN conversations c ON c.id=a.conversation_id
      JOIN attachment_blobs b ON b.digest=a.digest
      JOIN attachment_parts p ON p.digest=a.digest AND p.part=0
      WHERE a.id=${id} AND c.user_id=${user.id} AND c.deleted_at IS NULL`;
    if (!file) return reply.code(404).send();
    const content = () => reply.header("Content-Length", file.byte_size).send(streamContent(file.digest, file.byte_size));
    if (request.query.preview === "1") {
      const type = attachmentImageType(file.prefix);
      if (!type) return reply.code(415).send();
      reply.header("Content-Security-Policy", "default-src 'none'; sandbox")
        .header("Content-Disposition", "inline").type(type);
      return content();
    }
    const name = encodeURIComponent(file.filename).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16));
    reply.header("Content-Disposition", "attachment; filename*=UTF-8''" + name).type("application/octet-stream");
    return content();
  });
}
