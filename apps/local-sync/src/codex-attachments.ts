import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fromMarkdown } from "mdast-util-from-markdown";
import {
  AttachmentNameSchema, attachmentImageType, codexFileLink, codexFileName, codexOutputFiles, MAX_ATTACHMENT_BYTES,
  MAX_INLINE_ATTACHMENT_BYTES, type CodexAttachmentSource,
} from "@chatarchive/contracts";
import { AttachmentHttpError, bodyDigest, readLocalBody, uploadAttachment } from "./attachments.js";
import { captureMessageFingerprint, codexMessageFromPayload, isCodexImage } from "./parser.js";
import { AuthenticationRevoked } from "./sync-auth.js";
import { lfSeparatedLines, retryDelayMs } from "./sync-runtime.js";

type Reference = { source: CodexAttachmentSource; attempts?: number; retryAt?: number } & (
  { path: string; filename: string } | { start: number; length: number; index: number }
);
export type AttachmentProgress = { formatVersion?: number; offset: number; pending: Reference[]; verified: number; skipped: number };
export const ATTACHMENT_FORMAT_VERSION = 2;
type Transcript = {
  sessionId: string; revisionId: string; conversationId?: string | undefined;
  workingDirectory?: string | undefined; readOffset: number;
};
type Device = { serverUrl: string; deviceToken: string };
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");

export function sixMonthsAgo(now: Date) {
  const date = new Date(now);
  date.setDate(1);
  date.setMonth(date.getMonth() - 6);
  date.setDate(Math.min(now.getDate(), new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate()));
  return date.getTime();
}

// A source-code locator is not necessarily an artifact. Only treat scripts
// and structured project files as downloads when the reference says so.
export function artifactPath(path: string, labeled = false) {
  const normal = path.replaceAll("\\", "/");
  if (/(?:^|[\/_.-])(?:secrets?|passwords?|access[-_]?tokens?|refresh[-_]?tokens?|api[-_]?keys?|private[-_]?keys?|cookies?|credentials?|id_rsa|id_ed25519)(?:[\/_.-]|$)/i.test(normal)
    || /(?:^|\/)(?:auth|config|settings|appsettings|sessions?|tokens?|oauth)(?:\.[^/]*)?\.jsonl?$/i.test(normal)) return false;
  if (labeled || !/\.(?:[cm]?js|ts|py|cmd|sh|ps1|bat|sql|ya?ml|xml|jsonl?)$/i.test(normal)) return true;
  if (/(?:^|\/)(?:outputs?|exports?|deliverables?|artifacts?|release|dist|build|交付|导出)\//i.test(normal)) return true;
  return !normal.includes("/") && !/^(?:package(?:-lock)?|tsconfig(?:\..+)?|pnpm-lock|pnpm-workspace)\./i.test(normal);
}

// Parse the same CommonMark syntax as the reader, including escaped parentheses,
// reference links and spaces in angle brackets. Never use code samples as paths.
export function linkedFiles(text: string) {
  const files = new Map<string, { path: string; filename: string }>();
  if (!text.includes("]") && !text.includes(":codex-file-citation{")) return files.values();
  const definitions = new Map<string, string>();
  const references = new Set<string>();
  type Node = { type: string; children?: Node[]; url?: string; identifier?: string; value?: string };
  const stack: Node[] = [fromMarkdown(text)];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.children) {
      for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!);
    }
    if (node.type === "text" && node.value?.includes(":codex-file-citation{")) {
      for (const { file } of codexOutputFiles(node.value)) if (artifactPath(file.path, true)) files.set(file.path, file);
    } else if (node.type === "definition" && node.identifier && node.url && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, node.url);
    } else if ((node.type === "linkReference" || node.type === "imageReference") && node.identifier) {
      references.add(node.identifier);
    } else if ((node.type === "link" || node.type === "image") && node.url) {
      const file = codexFileLink(node.url);
      if (file && artifactPath(file.path, node.children?.some(c => /下载|交付|导出|download/i.test(c.value ?? ""))))
        files.set(file.path, file);
    }
  }
  for (const name of references) {
    const file = codexFileLink(definitions.get(name) ?? "");
    if (file && artifactPath(file.path, /下载|交付|导出|download/i.test(name))) files.set(file.path, file);
  }
  return files.values();
}

