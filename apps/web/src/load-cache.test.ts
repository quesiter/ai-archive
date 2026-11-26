import { beforeEach, describe, expect, it, vi } from "vitest";
import { cachedLoad, fetchLoad, invalidateLoads } from "./load-cache.js";

beforeEach(invalidateLoads);

function delayed<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(accept => { resolve = accept; });
  return { promise, resolve };
}

describe("shared web loader", () => {
  it("coalesces requests for the same key and serves a fresh response after navigating back", async () => {
    const delayedRead = delayed<number>();
    const loader = vi.fn(() => delayedRead.promise);
    const first = fetchLoad("same", loader, false);
    const second = fetchLoad("same", loader, true);
    expect(first).toBe(second);
    delayedRead.resolve(7);
    expect(await first).toBe(7);
    expect(await fetchLoad("same", loader, false)).toBe(7);
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("discards a stale pending GET after a write, including when the newer GET completes first", async () => {
    const slow = delayed<string>();
    const old = fetchLoad("lookup", () => slow.promise, false);
    invalidateLoads();
    await fetchLoad("lookup", async () => "after mutation", false);
    slow.resolve("before mutation");
    await old;
    expect(cachedLoad("lookup")?.value).toBe("after mutation");
  });

  it("retains prior data on refresh failure and retries without caching errors", async () => {
    await fetchLoad("refresh", async () => "original", false);
    await expect(fetchLoad("refresh", async () => { throw Error("offline"); }, true)).rejects.toThrow("offline");
    expect(cachedLoad("refresh")?.value).toBe("original");
    expect(await fetchLoad("refresh", async () => "update", true)).toBe("update");
  });

  it("expires responses and bounds retained keys", async () => {
    vi.useFakeTimers();
    try {
      await fetchLoad("old", async () => 1, false);
      vi.advanceTimersByTime(30_001);
      expect(await fetchLoad("old", async () => 2, false)).toBe(2);
      for (let i = 0; i < 64; i++) await fetchLoad(String(i), async () => i, false);
      expect(cachedLoad("old")).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });
});
