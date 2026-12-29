import { and, desc, eq } from "drizzle-orm";
import { createReadStream } from "node:fs";
import type { FastifyInstance } from "fastify";
import {
  AdapterHeartbeatSchema,
  CODEX_REVIEW_PATH, ReviewStats,
  DeviceKindSchema,
  PairingClaimSchema,
  WINDOWS_SYNC_UPDATE_PATH,
  WindowsSyncVersion,
} from "@chatarchive/contracts";
import { z } from "zod";
import { db } from "../db.js";
import { errorMessage, requireDevice, requireWebUser } from "../http.js";
import { devices } from "../schema.js";
import {
  claimPairingCode,
  createPairingCode,
} from "../services/auth.js";
import { writeOperationLog } from "../services/operation-log.js";
import { readCodexReview, readWindowsSyncUpdate } from "../services/windows-sync-update.js";
import {
  discoverDeviceComponents,
  openDesktopInstaller,
  publicDeviceComponent,
  resolveDeviceComponent,
} from "../services/device-components.js";

const CreateCodeSchema = z.object({
  name: z.string().min(1).max(128),
  kind: DeviceKindSchema,
});

export async function deviceRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/v1/devices/claim", {
    config: { rateLimit: { max: 10, timeWindow: "10 minutes" } },
  }, async (request, reply) => {
    try {
      const input = PairingClaimSchema.parse(request.body);
      const claimed = await claimPairingCode(input);
      await writeOperationLog({
        scope: "device",
        message: `设备已配对：${claimed.name}`,
        status: "active",
        entityType: "device",
        entityId: claimed.deviceId,
        metadata: { kind: input.kind, name: claimed.name },
      });
      return claimed;
    } catch (error) {
      await writeOperationLog({
        scope: "device",
        level: "warning",
        message: "设备配对失败",
        status: "failed",
        metadata: { error: errorMessage(error) },
      });
      return reply.code(400).send({ error: errorMessage(error) });
    }
  });

  app.get("/api/v1/devices", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    return db
      .select({
        id: devices.id,
        name: devices.name,
        kind: devices.kind,
        createdAt: devices.createdAt,
        lastSeenAt: devices.lastSeenAt,
        clientVersion: devices.clientVersion,
        os: devices.os,
        lastScanAt: devices.lastScanAt,
        lastSuccessfulSyncAt: devices.lastSuccessfulSyncAt,
        lastErrorAt: devices.lastErrorAt,
        lastErrorCode: devices.lastErrorCode,
        trackedFiles: devices.trackedFiles,
        outboxCount: devices.outboxCount,
        adapterHealth: devices.adapterHealth,
        skippedFiles: devices.skippedFiles,
        revokedAt: devices.revokedAt,
      })
      .from(devices)
      .where(eq(devices.userId, user.id))
      .orderBy(desc(devices.createdAt));
  });

  app.post("/api/v1/devices/heartbeat", async (request, reply) => {
    const device = await requireDevice(request, reply, { updateLastSeen: false });
    if (!device) return;
    const input = z.object({
      clientVersion: z.string().min(1).max(64),
      os: z.string().min(1).max(120),
      lastScanAt: z.string().datetime({ offset: true }).optional(),
      lastSuccessfulSyncAt: z.string().datetime({ offset: true }).optional(),
      lastErrorAt: z.string().datetime({ offset: true }).nullable().optional(),
      lastErrorCode: z.string().max(120).nullable().optional(),
      adapters: z.array(AdapterHeartbeatSchema).max(32).optional(),
      outboxCount: z.number().int().nonnegative().max(10_000_000).optional(),
      trackedFiles: z.number().int().min(0).max(10_000_000),
      skippedFiles: z.number().int().min(0).max(10_000_000),
      codexReview: ReviewStats.optional(),
      codexFiles: z.object({
        checked: z.int().nonnegative(), verified: z.int().nonnegative(),
        skipped: z.int().nonnegative(), pending: z.int().nonnegative(),
      }).optional(),
    }).parse(request.body);
    await db.update(devices).set({
      adapterHealth: device.kind === "chrome_extension" ? input.adapters : undefined,
      outboxCount: device.kind === "chrome_extension" ? input.outboxCount : undefined,
      clientVersion: input.clientVersion,
      os: input.os,
      lastScanAt: input.lastScanAt ? new Date(input.lastScanAt) : new Date(),
      lastSuccessfulSyncAt: input.lastSuccessfulSyncAt
        ? new Date(input.lastSuccessfulSyncAt)
        : undefined,
      lastErrorAt: input.lastErrorAt === undefined
        ? undefined
        : input.lastErrorAt === null
          ? null
          : new Date(input.lastErrorAt),
      lastErrorCode: input.lastErrorCode,
      trackedFiles: input.trackedFiles,
      skippedFiles: input.skippedFiles,
      lastSeenAt: new Date(),
    }).where(eq(devices.id, device.id));
    if (device.kind === "local_sync" && input.codexReview) {
      const { processed, total, verified, skipped } = input.codexReview;
      await writeOperationLog({
        scope: "capture", entityType: "device", entityId: device.id, status: processed < total ? "partial" : "complete",
        message: `Codex 历史路径：已检查 ${processed}/${total}，核验 ${verified} 件，跳过 ${skipped} 项`,
        metadata: input.codexReview,
      });
    }
    if (device.kind === "local_sync" && input.codexFiles) {
      const { checked, verified, skipped, pending } = input.codexFiles;
      if (verified || skipped || pending || checked > 1) await writeOperationLog({
        scope: "capture", entityType: "device", entityId: device.id, status: pending ? "partial" : "complete",
        message: `Codex 附件：检查 ${checked} 份记录，核验 ${verified} 件，跳过 ${skipped} 项，待重试 ${pending} 件`,
        metadata: input.codexFiles,
      });
    }
    return { ok: true };
  });

  app.get(CODEX_REVIEW_PATH, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const device = await requireDevice(request, reply);
    if (!device) return;
    if (device.kind !== "local_sync" || !device.userId) return reply.code(403).send();
    const review = await readCodexReview(device.id);
    if (!review) return reply.code(204).send();
    return reply.type("application/json").send(review);
  });

  app.get(WINDOWS_SYNC_UPDATE_PATH, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const device = await requireDevice(request, reply);
    if (!device) return;
    if (device.kind !== "local_sync") return reply.code(403).send({ error: "Local sync device required" });
    const query = z.object({ current: WindowsSyncVersion }).safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: "Invalid sync version" });
    const update = await readWindowsSyncUpdate(query.data.current);
    if (!update) return reply.code(204).send();
    return reply.type("application/json").send(update);
  });

  app.get("/api/v1/device-components", async (request, reply) => {
    if (!(await requireWebUser(request, reply))) return;
    const components = await discoverDeviceComponents();
    return components.map(publicDeviceComponent);
  });

  app.get<{ Params: { componentId: string } }>(
    "/api/v1/device-components/:componentId/download",
    async (request, reply) => {
      const user = await requireWebUser(request, reply);
      if (!user) return;
      const { componentId } = z
        .object({ componentId: z.enum(["desktop", "chrome", "windows", "macos"]) })
        .parse(request.params);
      const component = await resolveDeviceComponent(componentId);
      if (!component?.absolutePath || !component.filename) {
        return reply.code(404).send({ error: "Device component is not available" });
      }
      const installer = component.sha256
        ? await openDesktopInstaller(component.absolutePath, component.sha256).catch(() => null)
        : null;
      if (component.id === "desktop" && !installer) {
        return reply.code(404).send({ error: "Device component is not available" });
      }
      await writeOperationLog({
        scope: "device",
        message: `设备组件下载已开始：${component.name}`,
        status: "completed",
        entityType: "device_component",
        entityId: component.id,
        metadata: {
          filename: component.filename,
          version: component.version,
          sizeBytes: component.sizeBytes,
          ...(component.sha256 ? { sha256: component.sha256 } : {}),
          userId: user.id,
        },
      }).catch((error) => {
        installer?.destroy();
        throw error;
      });
      reply
        .header("Content-Type", {
          exe: "application/octet-stream",
          zip: "application/zip",
          "tar.gz": "application/gzip",
        }[component.archiveType])
        .header("X-Content-Type-Options", "nosniff")
        .header(
          "Content-Disposition",
          `attachment; filename*=UTF-8''${encodeURIComponent(component.filename)}`,
        )
        .header("Content-Length", String(component.sizeBytes ?? 0))
        .header("Cache-Control", "private, no-store");
      return reply.send(installer ?? createReadStream(component.absolutePath));
    },
  );

  app.post("/api/v1/pairing-codes", async (request, reply) => {
    const user = await requireWebUser(request, reply);
    if (!user) return;
    try {
      const input = CreateCodeSchema.parse(request.body);
      const code = await createPairingCode({ ...input, userId: user.id });
      await writeOperationLog({
        scope: "device",
        message: `配对码已生成：${input.name}`,
        status: "queued",
        entityType: "pairing_code",
        metadata: { kind: input.kind, name: input.name, expiresAt: code.expiresAt },
      });
      return reply.code(201).send(code);
    } catch (error) {
      return reply.code(400).send({ error: errorMessage(error) });
    }
  });

  app.patch<{ Params: { id: string } }>(
    "/api/v1/devices/:id",
    async (request, reply) => {
      const user = await requireWebUser(request, reply);
      if (!user) return;
      const { id } = z.object({ id: z.guid() }).parse(request.params);
      const input = z.object({ name: z.string().min(1).max(128) }).parse(request.body);
      const [device] = await db
        .update(devices)
        .set({ name: input.name })
        .where(and(eq(devices.id, id), eq(devices.userId, user.id)))
        .returning({
          id: devices.id,
          name: devices.name,
          kind: devices.kind,
          createdAt: devices.createdAt,
          lastSeenAt: devices.lastSeenAt,
          revokedAt: devices.revokedAt,
        });
      if (!device) return reply.code(404).send({ error: "Device not found" });
      await writeOperationLog({
        scope: "device",
        message: `设备已重命名：${device.name}`,
        status: device.revokedAt ? "revoked" : "active",
        entityType: "device",
        entityId: device.id,
        metadata: { kind: device.kind, name: device.name },
      });
      return device;
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/api/v1/devices/:id",
    async (request, reply) => {
      const user = await requireWebUser(request, reply);
      if (!user) return;
      const { id } = z.object({ id: z.guid() }).parse(request.params);
      const [existing] = await db
        .select({ id: devices.id, revokedAt: devices.revokedAt })
        .from(devices)
        .where(and(eq(devices.id, id), eq(devices.userId, user.id)))
        .limit(1);
      if (!existing) return reply.code(404).send({ error: "Device not found" });
      // Revocation is idempotent; retain this row for historical source attribution.
      if (!existing.revokedAt) {
        await db
          .update(devices)
          .set({ revokedAt: new Date() })
          .where(and(eq(devices.id, id), eq(devices.userId, user.id)));
        await writeOperationLog({
          scope: "device",
          message: "设备已解除配对，历史来源记录保留",
          status: "revoked",
          entityType: "device",
          entityId: existing.id,
        });
      }
      return reply.code(204).send();
    },
  );
}
