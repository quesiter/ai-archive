import { hash, verify } from "@node-rs/argon2";
import { and, eq, gt, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm";
import * as OTPAuth from "otpauth";
import { DeviceKindSchema, type DeviceKind, type PairingClaim } from "@chatarchive/contracts";
import { db } from "../db.js";
import {
  archiveAccessTokens,
  conversations,
  devices,
  pairingCodes,
  users,
  webSessions,
  type UserRole,
} from "../schema.js";
import { mainConversationFilter } from "./conversation-lineage.js";
import {
  decryptSecret,
  encryptSecret,
  randomPairingCode,
  randomToken,
  sha256,
} from "./crypto.js";

export const WEB_SESSION_MAX_AGE = 90 * 86_400;
const WEB_SESSION_RENEW_WINDOW_MS = 89 * 86_400_000;
const PENDING_TOTP_MINUTES = 10;
const DUMMY_PASSWORD_HASH =
  "$argon2id$v=19$m=19456,t=2,p=1$hw8wQUjy5Rh5SOo41guauQ$3oNTAJQ5Fv5YWslDsTK7i9Uketwtv2ylpdR8F8vV/lc";

export async function isInitialized(): Promise<boolean> {
  const [user] = await db.select({ id: users.id }).from(users).limit(1);
  return Boolean(user);
}

export async function bootstrapAdmin(input: {
  username: string;
  password: string;
}): Promise<{ secret: string; otpauthUrl: string }> {
  const totp = new OTPAuth.TOTP({
    issuer: "知言归藏",
    label: input.username,
    algorithm: "SHA1",
    digits: 6,
    period: 30,
    secret: new OTPAuth.Secret({ size: 20 }),
  });
  const secret = totp.secret.base32;
  const passwordHash = await hash(input.password, {
      memoryCost: 19_456,
      timeCost: 2,
      outputLen: 32,
      parallelism: 1,
  });
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(742938515)`);
    const [existing] = await tx.select({ id: users.id }).from(users).limit(1);
    if (existing) throw new Error("Administrator already initialized");
    await tx.insert(users).values({
      singletonKey: 1,
      username: input.username,
      displayName: input.username,
      role: "admin",
      passwordHash,
      totpSecretEncrypted: encryptSecret(secret),
    });
  });
  return { secret, otpauthUrl: totp.toString() };
}

export async function login(input: {
  username: string;
  password: string;
  totpCode: string;
}): Promise<{
  token: string;
  expiresAt: Date;
  user: { id: string; username: string; displayName: string | null; role: UserRole };
}> {
  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.username, input.username))
    .limit(1);
  const passwordValid = await verify(user?.passwordHash ?? DUMMY_PASSWORD_HASH, input.password);
  if (!user || user.disabledAt || !passwordValid) {
    throw new Error("Invalid username, password, or TOTP code");
  }
  const totp = new OTPAuth.TOTP({
    issuer: "知言归藏",
    label: user.username,
    algorithm: "SHA1",
    digits: 6,
    period: 30,
    secret: OTPAuth.Secret.fromBase32(decryptSecret(user.totpSecretEncrypted)),
  });
  const delta = totp.validate({ token: input.totpCode, window: 1 });
  if (delta === null) {
    throw new Error("Invalid username, password, or TOTP code");
  }
  const token = randomToken();
  const expiresAt = new Date(Date.now() + WEB_SESSION_MAX_AGE * 1_000);
  await db.insert(webSessions).values({
    tokenHash: sha256(token),
    userId: user.id,
    expiresAt,
  });
  return {
    token,
    expiresAt,
    user: {
      id: user.id,
      username: user.username,
      displayName: user.displayName ?? user.username,
      role: user.role ?? "member",
    },
  };
}

export async function authenticateWebSession(
  token: string | undefined,
  onRenew?: (expiresAt: Date) => void,
): Promise<{ id: string; username: string; displayName: string | null; role: UserRole } | null> {
  if (!token) return null;
  const [result] = await db
    .select({
      id: users.id,
      username: users.username,
      displayName: users.displayName,
      role: users.role,
      expiresAt: webSessions.expiresAt,
      sessionId: webSessions.id,
    })
    .from(webSessions)
    .innerJoin(users, eq(users.id, webSessions.userId))
    .where(
      and(
        eq(webSessions.tokenHash, sha256(token)),
        gt(webSessions.expiresAt, new Date()),
        isNull(users.disabledAt),
      ),
    )
    .limit(1);
  if (!result) return null;
  if (onRenew && result.expiresAt.getTime() - Date.now() < WEB_SESSION_RENEW_WINDOW_MS) {
    const expiresAt = new Date(Date.now() + WEB_SESSION_MAX_AGE * 1_000);
    const renewed = await db.update(webSessions).set({ expiresAt })
      .where(and(eq(webSessions.id, result.sessionId), gt(webSessions.expiresAt, new Date())))
      .returning({ id: webSessions.id });
    if (!renewed.length) return null;
    onRenew(expiresAt);
  }
  return {
    id: result.id,
    username: result.username,
    displayName: result.displayName ?? null,
    role: result.role ?? "admin",
  };
}

export async function logout(token: string | undefined): Promise<void> {
  if (!token) return;
  await db.delete(webSessions).where(eq(webSessions.tokenHash, sha256(token)));
}

export async function cleanupExpiredAuthState(): Promise<void> {
  await db.delete(webSessions).where(lt(webSessions.expiresAt, new Date()));
  await db
    .delete(pairingCodes)
    .where(
      or(lt(pairingCodes.expiresAt, new Date()), isNotNull(pairingCodes.claimedAt)),
    );
  await db
    .update(users)
    .set({ pendingTotpSecretEncrypted: null, pendingTotpExpiresAt: null })
    .where(lt(users.pendingTotpExpiresAt, new Date()));
}

async function verifyAdminCredentials(input: {
  userId: string;
  currentPassword: string;
  totpCode: string;
}) {
  const [user] = await db.select().from(users).where(eq(users.id, input.userId)).limit(1);
  if (!user || !(await verify(user.passwordHash, input.currentPassword))) {
    throw Object.assign(new Error("Current password or TOTP code is invalid"), { statusCode: 401 });
  }
  const totp = new OTPAuth.TOTP({
    issuer: "知言归藏",
    label: user.username,
    algorithm: "SHA1",
    digits: 6,
    period: 30,
    secret: OTPAuth.Secret.fromBase32(decryptSecret(user.totpSecretEncrypted)),
  });
  if (totp.validate({ token: input.totpCode, window: 1 }) === null) {
    throw Object.assign(new Error("Current password or TOTP code is invalid"), { statusCode: 401 });
  }
  return user;
}

export async function changeAdminPassword(input: {
  userId: string;
  currentPassword: string;
  totpCode: string;
  newPassword: string;
}): Promise<void> {
  await verifyAdminCredentials(input);
  const passwordHash = await hash(input.newPassword, {
    memoryCost: 19_456,
    timeCost: 2,
    outputLen: 32,
    parallelism: 1,
  });
  await db.update(users).set({ passwordHash }).where(eq(users.id, input.userId));
}

function createAdminTotp(username: string) {
  return new OTPAuth.TOTP({
    issuer: "知言归藏",
    label: username,
    algorithm: "SHA1",
    digits: 6,
    period: 30,
    secret: new OTPAuth.Secret({ size: 20 }),
  });
}

export async function startAdminTotpReset(input: {
  userId: string;
  currentPassword: string;
  totpCode: string;
}): Promise<{ secret: string; otpauthUrl: string; expiresAt: Date }> {
  const user = await verifyAdminCredentials(input);
  const totp = createAdminTotp(user.username);
  const secret = totp.secret.base32;
  const expiresAt = new Date(Date.now() + PENDING_TOTP_MINUTES * 60_000);
  await db.update(users).set({
    pendingTotpSecretEncrypted: encryptSecret(secret),
    pendingTotpExpiresAt: expiresAt,
  }).where(eq(users.id, user.id));
  return { secret, otpauthUrl: totp.toString(), expiresAt };
}

export async function confirmAdminTotpReset(input: {
  userId: string;
  totpCode: string;
}): Promise<void> {
  const result = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(742938516)`);
    const [user] = await tx.select().from(users).where(eq(users.id, input.userId)).limit(1);
    if (!user?.pendingTotpSecretEncrypted || !user.pendingTotpExpiresAt) {
      throw Object.assign(new Error("No pending TOTP reset"), { statusCode: 409 });
    }
    if (user.pendingTotpExpiresAt <= new Date()) {
      await tx.update(users).set({
        pendingTotpSecretEncrypted: null,
        pendingTotpExpiresAt: null,
      }).where(eq(users.id, user.id));
      return "expired" as const;
    }
    const secret = decryptSecret(user.pendingTotpSecretEncrypted);
    const totp = new OTPAuth.TOTP({
      issuer: "知言归藏",
      label: user.username,
      algorithm: "SHA1",
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(secret),
    });
    if (totp.validate({ token: input.totpCode, window: 1 }) === null) {
      throw Object.assign(new Error("New TOTP code is invalid"), { statusCode: 401 });
    }
    await tx.update(users).set({
      totpSecretEncrypted: user.pendingTotpSecretEncrypted,
      pendingTotpSecretEncrypted: null,
      pendingTotpExpiresAt: null,
    }).where(eq(users.id, user.id));
    return "activated" as const;
  });
  if (result === "expired") {
    throw Object.assign(new Error("Pending TOTP reset has expired"), { statusCode: 409 });
  }
}

