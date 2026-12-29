// Keep ChatArchive credentials (including those in older conversations) out of both stored text and diagnostic logs.
export const archiveCredentialPattern = /(?:\b(?:chat)?archive_ro_[A-Za-z0-9_-]{16,}|\b(?:(?:chat)?archive_session|x-(?:chat)?archive-signature)["']?\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{8,})/gi;

export function parseBearerToken(header: string | undefined): string | undefined {
  return header?.match(/^Bearer[ \t]+([^\s,]+)[ \t]*$/i)?.[1];
}
