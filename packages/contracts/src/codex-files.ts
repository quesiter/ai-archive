// Shared by the transcript reader and the Markdown renderer. This recognizes a
// reference only. The sync agent separately enforces filesystem boundaries.
export function codexFileName(name: string) {
  // Explicit document, data, media and release formats. Do not turn every
  // mentioned repository path or credential into an automatic upload.
  return /\.(?:md|markdown|html?|png|jpe?g|gif|webp|avif|bmp|svg|tiff?|heic|heif|ico|pdf|docx?|xlsx?|pptx?|xlsm|pptm|docm|odt|ods|odp|rtf|epub|csv|tsv|txt|log|sha256|jsonl?|ndjson|opml|xml|ya?ml|zip|tar|gz|tgz|bz2|xz|zst|7z|rar|apk|aab|exe|msi|dmg|pkg|deb|rpm|ipa|glb|gltf|blend|dxf|dwg|obj|stl|step|psd|wav|mp3|m4a|flac|aac|ogg|opus|srt|vtt|patch|diff|mjs|cjs|js|ts|py|ps1|sh|cmd|bat|sql|wsb|ipynb)$/i.test(name);
}

// The fourth MPEG-TS sync marker is at zero-based offset 564. Blob.slice
// excludes its end, and PostgreSQL substring takes a byte count.
const TS_PACKET_BYTES = 188;
export const ATTACHMENT_PROBE_BYTES = 3 * TS_PACKET_BYTES + 1;

// Use names, declared media types and common container signatures. Keep
// TypeScript and audio-only M4A, Ogg, WAV, AVIF and WebP distinct from video.
export function isVideoAttachment(name: string, bytes?: Uint8Array, mime = "") {
  if (/^video\//i.test(mime.trim()) ||
    /\.(?:mp4|m4v|mov|qt|webm|mkv|avi|flv|f4v|wmv|asf|mpe?g|mpe|mpv|m2v|m2ts|mts|vob|3gp2?|3g2|ogv|rm|rmvb|divx|mxf|m4s|hevc|h26[45]|m3u8)$/i.test(name.trim().replace(/[. ]+$/, ""))) return true;
  if (!bytes) return false;
  const s = String.fromCharCode(...bytes.subarray(0, 48));
  if (s.slice(4, 8) === "ftyp") {
    return !/^(?:M4A |M4B |M4P |F4A |avif|avis|heic|heix|hevc|mif1|msf1|jxl |jpl |crx )/i.test(s.slice(8));
  }
  return (s.startsWith("RIFF") && s.slice(8, 12) === "AVI ") ||
    s.startsWith("\x1a\x45\xdf\xa3") || s.startsWith("FLV\x01") ||
    s.startsWith("\x00\x00\x01\xba") || s.startsWith("\x00\x00\x01\xb3") ||
    (s.startsWith("OggS") && s.includes("theora")) ||
    (bytes[0] === 0x47 && bytes[TS_PACKET_BYTES] === 0x47 &&
      bytes[2 * TS_PACKET_BYTES] === 0x47 && bytes[3 * TS_PACKET_BYTES] === 0x47);
}

export function codexFileLink(url: string) {
  let path: string;
  try { path = decodeURIComponent(url.split(/[?#]/, 1)[0]!).replaceAll("\\", "/"); }
  catch { return; }
  if (/^file:\/{3}(?!\/)/i.test(path)) path = path.slice(7);
  if (/^\/[a-z]:\//i.test(path)) path = path.slice(1);
  if (path.length > 4096 || path.startsWith("//") || /[\x00-\x1f\x7f:]/.test(path.replace(/^[a-z]:\//i, ""))) return;
  const filename = path.split("/").at(-1)!;
  return codexFileName(filename) ? { path, filename } : undefined;
}

export function* codexOutputFiles(text: string) {
  for (const match of text.matchAll(/:codex-file-citation\{([^{}\n]{1,4608})\}/g)) {
    const attrs = match[1]!;
    const path = /(?:^|\s)path="([^"\n]+)"/.exec(attrs)?.[1];
    if (!path || !/(?:^|\s)purpose="output"(?:\s|$)/.test(attrs)) continue;
    const file = codexFileLink(path);
    if (file) yield { file, start: match.index, end: match.index + match[0].length, url: path };
  }
}

// Codex JSONL has no stable external message ID. Use the server's persisted
// message UUID, which survives reordering and differs across conversations.
export function codexMessageKey(messageId: string) {
  return "codex:" + messageId;
}

export function attachmentImageType(bytes: Uint8Array) {
  const head = Array.from(bytes.subarray(0, 12), byte => byte.toString(16).padStart(2, "0")).join("");
  if (head.startsWith("89504e470d0a1a0a")) return "image/png";
  if (head.startsWith("ffd8ff")) return "image/jpeg";
  if (/^47494638(37|39)61/.test(head)) return "image/gif";
  if (/^52494646.{8}57454250/.test(head)) return "image/webp";
  if (/^.{8}66747970617669(?:66|73)$/.test(head)) return "image/avif";
  if (head.startsWith("424d")) return "image/bmp";
  return null;
}
