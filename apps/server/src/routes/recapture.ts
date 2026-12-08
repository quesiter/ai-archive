import { sql } from "drizzle-orm";
import { db } from "../db.js";
import { checkedSelection, FilterSchema } from "../services/conversation-selection.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireDevice, requireWebUser, userIdOf } from "../http.js";
import { changeRecaptureJob, createRecaptureJob, listRecaptureJobs, nextRecaptureTask, reportRecaptureTask } from "../services/recapture.js";

const CreateSchema = z.object({ deviceId: z.guid(), conversationIds: z.array(z.guid()).min(1).max(500).optional(), filter: FilterSchema.strict().optional(),expectedCount:z.number().int().nonnegative().optional(),allIncomplete: z.literal(true).optional() })
  .refine(value => [value.conversationIds,value.filter,value.allIncomplete].filter(Boolean).length === 1, "Specify selected conversations or all incomplete");
const ReportSchema = z.object({ jobId: z.guid(), itemId: z.guid(), leaseToken: z.guid(),
  captureId: z.string().min(1).max(200).optional(), outcome: z.enum(["failed", "attention", "skipped"]).optional(), message: z.string().max(500).optional() })
  .refine(value => Boolean(value.captureId) !== Boolean(value.outcome), "Specify a capture receipt or failure");

export async function recaptureRoutes(app: FastifyInstance) {
  app.get("/api/v1/recapture/jobs", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    return listRecaptureJobs(userIdOf(user));
  });
  app.post("/api/v1/recapture/jobs", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    const userId = userIdOf(user);
    const body = CreateSchema.parse(request.body);
    if (body.filter) {
      const ids = await db.transaction(async tx => {
        const target = await checkedSelection(tx, body, userId);
        const rows = await tx.execute<{id:string}>(sql`select c.id from (${target.ids}) selected join conversations c on c.id=selected.id
          join conversation_summaries s on s.conversation_id=c.id join conversation_revisions r on r.id=s.revision_id
          where c.provider='chatgpt' and r.completeness='partial' and c.external_session_id ~ '^[a-zA-Z0-9_-]{8,128}$' limit 501`);
        return rows.map(r=>r.id);
      }, {accessMode:"read only",isolationLevel:"repeatable read"});
      if (!ids.length || ids.length>500) return reply.code(400).send({error:ids.length?"一次最多补采 500 条":"没有可补采的会话"});
      const job = await createRecaptureJob(body.deviceId, ids, userId);
      return {...job,excluded:body.expectedCount!-job.count};
    }
    return createRecaptureJob(body.deviceId, body.conversationIds ? [...new Set(body.conversationIds)] : undefined, userId);
  });
  app.post("/api/v1/recapture/jobs/:id", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    const { id } = z.object({ id: z.guid() }).parse(request.params);
    const { action } = z.object({ action: z.enum(["pause", "resume", "cancel", "retry_failed", "retry_partial", "retry_skipped", "skip_current"]) }).parse(request.body);
    return changeRecaptureJob(id, action, userIdOf(user));
  });
  app.post("/api/v1/recapture/next", async (request, reply) => {
    const device = await requireDevice(request, reply);
    if (!device) return;
    if (device.kind !== "chrome_extension") return reply.code(403).send({ error: "Chrome extension required" });
    const { leaseToken } = z.object({ leaseToken: z.guid().optional() }).parse(request.body ?? {});
    return nextRecaptureTask(device.id, leaseToken);
  });
  app.post("/api/v1/recapture/report", async (request, reply) => {
    const device = await requireDevice(request, reply);
    if (!device) return;
    if (device.kind !== "chrome_extension") return reply.code(403).send({ error: "Chrome extension required" });
    return reportRecaptureTask(device.id, ReportSchema.parse(request.body));
  });
}