function localPath(cwd: string | undefined, path: string) {
  path = path.replaceAll("\\", "/");
  if (!cwd || !isAbsolute(cwd) || /^[/\\]{2}/.test(cwd) || path.split("/").includes("..")) return;
  const root = resolve(cwd);
  if (root === parse(root).root || !relative(homedir(), root)) return;
  if (/^[a-z]:\//i.test(path) !== (process.platform === "win32") && isAbsolute(path)) return;
  const rel = relative(root, resolve(root, path));
  if (!rel || isAbsolute(rel) || rel.split(sep).some(part =>
    !part || part.startsWith(".") || /[:\x00-\x1f]|[. ]$/.test(part) ||
    /^(?:node_modules|credentials?|secrets?|passwords?|tokens?|auth|cookies?|id_rsa|private[-_]?keys?|con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part))) return;
  return rel;
}

// Do not follow a junction or symlink, including a link in a parent directory.
// Bound the read to the inspected size and verify the opened handle as well.
export async function readCodexFileInfo(cwd: string, path: string) {
  const rel = localPath(cwd, path);
  if (!rel) return;
  const root = resolve(cwd);
  if (relative(root, await realpath(root))) return;
  let target = root;
  for (const component of rel.split(sep)) {
    target = resolve(target, component);
    if ((await lstat(target)).isSymbolicLink()) return;
  }
  const stat = await lstat(target);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_ATTACHMENT_BYTES || relative(target, await realpath(target))) return;
  if (!stat.size) throw new Error("Empty file");
  const bytes = await readLocalBody(target, stat);
  return { bytes, modifiedAt: stat.mtime.toISOString() };
}

export async function readCodexFile(cwd: string, path: string) {
  return (await readCodexFileInfo(cwd, path))?.bytes;
}

