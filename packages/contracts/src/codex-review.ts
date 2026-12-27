import { z } from "zod";
import { codexFileName } from "./codex-files.js";

export const CODEX_REVIEW_LIMIT = 10 * 1024 * 1024;
export const CODEX_REVIEW_PATH = "/api/v1/devices/codex-file-review";
export const reviewSignatureInput = (body: string) => "zhiyan-archive/codex-file-review/v1\n" + body;
export const SignedReview = z.object({ body: z.string().max(CODEX_REVIEW_LIMIT), signature: z.string().length(88) }).strict();
export const ReviewPlan = z.object({
  deviceId: z.uuid(), expires: z.number().int().positive(),
  files: z.array(z.object({
    sessionId: z.guid(), conversationId: z.guid(), revisionId: z.guid(),
    source: z.object({ role: z.enum(["user", "assistant"]), createdAt: z.string().datetime({ offset: true }),
      fingerprint: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
    path: z.string().min(1).max(4096).refine(codexFileName),
  }).strict()).min(1).max(20000),
}).strict();
export const ReviewStats = z.object({
  processed: z.int().nonnegative(), total: z.int().nonnegative(),
  verified: z.int().nonnegative(), skipped: z.int().nonnegative(),
});
export type ReviewSummary = z.infer<typeof ReviewStats>;
