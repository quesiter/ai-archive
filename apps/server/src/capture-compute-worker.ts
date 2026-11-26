import { parentPort } from "node:worker_threads";
import { captureComputations } from "./services/capture.js";

parentPort!.on("message", ({ operation, input }: { operation: keyof typeof captureComputations; input: never }) => {
  try {
    parentPort!.postMessage({ value: captureComputations[operation](input) });
  } catch (error) {
    parentPort!.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
});