export async function cancelAdminTotpReset(userId: string): Promise<void> {
  await db.update(users).set({
    pendingTotpSecretEncrypted: null,
    pendingTotpExpiresAt: null,
  }).where(eq(users.id, userId));
}

export async function recoverAdminPassword(newPassword: string): Promise<string> {
  const [user] = await db.select().from(users).limit(1);
  if (!user) throw new Error("Administrator is not initialized");
  const passwordHash = await hash(newPassword, {
    memoryCost: 19_456,
    timeCost: 2,
    outputLen: 32,
    parallelism: 1,
  });
  await db.transaction(async (tx) => {
    await tx.update(users).set({ passwordHash }).where(eq(users.id, user.id));
    await tx.delete(webSessions).where(eq(webSessions.userId, user.id));
  });
  return user.username;
}

export async function recoverAdminTotp(): Promise<{ username: string; secret: string; otpauthUrl: string }> {
  const [user] = await db.select().from(users).limit(1);
  if (!user) throw new Error("Administrator is not initialized");
  const totp = createAdminTotp(user.username);
  const secret = totp.secret.base32;
  await db.transaction(async (tx) => {
    await tx.update(users).set({
      totpSecretEncrypted: encryptSecret(secret),
      pendingTotpSecretEncrypted: null,
      pendingTotpExpiresAt: null,
    }).where(eq(users.id, user.id));
    await tx.delete(webSessions).where(eq(webSessions.userId, user.id));
  });
  return { username: user.username, secret, otpauthUrl: totp.toString() };
}

