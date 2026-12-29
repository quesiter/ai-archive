import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { access, mkdir, link, unlink } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { config } from "../config.js";
import { createBackupArchiveStream } from "./backup.js";
import { getBooleanSetting, getNumberSetting } from "./settings.js";
import { writeOperationLog } from "./operation-log.js";

export async function backupSchedule() {
  const [enabled, hour] = await Promise.all([
    getBooleanSetting("backup.enabled", false),
    getNumberSetting("backup.hour", 2, { min: 0, max: 23 }),
  ]);
  return { enabled, hour };
}
export async function runScheduledBackup(now = new Date()) {
  const { enabled, hour } = await backupSchedule();
  if (!enabled) return;
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: config.TZ,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  if (Number(parts.hour) < hour) return;
  await mkdir(config.BACKUP_DIR, { recursive: true, mode: 0o700 });
  const filename = `chatarchive-${parts.year}-${parts.month}-${parts.day}.ndjson.gz`;
  const finalPath = join(config.BACKUP_DIR, filename);
  try {
    await access(finalPath);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const tmpPath = join(config.BACKUP_DIR, randomUUID() + ".part");
  const archive = await createBackupArchiveStream();
  try {
    await pipeline(archive.stream, createWriteStream(tmpPath, { flags: "wx", mode: 0o600 }));
    try {
      await link(tmpPath, finalPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
      throw error;
    }
    await writeOperationLog({
      scope: "system",
      message: "定时本地备份完成",
      status: "completed",
      entityType: "backup",
      entityId: filename,
    });
  } finally {
    await unlink(tmpPath).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}
