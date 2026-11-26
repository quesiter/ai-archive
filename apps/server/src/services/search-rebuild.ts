import { sqlClient } from "../db.js";
import { getBackgroundTask } from "./background-tasks.js";
import { getBoss, queueNames } from "./queue.js";

export async function requestSearchRebuild() {
  const boss = await getBoss();
  const id = await sqlClient.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext('search-rebuild-request'))`;
    // A process can disappear on the last attempt without returning through the worker's catch block.
    await tx`update background_tasks task set status='failed',completed_at=now(),updated_at=now(),
      error='上次检索重建已停止，请重新提交'
      where task.kind='search_rebuild' and task.status in ('queued','running')
        and not exists (select 1 from pgboss.job job where job.name=${queueNames.searchRebuild}
          and job.id=task.id and job.state in ('created','retry','active'))`;
    const [active] =
      await tx`select id from background_tasks where kind = 'search_rebuild' and status in ('queued','running')`;
    if (active) return String(active.id);
    const [task] = await tx`insert into background_tasks(kind,status,message)
      values ('search_rebuild','queued','全文检索重建等待执行') returning id`;
    const taskId = String(task!.id);
    const jobId = await boss.send(
      queueNames.searchRebuild,
      { taskId },
      {
        id: taskId,
        expireInHours: 23,
        retryLimit: 2,
        retryDelay: 30,
        // pg-boss targets node-postgres, which encodes omitted options as NULL
        // and object payloads as JSON. Match those bindings inside this transaction.
        db: {
          executeSql: async (query, values = []) => ({
            rows: await tx.unsafe(
              query,
              values.map((value) =>
                value == null ? null : typeof value === "object" ? JSON.stringify(value) : value,
              ),
            ),
          }),
        },
      },
    );
    if (!jobId) throw new Error("Search rebuild was not enqueued");
    return taskId;
  });
  const task = await getBackgroundTask(id);
  if (!task) throw new Error("Search rebuild task is missing");
  return task;
}