export async function revokeAllWebSessions(): Promise<number> {
  const rows = await db.delete(webSessions).returning({ id: webSessions.id });
  return rows.length;
}

export async function listWebSessions(userId: string, currentToken?: string) {
  const currentHash = currentToken ? sha256(currentToken) : null;
  const rows = await db
    .select({
      id: webSessions.id,
      tokenHash: webSessions.tokenHash,
      createdAt: webSessions.createdAt,
      expiresAt: webSessions.expiresAt,
    })
    .from(webSessions)
    .where(and(eq(webSessions.userId, userId), gt(webSessions.expiresAt, new Date())));
  return rows.map(({ tokenHash, ...session }) => ({
    ...session,
    current: tokenHash === currentHash,
  }));
}

export async function revokeWebSession(userId: string, sessionId: string): Promise<boolean> {
  const rows = await db
    .delete(webSessions)
    .where(and(eq(webSessions.id, sessionId), eq(webSessions.userId, userId)))
    .returning({ id: webSessions.id });
  return rows.length > 0;
}

export async function revokeOtherWebSessions(userId: string, currentToken?: string): Promise<number> {
  const currentHash = currentToken ? sha256(currentToken) : "";
  const rows = await db
    .delete(webSessions)
    .where(and(eq(webSessions.userId, userId), ne(webSessions.tokenHash, currentHash)))
    .returning({ id: webSessions.id });
  return rows.length;
}

export async function createPairingCode(input: {
  name: string;
  kind: DeviceKind;
  userId?: string | undefined;
}): Promise<{ code: string; expiresAt: Date }> {
  const code = randomPairingCode();
  const expiresAt = new Date(Date.now() + 10 * 60_000);
  await db.insert(pairingCodes).values({
    userId: input.userId ?? null,
    codeHash: sha256(code),
    requestedName: input.name,
    requestedKind: input.kind,
    expiresAt,
  });
  return { code, expiresAt };
}

