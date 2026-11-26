// Only opted-in list and lookup responses enter this session-local, bounded cache.
const MAX_ENTRIES = 64;
const FRESH_MS = 30_000;
const entries = new Map<string, { value: unknown; savedAt: number }>();
const pending = new Map<string, Promise<unknown>>();

export let loadGeneration = 0;

export function invalidateLoads() {
  loadGeneration += 1;
  entries.clear();
  pending.clear();
}

export function cachedLoad<T>(key?: string) {
  return key ? entries.get(key) as { value: T; savedAt: number } | undefined : undefined;
}

export function fetchLoad<T>(key: string | undefined, loader: () => Promise<T>, force: boolean): Promise<T> {
  if (!key) return loader();
  const cached = cachedLoad<T>(key);
  if (!force && cached && Date.now() - cached.savedAt < FRESH_MS) return Promise.resolve(cached.value);
  const active = pending.get(key);
  if (active) return active as Promise<T>;
  const request = loader().then(value => {
    // A write or logout may invalidate this key before its GET completes.
    if (pending.get(key) === request) {
      entries.delete(key);
      entries.set(key, { value, savedAt: Date.now() });
      if (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value!);
    }
    return value;
  }).finally(() => { if (pending.get(key) === request) pending.delete(key); });
  pending.set(key, request);
  return request;
}
