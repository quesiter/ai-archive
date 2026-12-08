import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdminUser } from "../http.js";
import {
  createUserAccount,
  deleteUserAccount,
  listUsers,
  resetUserCredentials,
  updateUserAccount,
} from "../services/auth.js";
import { writeOperationLog } from "../services/operation-log.js";

const CreateUserSchema = z.object({
  username: z.string().trim().min(3).max(64).regex(/^[A-Za-z0-9._-]+$/, "用户名只能包含字母、数字、点、下划线和连字符"),
  displayName: z.string().trim().max(64).optional(),
  password: z.string().min(11).max(256),
  role: z.enum(["admin", "member"]).default("member"),
});

const UpdateUserSchema = z.object({
  displayName: z.string().trim().min(1).max(64).optional(),
  role: z.enum(["admin", "member"]).optional(),
  disabled: z.boolean().optional(),
});

const ResetCredentialsSchema = z
  .object({
    password: z.string().min(11).max(256).optional(),
    resetTotp: z.boolean().optional(),
  })
  .refine((v) => Boolean(v.password || v.resetTotp), "请至少选择重置密码或重置 TOTP");

export async function userRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/v1/users", async (request, reply) => {
    const admin = await requireAdminUser(request, reply);
    if (!admin) return;
    return { items: await listUsers() };
  });

  app.post("/api/v1/users", async (request, reply) => {
    const admin = await requireAdminUser(request, reply);
    if (!admin) return;
    const input = CreateUserSchema.parse(request.body);
    try {
      const created = await createUserAccount(input);
      await writeOperationLog({
        scope: "system",
        message: `管理员 ${admin.username} 创建了账户：${created.user.username} (${created.user.role})`,
        status: "active",
        entityType: "user",
        entityId: created.user.id,
      });
      return reply.code(201).send(created);
    } catch (error) {
      const code = (error as { code?: string; cause?: { code?: string } }).code ??
        (error as { cause?: { code?: string } }).cause?.code;
      if (code === "23505") {
        return reply.code(409).send({ error: "用户名已存在" });
      }
      throw error;
    }
  });

  app.patch<{ Params: { id: string } }>("/api/v1/users/:id", async (request, reply) => {
    const admin = await requireAdminUser(request, reply);
    if (!admin) return;
    const { id } = z.object({ id: z.guid() }).parse(request.params);
    const patch = UpdateUserSchema.parse(request.body);
    const updated = await updateUserAccount(id, patch, admin.id);
    if (!updated) return reply.code(404).send({ error: "用户不存在" });
    await writeOperationLog({
      scope: "system",
      message: `管理员 ${admin.username} 更新了账户：${updated.username}`,
      status: updated.disabledAt ? "disabled" : "active",
      entityType: "user",
      entityId: updated.id,
    });
    return updated;
  });

  app.post<{ Params: { id: string } }>(
    "/api/v1/users/:id/reset-credentials",
    async (request, reply) => {
      const admin = await requireAdminUser(request, reply);
      if (!admin) return;
      const { id } = z.object({ id: z.guid() }).parse(request.params);
      const input = ResetCredentialsSchema.parse(request.body);
      const res = await resetUserCredentials(id, input);
      if (!res) return reply.code(404).send({ error: "用户不存在" });
      await writeOperationLog({
        scope: "system",
        message: `管理员 ${admin.username} 重置了用户凭据`,
        status: "ok",
        entityType: "user",
        entityId: id,
      });
      return res;
    },
  );

  app.delete<{ Params: { id: string } }>("/api/v1/users/:id", async (request, reply) => {
    const admin = await requireAdminUser(request, reply);
    if (!admin) return;
    const { id } = z.object({ id: z.guid() }).parse(request.params);
    const deleted = await deleteUserAccount(id, admin.id);
    if (!deleted) return reply.code(404).send({ error: "用户不存在" });
    await writeOperationLog({
      scope: "system",
      message: `管理员 ${admin.username} 删除了用户`,
      status: "deleted",
      entityType: "user",
      entityId: id,
    });
    return reply.code(204).send();
  });
}