export async function claimPairingCode(
  input: PairingClaim,
): Promise<{ deviceId: string; token: string; name: string }> {
  return db.transaction(async (tx) => {
    const [pairing] = await tx
      .update(pairingCodes)
      .set({ claimedAt: new Date() })
      .where(
        and(
          eq(pairingCodes.codeHash, sha256(input.code.toUpperCase())),
          eq(pairingCodes.requestedKind, input.kind),
          gt(pairingCodes.expiresAt, new Date()),
          isNull(pairingCodes.claimedAt),
        ),
      )
      .returning();
    if (!pairing) {
      throw new Error("Pairing code is invalid, expired, or for another device type");
    }
    const token = randomToken();
    const name = pairing.requestedName;
    const [device] = await tx
      .insert(devices)
      .values({
        userId: pairing.userId ?? null,
        name,
        kind: input.kind,
        tokenHash: sha256(token),
      })
      .returning({ id: devices.id });
    if (!device) throw new Error("Failed to create device");
    return { deviceId: device.id, token, name };
  });
}

const DEVICE_SEEN_INTERVAL_MS = 60_000;

export async function authenticateDevice(
  token: string | undefined,
  { updateLastSeen = true }: { updateLastSeen?: boolean } = {},
): Promise<{ id: string; name: string; kind: DeviceKind; userId: string | null } | null> {
  if (!token) return null;
  const [device] = await db
    .select({
      id: devices.id,
      name: devices.name,
      kind: devices.kind,
      userId: devices.userId,
      lastSeenAt: devices.lastSeenAt,
      userDisabledAt: users.disabledAt,
    })
    .from(devices)
    .leftJoin(users, eq(users.id, devices.userId))
    .where(and(eq(devices.tokenHash, sha256(token)), isNull(devices.revokedAt)))
    .limit(1);
  if (!device || device.userDisabledAt || !DeviceKindSchema.safeParse(device.kind).success) return null;
  // Recheck credentials every time, but coalesce writes from a burst of uploads.
  const now = new Date();
  const cutoff = new Date(now.getTime() - DEVICE_SEEN_INTERVAL_MS);
  if (updateLastSeen && (!device.lastSeenAt || device.lastSeenAt < cutoff)) {
    await db.update(devices).set({ lastSeenAt: now }).where(and(
      eq(devices.id, device.id),
      isNull(devices.revokedAt),
      or(isNull(devices.lastSeenAt), lt(devices.lastSeenAt, cutoff)),
    ));
  }
  return {
    id: device.id,
    name: device.name,
    kind: device.kind,
    userId: device.userId ?? null,
  };
}

export async function listUsers() {
  // Drizzle removes Column qualifiers from single-table projections.
  const accountId = sql`${sql.identifier("users")}.${sql.identifier(users.id.name)}`;
  const rows = await db
    .select({
      id: users.id,
      username: users.username,
      displayName: users.displayName,
      role: users.role,
      disabledAt: users.disabledAt,
      createdAt: users.createdAt,
      deviceCount: sql<number>`(
        select count(*)::int from ${devices}
        where ${devices.userId} = ${accountId} and ${isNull(devices.revokedAt)}
      )`,
      conversationCount: sql<number>`(
        select count(*)::int from ${conversations}
        where ${conversations.userId} = ${accountId}
          and ${isNull(conversations.deletedAt)} and ${mainConversationFilter()}
      )`,
    })
    .from(users)
    .orderBy(users.createdAt);
  return rows;
}

export async function createUserAccount(input: {
  username: string;
  displayName?: string | undefined;
  password: string;
  role: UserRole;
}) {
  const totp = createAdminTotp(input.username);
  const secret = totp.secret.base32;
  const passwordHash = await hash(input.password, {
    memoryCost: 19_456,
    timeCost: 2,
    outputLen: 32,
    parallelism: 1,
  });
  const [created] = await db
    .insert(users)
    .values({
      username: input.username.trim(),
      displayName: input.displayName?.trim() || input.username.trim(),
      role: input.role,
      passwordHash,
      totpSecretEncrypted: encryptSecret(secret),
    })
    .returning({
      id: users.id,
      username: users.username,
      displayName: users.displayName,
      role: users.role,
      disabledAt: users.disabledAt,
      createdAt: users.createdAt,
    });
  if (!created) throw new Error("Failed to create user");
  return { user: created, secret, otpauthUrl: totp.toString() };
}