// Desktop records explicitly attached files in this header. Never use paths
// from arbitrary user prose, pasted code, shell output or tool results.
export function mentionedFiles(text: string) {
  const header = text.trimStart().split(/^# My request:/m, 1)[0]!;
  if (!header.startsWith("# Files mentioned by the user:")) return [];
  return [...header.matchAll(/^## ([^/\\\r\n]{1,256}): ((?:[a-z]:[\\/]|\/)[^\r\n]+)$/gim)]
    .map(match => ({ name: match[1], link: codexFileLink(match[2]!) }))
    .filter(item => item.link && item.link.filename === item.name).map(item => item.link!);
}

export function clipboardRoot(path: string, dir = tmpdir()) {
  // Include only Codex's explicitly named clipboard image in this user's temp directory.
  if (!isAbsolute(path) || !/^codex-clipboard-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\.(png|jpe?g|webp)$/i.test(relative(dir, path))) return;
  return dir;
}

export const embeddedName = (bytes: Buffer, type: string) => "image-" + hash(bytes).slice(0, 16) + "." + type.slice(6);

function visualRoot(path: string, sessionId?: string) {
  if (!sessionId || !/^[a-f0-9-]{36}$/i.test(sessionId) || !isAbsolute(path)) return;
  const base = join(homedir(), ".codex", "visualizations");
  const [year, month, day, thread] = relative(base, path).split(sep);
  if (thread !== sessionId || !/^\d{4}\/\d{2}\/\d{2}$/.test([year, month, day].join("/"))) return;
  return join(base, year!, month!, day!, thread);
}

export async function referencedFile(cwd: string | undefined, path: string, filename: string, role: string, sessionId?: string) {
  if (!codexFileName(filename) || !artifactPath(path, true)) return;
  const clipboard = role === "user" && clipboardRoot(path);
  const root = clipboard || (role === "assistant" && visualRoot(path, sessionId)) || cwd;
  if (!root) return;
  const info = await readCodexFileInfo(root, path);
  if (!info) return;
  if (clipboard) {
    if (!Buffer.isBuffer(info.bytes)) return;
    const type = attachmentImageType(info.bytes);
    if (!type) return;
    return { ...info, filename: embeddedName(info.bytes, type) };
  }
  return { ...info, filename };
}

function imageData(item: unknown) {
  if (!isCodexImage(item)) return;
  const field = item.image_url ?? item.url;
  const url = field && typeof field === "object" && "url" in field ? field.url : field;
  return typeof url === "string" && /^data:image\/(?:png|jpe?g|webp|gif|avif|bmp);base64,/i.test(url) ? url : undefined;
}

function messageRecord(line: string) {
  const record = JSON.parse(line) as { type?: string; timestamp?: unknown; payload?: Record<string, unknown> } | null;
  if (!record || record.type !== "response_item") return;
  const payload = record.payload;
  if (payload?.type !== "message" || (payload.role !== "assistant" && payload.role !== "user")) return;
  const message = codexMessageFromPayload(payload, 0, record.timestamp);
  if (!message) return;
  const source: CodexAttachmentSource = { role: payload.role, createdAt: message.createdAt,
    fingerprint: captureMessageFingerprint(message) };
  return { source, text: message.segments[0]!.content, items: Array.isArray(payload.content) ? payload.content : [] };
}

// Save only byte ranges for embedded images. Neither state nor capture JSON
// contains the base64 payload. Recheck identity on reopen before uploading.
async function embeddedFile(path: string, ref: Extract<Reference, { start: number }>) {
  const file = await open(path, "r");
  const data = Buffer.alloc(ref.length);
  try {
    const { bytesRead } = await file.read(data, 0, data.length, ref.start);
    if (bytesRead !== ref.length) return;
  } finally { await file.close(); }
  const record = messageRecord(data.toString("utf8"));
  if (!record || record.source.fingerprint !== ref.source.fingerprint || record.source.createdAt !== ref.source.createdAt) return;
  const url = imageData(record.items[ref.index]);
  if (!url) return;
  const encoded = url.slice(url.indexOf(",") + 1);
  if (encoded.length > 4 * Math.ceil(MAX_INLINE_ATTACHMENT_BYTES / 3)) return;
  const bytes = Buffer.from(encoded, "base64");
  const type = attachmentImageType(bytes);
  if (!type || bytes.length > MAX_INLINE_ATTACHMENT_BYTES || bytes.toString("base64") !== encoded) return;
  return { bytes, filename: embeddedName(bytes, type) };
}

async function discover(path: string, file: Transcript, progress: AttachmentProgress, since: number) {
  // Revisit the previous six months once for newly supported formats. Keep
  // existing image retries and don't upload the old inline images again.
  const reviewed = progress.formatVersion === ATTACHMENT_FORMAT_VERSION ? 0 : progress.offset;
  if (reviewed) progress.offset = 0;
  progress.formatVersion = ATTACHMENT_FORMAT_VERSION;
  if (file.readOffset <= progress.offset) return;
  const stream = createReadStream(path, { start: progress.offset, end: file.readOffset - 1, encoding: "utf8" });
  for await (const line of lfSeparatedLines(stream, true)) {
    const start = progress.offset;
    const length = Buffer.byteLength(line);
    progress.offset = Math.min(file.readOffset, start + length + 1);
    if (!line.includes("response_item") || (!line.includes("]") && !line.includes("image") &&
        !line.includes("Files mentioned by the user") && !line.includes(":codex-file-citation{"))) continue;
    try {
      const record = messageRecord(line);
      if (!record) continue;
      const { source, text, items } = record;
      if (source.createdAt && Date.parse(source.createdAt) < since) continue;
      for (const [index, item] of items.entries()) {
        if (start >= reviewed && imageData(item)) progress.pending.push({ source, start, length, index });
      }
      for (const link of source.role === "assistant" ? linkedFiles(text) : mentionedFiles(text)) {
        if (start < reviewed && /\.(?:md|markdown|html?|png|jpe?g|gif|webp|avif|bmp|svg|tiff?|heic)$/i.test(link.filename)
          && !text.includes(":codex-file-citation{")) continue;
        const clip = source.role === "user" && clipboardRoot(link.path);
        if (clip && items.some(item => imageData(item))) continue;
        const rel = clip || (source.role === "assistant" && visualRoot(link.path, file.sessionId))
          ? link.path : localPath(file.workingDirectory, link.path);
        if (rel && AttachmentNameSchema.safeParse(link.filename).success) {
          progress.pending.push({ source, path: rel.replaceAll("\\", "/"), filename: link.filename });
        } else progress.skipped++;
      }
    } catch { progress.skipped++; }
  }
}

export function createAttachmentUploader(device: Device, delayMs: number) {
  let nextUpload = 0;
  let pausedUntil = 0;
  return async function collect(path: string, file: Transcript, previous: AttachmentProgress | undefined, since: number) {
    const progress = previous ?? { offset: 0, pending: [], verified: 0, skipped: 0 };
    await discover(path, file, progress, since);
    if (!progress.pending.length || Date.now() < pausedUntil) return progress;
    const remaining: Reference[] = [];
    for (const ref of progress.pending) {
      if (Date.now() < pausedUntil || (ref.retryAt && ref.retryAt > Date.now())) {
        remaining.push(ref);
        continue;
      }
      try {
        const item = "path" in ref
          ? await referencedFile(file.workingDirectory, ref.path, ref.filename, ref.source.role, file.sessionId)
          : await embeddedFile(path, ref);
        if (!item?.bytes) { progress.skipped++; continue; }
        if (nextUpload > Date.now()) await delay(nextUpload - Date.now());
        nextUpload = Date.now() + Math.max(420, delayMs);
        await uploadAttachment(device, { sessionId: file.sessionId, conversationId: file.conversationId,
          revisionId: file.revisionId, source: ref.source, filename: item.filename, digest: bodyDigest(item.bytes),
          ...("modifiedAt" in item && typeof item.modifiedAt === "string" ? { modifiedAt: item.modifiedAt } : {}) }, item.bytes);
        progress.verified++;
      } catch (error) {
        if (error instanceof AuthenticationRevoked) throw error;
        const status = error instanceof AttachmentHttpError ? error.status : 0;
        const attempt = (ref.attempts ?? 0) + 1;
        if (error instanceof AttachmentHttpError && status === 429) {
          pausedUntil = Date.now() + Math.max(60_000, retryDelayMs(attempt, error.retryAfter));
          remaining.push(ref);
        } else if (attempt < 3 && (!status || status >= 500 || status === 408)) {
          remaining.push({ ...ref, attempts: attempt, retryAt: Date.now() + retryDelayMs(attempt) });
        } else progress.skipped++;
      }
    }
    progress.pending = remaining;
    return progress;
  };
}
