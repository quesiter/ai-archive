import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { ATTACHMENT_PART_BYTES, ATTACHMENT_PROBE_BYTES, isVideoAttachment, MAX_INLINE_ATTACHMENT_BYTES } from "@chatarchive/contracts";
import type { TransactionSql } from "postgres";
import { sqlClient as sql } from "../db.js";

type Content = { digest: string; size: number; filename: string; part?: number | undefined; reuse?: true | undefined };
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

export function invalidContent(message: string, statusCode = 422): never {
  throw Object.assign(new Error(message), { statusCode });
}

export function validateTransfer(file: Content, bytes: Buffer | undefined) {
  const { size, digest, filename, part, reuse } = file;
  if (isVideoAttachment(filename, part ? undefined : bytes)) invalidContent("不采集视频文件", 415);
  if (reuse) {
    if (bytes || part !== undefined) invalidContent("复用请求不应包含文件内容");
    return;
  }
  if (!bytes) invalidContent("缺少附件内容");
  if (part === undefined) {
    if (size > MAX_INLINE_ATTACHMENT_BYTES) invalidContent("大文件请分片上传", 413);
    if (size !== bytes.length || sha(bytes) !== digest) invalidContent("附件摘要或长度不符");
  } else if (size <= MAX_INLINE_ATTACHMENT_BYTES ||
    bytes.length !== Math.min(size - part * ATTACHMENT_PART_BYTES, ATTACHMENT_PART_BYTES) || !bytes.length) {
    invalidContent("附件分片长度或序号不符");
  }
}

// Only a link owned by this account can authorize a hash-only upload.
// Cross-account deduplication always requires proof of the complete bytes.
export async function ensureContent(tx: TransactionSql, userId: string, actor: string, file: Content, bytes?: Buffer) {
  const { digest, size, part } = file;
  if (file.reuse) {
    const [owned] = await tx`SELECT b.digest, substring(p.payload FROM 1 FOR ${ATTACHMENT_PROBE_BYTES}::integer) AS prefix
      FROM attachment_blobs b JOIN attachment_parts p ON p.digest=b.digest AND p.part=0
      WHERE b.digest=${digest} AND b.byte_size=${size} AND EXISTS (
        SELECT FROM conversation_attachments a JOIN conversations c ON c.id=a.conversation_id
        WHERE a.digest=b.digest AND c.user_id=${userId} AND c.deleted_at IS NULL)
      FOR UPDATE OF b`;
    if (!owned) return "missing";
    if (isVideoAttachment(file.filename, owned.prefix)) invalidContent("不采集视频文件", 415);
    return "ready";
  }
  if (part !== undefined) {
    // No connection or transaction is held between network requests. Staging
    // is scoped to the uploader and account, never looked up by digest alone.
    await tx`SELECT pg_advisory_xact_lock(41317, hashtext(${actor}))`;
    if (part === 0) {
      await tx`DELETE FROM attachment_upload_parts WHERE actor=${actor}
        AND (touched_at < now()-interval '2 hours' OR digest=${digest})`;
      const [quota] = await tx`SELECT count(DISTINCT digest)::int AS n FROM attachment_upload_parts WHERE actor=${actor}`;
      if (quota!.n >= 3) invalidContent("请等待其他大文件完成后再试", 429);
    } else {
      const [previous] = await tx`SELECT 1 FROM attachment_upload_parts
        WHERE actor=${actor} AND digest=${digest} AND part=${part-1}`;
      if (!previous) invalidContent("分片已过期，请重新上传", 409);
    }
    await tx`INSERT INTO attachment_upload_parts(actor,digest,part,payload)
      VALUES (${actor},${digest},${part},${bytes!}) ON CONFLICT (actor,digest,part)
      DO UPDATE SET payload=EXCLUDED.payload,touched_at=now()`;
    if ((part+1)*ATTACHMENT_PART_BYTES < size) return "pending";
    const hash = createHash("sha256");
    let count = 0, total = 0;
    for await (const [piece] of tx`SELECT part,payload FROM attachment_upload_parts
      WHERE actor=${actor} AND digest=${digest} ORDER BY part`.cursor(1)) {
      if (!piece || piece.part !== count++ || (piece.part < part && piece.payload.length !== ATTACHMENT_PART_BYTES))
        invalidContent("附件分片缺失");
      hash.update(piece.payload);
      total += piece.payload.length;
    }
    if (total !== size || count !== part + 1 || hash.digest("hex") !== digest) {
      await tx`DELETE FROM attachment_upload_parts WHERE actor=${actor} AND digest=${digest}`;
      return "invalid";
    }
  }
  // Serialize the content write even when two different conversations upload
  // the same original concurrently. Only the winner writes the binary parts.
  await tx`SELECT pg_advisory_xact_lock(41318, hashtext(${digest}))`;
  const [existing] = await tx`SELECT byte_size FROM attachment_blobs WHERE digest=${digest} FOR UPDATE`;
  if (existing && existing.byte_size !== size) invalidContent("已有附件长度不符", 409);
  if (!existing) {
    await tx`INSERT INTO attachment_blobs(digest,byte_size) VALUES(${digest},${size})`;
    if (part === undefined) {
      await tx`INSERT INTO attachment_parts(digest,part,payload,part_hash) VALUES(${digest},0,${bytes!},${digest})`;
    } else {
      await tx`INSERT INTO attachment_parts(digest,part,payload,part_hash)
        SELECT digest,part,payload,encode(sha256(payload),'hex') FROM attachment_upload_parts
        WHERE actor=${actor} AND digest=${digest}`;
    }
  }
  if (part !== undefined) await tx`DELETE FROM attachment_upload_parts WHERE actor=${actor} AND digest=${digest}`;
  return "ready";
}

export function streamContent(digest: string, size: number) {
  async function* read() {
    const hash = createHash("sha256");
    let offset = 0;
    for (let i = 0; offset < size; i++) {
      const [piece] = await sql`SELECT payload,part_hash FROM attachment_parts WHERE digest=${digest} AND part=${i}`;
      if (!piece || sha(piece.payload) !== piece.part_hash) throw new Error("附件分片校验失败");
      offset += piece.payload.length;
      hash.update(piece.payload);
      if (offset > size || (offset === size && hash.digest("hex") !== digest)) throw new Error("附件校验失败");
      yield piece.payload;
    }
  }
  return Readable.from(read(), { objectMode: false });
}
