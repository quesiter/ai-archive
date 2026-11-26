import type { FastifyInstance } from "fastify";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db.js";
import { requireWebUser } from "../http.js";
import { archiveAccessTokens as tokens } from "../schema.js";
import { randomToken, sha256 } from "../services/crypto.js";
import { maintenanceRestoreJob } from "../services/restore.js";
import { backupSchedule } from "../services/scheduled-backup.js";
import { setSettings } from "../services/settings.js";

export async function maintenanceRoutes(app: FastifyInstance) {
  app.get("/api/v1/tasks", async (request, reply) => {
    if (!(await requireWebUser(request, reply))) return;
    const restore = await maintenanceRestoreJob();
    if (restore) {
      const items =
        await db.execute(sql`select id,'restore' as kind,status,coalesce(error,phase_message) as message,
        progress as "processedCount",100 as "totalCount",created_at as "createdAt",updated_at as "updatedAt"
        from restore_jobs where id=${restore.id}`);
      return { items };
    }
    const items = await db.execute(sql`with work as (
      select id,kind,status,coalesce(error,message) message,processed_count,total_count,created_at,updated_at from background_tasks
      union all select id,'recapture',status,message,0,0,created_at,updated_at from recapture_jobs
      union all select id,'restore',status,coalesce(error,phase_message),progress,100,created_at,updated_at from restore_jobs
      union all select id,'import',status,coalesce(error,filename),case when completed_at is null then 0 else 1 end,1,created_at,updated_at from import_jobs
    ), recent as materialized (
      select *,status in ('running','queued','processing','paused','restoring','validating','rebuilding_search','verifying','recovery_required') as active
      from work order by active desc,updated_at desc,id desc limit 50
    )
    select r.id,r.kind,r.status,r.message,coalesce(items.done,r.processed_count) as "processedCount",
      coalesce(items.total,r.total_count) as "totalCount",r.created_at as "createdAt",r.updated_at as "updatedAt"
    from recent r left join lateral (
      select count(*) filter(where i.status not in ('running','pending'))::int as done,count(*)::int as total
      from recapture_items i where i.job_id=r.id and r.kind='recapture'
    ) items on r.kind='recapture'
    order by r.active desc,r.updated_at desc,r.id desc`);
    return { items };
  });
  app.get("/api/v1/backups/schedule", async (request, reply) => {
    if (!(await requireWebUser(request, reply))) return;
    return backupSchedule();
  });
  app.put("/api/v1/backups/schedule", async (request, reply) => {
    if (!(await requireWebUser(request, reply))) return;
    const schedule = z
      .object({ enabled: z.boolean(), hour: z.number().int().min(0).max(23) })
      .parse(request.body);
    await setSettings([
      ["backup.enabled", String(schedule.enabled)],
      ["backup.hour", String(schedule.hour)],
    ]);
    return schedule;
  });
  app.get("/api/v1/access-tokens", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    return {
      items: await db
        .select({ id: tokens.id, name: tokens.name, createdAt: tokens.createdAt })
        .from(tokens)
        .where(eq(tokens.userId, user.id))
        .orderBy(desc(tokens.createdAt)),
    };
  });
  app.post("/api/v1/access-tokens", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    const { name } = z.object({ name: z.string().trim().min(1).max(100) }).parse(request.body);
    const token = "archive_ro_" + randomToken();
    const [row] = await db
      .insert(tokens)
      .values({ userId: user.id, name, tokenHash: sha256(token) })
      .returning({ id: tokens.id });
    return reply.header("Cache-Control", "no-store").code(201).send({ id: row!.id, token });
  });
  app.delete("/api/v1/access-tokens/:id", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    const { id } = z.object({ id: z.guid() }).parse(request.params);
    await db.delete(tokens).where(and(eq(tokens.id, id), eq(tokens.userId, user.id)));
    return reply.code(204).send();
  });
}
