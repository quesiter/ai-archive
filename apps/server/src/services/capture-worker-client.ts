import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import type { CaptureMessage } from "@chatarchive/contracts";
import type { captureComputations } from "./capture.js";

type Operations = typeof captureComputations;
type Operation = keyof Operations;

export function heavyCapture(messages: readonly CaptureMessage[]) {
  if (messages.length > 64) return true;
  let size = 0;
  for (const message of messages) for (const segment of message.segments) {
    size += segment.content.length;
    if (size > 16_384) return true;
  }
  return false;
}

let worker: Worker | undefined;
let queue: Promise<unknown> = Promise.resolve();

function getWorker() {
  if (worker) return worker;
  // The production bundle puts its entries alongside the shared chunks.
  // During development tsx must install its resolver inside the new thread.
  worker = fileURLToPath(import.meta.url).endsWith(".ts")
    ? new Worker(new URL("./capture-worker-dev.mjs", import.meta.url), { execArgv: [] })
    : new Worker(new URL("./capture-compute-worker.js", import.meta.url), { execArgv: [] });
  const instance = worker;
  instance.on("exit", () => { if (worker === instance) worker = undefined; });
  instance.unref();
  return instance;
}

// Send one job at a time, so concurrent large captures are not copied into
// another V8 heap before it can process them. A failed worker is replaceable.
export function runCaptureWorker<K extends Operation>(
  operation: K, input: Parameters<Operations[K]>[0],
): Promise<ReturnType<Operations[K]>> {
  const next = queue.then(() => new Promise<ReturnType<Operations[K]>>((resolve, reject) => {
    const instance = getWorker();
    instance.ref();
    const cleanup = () => {
      instance.off("message", onMessage);
      instance.off("error", onError);
      instance.off("exit", onExit);
      instance.unref();
    };
    const onError = (error: Error) => {
      cleanup();
      if (worker === instance) worker = undefined;
      reject(error);
    };
    const onExit = (code: number) => onError(new Error(`Capture worker exited with code ${code}`));
    const onMessage = (response: { value: ReturnType<Operations[K]>; error?: string }) => {
      cleanup();
      if (response.error) reject(new Error(response.error));
      else resolve(response.value);
    };
    instance.once("message", onMessage);
    instance.once("error", onError);
    instance.once("exit", onExit);
    try { instance.postMessage({ operation, input }); }
    catch (error) { cleanup(); reject(error); }
  }));
  queue = next.then(() => undefined, () => undefined);
  return next;
}