async function activeAdminCount(excludeUserId?: string): Promise<number> {
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        eq(users.role, "admin"),
        isNull(users.disabledAt),
        excludeUserId ? ne(users.id, excludeUserId) : undefined,
      ),
    );
  return rows.length;
}

export async function updateUserAccount(
  id: string,
  patch: {
    displayName?: string | undefined;
    role?: UserRole | undefined;
    disabled?: boolean | undefined;
  },
  actorId: string,
) {
  const [target] = await db.select().from(users).where(eq(users.id, id)).limit(1);
  if (!target) return null;

  const nextRole = patch.role ?? target.role;
  const nextDisabledAt =
    patch.disabled === undefined ? target.disabledAt : patch.disabled ? new Date() : null;

  if (target.role === "admin" && (nextRole !== "admin" || nextDisabledAt !== null)) {
    if (id === actorId && nextDisabledAt !== null) {
      throw Object.assign(new Error("不能停用当前正在使用的管理员账号"), { statusCode: 400 });
    }
    if ((await activeAdminCount(id)) === 0) {
      throw Object.assign(new Error("系统必须至少保留一位有效管理员"), { statusCode: 400 });
    }
  }

  const [updated] = await db
    .update(users)
    .set({
      displayName: patch.displayName !== undefined ? patch.displayName.trim() : target.displayName,
      role: nextRole,
      disabledAt: nextDisabledAt,
    })
    .where(eq(users.id, id))
    .returning({
      id: users.id,
      username: users.username,
      displayName: users.displayName,
      role: users.role,
      disabledAt: users.disabledAt,
      createdAt: users.createdAt,
    });

  if (nextDisabledAt !== null) {
    await db.delete(webSessions).where(eq(webSessions.userId, id));
    await db.update(devices).set({ revokedAt: nextDisabledAt }).where(and(eq(devices.userId, id), isNull(devices.revokedAt)));
    await db.update(archiveAccessTokens).set({ revokedAt: nextDisabledAt }).where(and(eq(archiveAccessTokens.userId, id), isNull(archiveAccessTokens.revokedAt)));
  }

  return updated;
}

export async function resetUserCredentials(
  id: string,
  input: { password?: string | undefined; resetTotp?: boolean | undefined },
): Promise<{ ok: true; secret?: string | undefined; otpauthUrl?: string | undefined } | null> {
  const [target] = await db.select().from(users).where(eq(users.id, id)).limit(1);
  if (!target) return null;

  const updates: Partial<typeof users.$inferInsert> = {};
  let secret: string | undefined;
  let otpauthUrl: string | undefined;

  if (input.password) {
    updates.passwordHash = await hash(input.password, {
      memoryCost: 19_456,
      timeCost: 2,
      outputLen: 32,
      parallelism: 1,
    });
  }
  if (input.resetTotp) {
    const totp = createAdminTotp(target.username);
    secret = totp.secret.base32;
    otpauthUrl = totp.toString();
    updates.totpSecretEncrypted = encryptSecret(secret);
    updates.pendingTotpSecretEncrypted = null;
    updates.pendingTotpExpiresAt = null;
  }
  if (Object.keys(updates).length > 0) {
    await db.update(users).set(updates).where(eq(users.id, id));
    await db.delete(webSessions).where(eq(webSessions.userId, id));
  }
  return {
    ok: true,
    ...(secret ? { secret, otpauthUrl } : {}),
  };
}

export async function deleteUserAccount(id: string, actorId: string): Promise<boolean> {
  if (id === actorId) {
    throw Object.assign(new Error("不能删除当前正在登录的账号"), { statusCode: 400 });
  }
  const [target] = await db.select().from(users).where(eq(users.id, id)).limit(1);
  if (!target) return false;
  if (target.role === "admin" && !target.disabledAt && (await activeAdminCount(id)) === 0) {
    throw Object.assign(new Error("系统必须至少保留一位有效管理员"), { statusCode: 400 });
  }
  await db.delete(users).where(eq(users.id, id));
  return true;
}
