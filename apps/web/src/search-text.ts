/** Prefer an exact phrase when available, then highlight individual search terms. */
export function searchPattern(query: string, extra: string[] = []): RegExp | null {
  const phrase = query.trim();
  const terms = new Set([phrase, ...phrase.split(/\s+/u), ...extra].filter(Boolean));
  if (!terms.size) return null;
  const escaped = [...terms].sort((left, right) => right.length - left.length)
    .map(term => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`(${escaped.join("|")})`, "giu");
}
