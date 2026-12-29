import { readdir, readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { drizzle } from "drizzle-orm/pglite";
import * as OTPAuth from "otpauth";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as schema from "../src/schema.js";

const state = vi.hoisted(() => ({ database: undefined as any }));
vi.mock("../src/db.js", () => ({
  db: new Proxy({}, {
    get: (_target, key) => {
      const value = state.database[key];
      return typeof value === "function" ? value.bind(state.database) : value;
    },
  }),
  sqlClient: Object.assign(async () => [{ "?column?": 1 }], {
    end: async () => {},
  }),
}));

import { buildApp } from "../src/app.js";
import { config } from "../src/config.js";
import { buildHmacCanonicalString, pruneExpiredNonces } from "../src/services/access-tokens.js";
import { hmacSha256Hex } from "../src/services/crypto.js";
import { authenticateDevice } from "../src/services/auth.js";
import { databaseBreakdown } from "../src/services/archive-storage.js";

const pg = new PGlite({ extensions: { pg_trgm, pgcrypto } });

function adaptPglite(database: any): any {
  return new Proxy(database, {
    get(target, key) {
      if (key === "execute") return async (statement: unknown) => (await target.execute(statement)).rows;
      if (key === "transaction") {
        return (fn: (tx: any) => unknown, cfg: unknown) =>
          target.transaction((tx: any) => fn(adaptPglite(tx)), cfg);
      }
      const value = target[key];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function totpCodeFor(secret: string): string {
  return new OTPAuth.TOTP({
    issuer: "知言归藏",
    label: "test",
    algorithm: "SHA1",
    digits: 6,
    period: 30,
    secret: OTPAuth.Secret.fromBase32(secret),
  }).generate();
}

function cookieHeader(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers["set-cookie"];
  const list = Array.isArray(raw) ? raw : raw ? [String(raw)] : [];
  const first = list.find((c) => String(c).startsWith("chatarchive_session="));
  return first ? String(first).split(";")[0]! : "";
}

describe("multi-user household account isolation", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    const migrationsDir = new URL("../migrations/", import.meta.url);
    const files = (await readdir(migrationsDir))
      .filter((f) => f.endsWith(".sql"))
      .sort();
    for (const file of files) {
      const sqlText = await readFile(new URL(file, migrationsDir), "utf8");
      await pg.exec(sqlText);
    }
    state.database = adaptPglite(drizzle(pg, { schema }));
    app = await buildApp();
  }, 30_000);

  afterAll(async () => {
    await app?.close();
    await pg.close();
  });

  it("isolates devices, conversations, projects, search, and MCP tokens between household members", async () => {
    const origin = config.appOrigin;

    // 1. Bootstrap primary admin
    const bootRes = await app.inject({
      method: "POST",
      url: "/api/v1/auth/bootstrap",
      headers: { origin },
      payload: { username: "dad_admin", password: "AdminPassword123!" },
    });
    expect(bootRes.statusCode).toBe(201);
    const adminSecret = (bootRes.json() as { secret: string }).secret;

    const adminLoginRes = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      headers: { origin },
      payload: {
        username: "dad_admin",
        password: "AdminPassword123!",
        totpCode: totpCodeFor(adminSecret),
      },
    });
    expect(adminLoginRes.statusCode).toBe(200);
    const adminCookie = cookieHeader(adminLoginRes);

    // 2. Admin creates family member alice
    const createAliceRes = await app.inject({
      method: "POST",
      url: "/api/v1/users",
      headers: { origin, cookie: adminCookie },
      payload: {
        username: "alice",
        displayName: "Alice",
        password: "AlicePassword123!",
        role: "member",
      },
    });
    expect(createAliceRes.statusCode).toBe(201);
    const aliceCreated = createAliceRes.json() as {
      user: { id: string; role: string };
      secret: string;
    };
    expect(aliceCreated.user.role).toBe("member");

    // 3. Alice logs in with password + TOTP
    const aliceLoginRes = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      headers: { origin },
      payload: {
        username: "alice",
        password: "AlicePassword123!",
        totpCode: totpCodeFor(aliceCreated.secret),
      },
    });
    expect(aliceLoginRes.statusCode).toBe(200);
    const aliceCookie = cookieHeader(aliceLoginRes);

    // 4. Member cannot access admin-only endpoints
    expect(
      (await app.inject({ method: "GET", url: "/api/v1/users", headers: { cookie: aliceCookie } })).statusCode,
    ).toBe(403);
    expect(
      (await app.inject({ method: "GET", url: "/api/v1/settings", headers: { cookie: aliceCookie } })).statusCode,
    ).toBe(403);

    // 5. Both users pair devices and ingest the SAME externalSessionId without collision
    const adminCode = (
      await app.inject({
        method: "POST",
        url: "/api/v1/pairing-codes",
        headers: { origin, cookie: adminCookie },
        payload: { name: "Dad Chrome", kind: "chrome_extension" },
      })
    ).json() as { code: string };
    const adminDevice = (
      await app.inject({
        method: "POST",
        url: "/api/v1/devices/claim",
        payload: { code: adminCode.code, kind: "chrome_extension" },
      })
    ).json() as { token: string };

    const aliceCode = (
      await app.inject({
        method: "POST",
        url: "/api/v1/pairing-codes",
        headers: { origin, cookie: aliceCookie },
        payload: { name: "Alice Chrome", kind: "chrome_extension" },
      })
    ).json() as { code: string };
    const aliceDevice = (
      await app.inject({
        method: "POST",
        url: "/api/v1/devices/claim",
        payload: { code: aliceCode.code, kind: "chrome_extension" },
      })
    ).json() as { token: string };

    // Count physical row updates, including a heartbeat that already writes telemetry.
    await pg.exec(`
      create temp table seen_writes (id uuid);
      create function count_seen_write() returns trigger language plpgsql as $$
      begin insert into seen_writes values (new.id); return new; end $$;
      create trigger track_seen after update of last_seen_at on devices
        for each row execute function count_seen_write();
    `);
    const heartbeat = await app.inject({
      method: "POST", url: "/api/v1/devices/heartbeat", headers: { authorization: "Bearer " + aliceDevice.token },
      payload: { clientVersion: "test", os: "test", trackedFiles: 0, skippedFiles: 0 },
    });
    expect(heartbeat.statusCode).toBe(200);
    for (let i = 0; i < 5; i++) expect(await authenticateDevice(aliceDevice.token)).toBeTruthy();
    expect((await pg.query("select * from seen_writes")).rows).toHaveLength(1);
    await pg.exec("drop trigger track_seen on devices");

    await pg.exec("update devices set kind='retired_sync' where name='Alice Chrome'");
    expect(await authenticateDevice(aliceDevice.token)).toBeNull();
    await pg.exec("update devices set kind='chrome_extension' where name='Alice Chrome'");

    const makeSnapshot = (secretWord: string) => ({
      schemaVersion: 1,
      provider: "chatgpt",
      sessionId: "shared-session-id-001",
      branchFingerprint: "branch-v1",
      title: `${secretWord} Title`,
      adapterVersion: "test-v1",
      capturedAt: new Date().toISOString(),
      captureMode: "full",
      completeness: {
        status: "complete",
        topReached: true,
        bottomReached: true,
        stable: true,
      },
      messages: [
        {
          ordinal: 0,
          role: "user",
          externalMessageId: "m1",
          segments: [{ type: "text", content: `Private note containing ${secretWord}` }],
        },
        {
          ordinal: 1,
          role: "assistant",
          externalMessageId: "m2",
          segments: [{ type: "text", content: `Reply for ${secretWord}` }],
        },
      ],
    });

    const capAdmin = await app.inject({
      method: "POST",
      url: "/api/v1/captures",
      headers: { authorization: `Bearer ${adminDevice.token}` },
      payload: makeSnapshot("AlphaSecretDad"),
    });
    expect(capAdmin.statusCode).toBe(201);

    const capAlice = await app.inject({
      method: "POST",
      url: "/api/v1/captures",
      headers: { authorization: `Bearer ${aliceDevice.token}` },
      payload: makeSnapshot("BetaSecretAlice"),
    });
    expect(capAlice.statusCode).toBe(201);

    const adminConvId = (capAdmin.json() as { conversationId: string }).conversationId;
    const bytes = await databaseBreakdown();
    expect(bytes.revisions).toBeGreaterThan(0);
    expect(bytes.search).toBeGreaterThan(0);
    expect(bytes.logs).toBeGreaterThan(0);
    const aliceConvId = (capAlice.json() as { conversationId: string }).conversationId;
    expect(adminConvId).not.toBe(aliceConvId);

    // 6. Both can create a project with the exact same name
    const pAdmin = await app.inject({
      method: "POST",
      url: "/api/v1/projects",
      headers: { origin, cookie: adminCookie },
      payload: { name: "Home Finance" },
    });
    const pAlice = await app.inject({
      method: "POST",
      url: "/api/v1/projects",
      headers: { origin, cookie: aliceCookie },
      payload: { name: "Home Finance" },
    });
    expect(pAdmin.statusCode).toBe(201);
    expect(pAlice.statusCode).toBe(201);

    const own = async (url: string, cookie = aliceCookie) => {
      const res = await app.inject({ method: "GET", url: "/api/v1/" + url, headers: { cookie } });
      expect(res.statusCode, res.body).toBe(200);
      return res.json();
    };
    const byId = await own("conversations?q=SHARED-session-ID-001&paginationMode=cursor");
    expect(byId.items).toMatchObject([{ id: aliceConvId, searchHit: { reason: "会话 ID 命中" } }]);
    expect(await own("conversations/source-devices")).toMatchObject([{ name: "Alice Chrome", count: 1 }]);
    const child = await app.inject({
      method: "POST", url: "/api/v1/captures", headers: { authorization: `Bearer ${adminDevice.token}` },
      payload: { ...makeSnapshot("ChildOnlyDad"), sessionId: "dad-child", parentSessionId: "shared-session-id-001" },
    });
    expect(child.statusCode, child.body).toBe(201);
    expect((await own("conversations?q=ChildOnlyDad")).items).toEqual([]);
    expect((await own("conversations?q=ChildOnlyDad", adminCookie)).items).toMatchObject([{ id: adminConvId, childCount: 1 }]);
    expect((await own("conversations/" + aliceConvId)).childConversations).toEqual([]);
    expect((await own("conversations/" + child.json().conversationId, adminCookie)).parentConversation.id).toBe(adminConvId);
    const merge = await app.inject({
      method: "POST", url: "/api/v1/projects/" + pAdmin.json().id + "/merge",
      headers: { origin, cookie: aliceCookie }, payload: { targetProjectId: pAlice.json().id },
    });
    expect(merge.statusCode).toBe(404);
    const stale = await app.inject({
      method: "POST", url: "/api/v1/conversations/batch/delete", headers: { origin, cookie: aliceCookie },
      payload: { conversationIds: [aliceConvId, adminConvId] },
    });
    expect(stale.statusCode).toBe(409);
    expect((await own("conversations")).items).toMatchObject([{ id: aliceConvId }]);

    await state.database.insert(schema.importJobs).values([
      { userId: aliceCreated.user.id, filename: "alice.zip", fileHash: "first", status: "processing",
        stats: { imported: 3, failed: 1, unchanged: 2, snapshots: 12 } },
      { filename: "unowned.zip", fileHash: "second", status: "failed" },
    ]);
    const tray = await own("tasks");
    expect(tray.items).toMatchObject([{ kind: "import", message: "alice.zip", processedCount: 6, totalCount: 12 }]);
    expect((await own("activity")).items).toMatchObject([{ type: "import", progress: 50 }]);
    expect(JSON.stringify(await own("tasks", adminCookie))).not.toContain("alice.zip");
    expect(JSON.stringify(await own("activity", adminCookie))).not.toContain("alice.zip");

    // 7. Cross-user access is strictly isolated
    expect(
      (await app.inject({
        method: "GET",
        url: `/api/v1/conversations/${adminConvId}`,
        headers: { cookie: aliceCookie },
      })).statusCode,
    ).toBe(404);

    const aliceSearchDad = (
      await app.inject({
        method: "GET",
        url: "/api/v1/search/messages?q=AlphaSecretDad",
        headers: { cookie: aliceCookie },
      })
    ).json() as { items: unknown[] };
    expect(aliceSearchDad.items).toHaveLength(0);

    // 8. Alice's read-only MCP token only sees Alice's data
    const aliceRoToken = (
      await app.inject({
        method: "POST",
        url: "/api/v1/access-tokens",
        headers: { origin, cookie: aliceCookie },
        payload: { name: "Alice MCP", encryptionEnabled: false },
      })
    ).json() as { token: string };
    expect(aliceRoToken.token).toMatch(/^chatarchive_ro_/);

    const roSearchDad = (
      await app.inject({
        method: "GET",
        url: "/api/v1/search/messages?q=AlphaSecretDad",
        headers: { authorization: `Bearer ${aliceRoToken.token}` },
      })
    ).json() as { items: unknown[] };
    expect(roSearchDad.items).toHaveLength(0);

    const roSearchAlice = (
      await app.inject({
        method: "GET",
        url: "/api/v1/search/messages?q=BetaSecretAlice",
        headers: { authorization: `Bearer ${aliceRoToken.token}` },
      })
    ).json() as { items: unknown[] };
    expect(roSearchAlice.items.length).toBeGreaterThan(0);

    const projectId = pAlice.json().id as string;
    const createScoped = (ids: string[]) => app.inject({
      method: "POST", url: "/api/v1/access-tokens", headers: { origin, cookie: aliceCookie },
      payload: { name: "project reader", allowedProjectIds: ids },
    });
    expect((await createScoped([])).statusCode).toBe(400);
    const scoped = (await createScoped([projectId])).json();
    const read = (path: string) => app.inject({
      url: "/api/v1/" + path, headers: { authorization: "Bearer " + scoped.token, cookie: aliceCookie },
    });
    expect((await read("search/messages?q=BetaSecretAlice")).statusCode).toBe(403);
    expect((await read("reports?projectId=" + projectId)).statusCode).toBe(403);
    expect((await read("code-refs?projectId=" + pAdmin.json().id)).statusCode).toBe(403);
    const detail = "conversations/" + aliceConvId;
    expect((await read(detail + "?projectId=" + projectId)).statusCode).toBe(404);
    expect((await read(detail + "/evidence")).statusCode).toBe(404);
    const outline = "search/messages?conversationId=" + aliceConvId + "&projectId=" + projectId;
    expect((await read(outline)).json().items).toEqual([]);
    const assigned = await app.inject({
      method: "PUT", url: "/api/v1/" + detail + "/project", headers: { origin, cookie: aliceCookie },
      payload: { projectId },
    });
    expect(assigned.statusCode).toBe(200);
    expect((await read(outline)).json().items.length).toBeGreaterThan(0);
    expect((await read(detail)).json().conversation.id).toBe(aliceConvId);
    expect((await read("conversations/" + adminConvId)).statusCode).toBe(404);
    const url = "/api/v1/search/messages?q=BetaSecretAlice&projectId=" + projectId;
    const timestamp = String(Date.now());
    const nonce = "test-concurrent-read";
    const canonical = buildHmacCanonicalString({ method: "GET", url, timestamp, nonce, bodyText: "" });
    const signedRead = () => app.inject({ url, headers: {
      "x-chatarchive-key-id": scoped.keyId, "x-chatarchive-timestamp": timestamp, "x-chatarchive-nonce": nonce,
      "x-chatarchive-signature": hmacSha256Hex(scoped.signingSecret, canonical),
    } });
    const concurrent = await Promise.all([signedRead(), signedRead()]);
    expect(concurrent.map(response => response.statusCode).sort()).toEqual([200, 401]);
    const saved = await pg.query<{nonce_hash: string}>("select nonce_hash from archive_request_nonces");
    expect(saved.rows).toHaveLength(1);
    expect(saved.rows[0]?.nonce_hash).toMatch(/^[a-f0-9]{64}$/);
    await pg.exec("insert into archive_request_nonces select token_id, 'expired', now() - interval '1 minute' from archive_request_nonces");
    await pruneExpiredNonces();
    expect((await pg.query("select nonce_hash from archive_request_nonces")).rows).toEqual(saved.rows);
    expect((await signedRead()).statusCode).toBe(401);
    await pg.exec("alter table archive_request_nonces rename to temporarily_unavailable");
    try {
      expect((await signedRead()).statusCode).toBe(503);
    } finally {
      await pg.exec("alter table temporarily_unavailable rename to archive_request_nonces");
    }

    // 9. Disabling Alice immediately invalidates her session, device, and MCP token
    const disableRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/users/${aliceCreated.user.id}`,
      headers: { origin, cookie: adminCookie },
      payload: { disabled: true },
    });
    expect(disableRes.statusCode).toBe(200);

    expect(
      (await app.inject({ method: "GET", url: "/api/v1/auth/me", headers: { cookie: aliceCookie } })).statusCode,
    ).toBe(401);
    expect(
      (await app.inject({
        method: "GET",
        url: "/api/v1/search/messages?q=BetaSecretAlice",
        headers: { authorization: `Bearer ${aliceRoToken.token}` },
      })).statusCode,
    ).toBe(401);
    expect(
      (await app.inject({
        method: "POST",
        url: "/api/v1/captures",
        headers: { authorization: `Bearer ${aliceDevice.token}` },
        payload: makeSnapshot("ShouldFail"),
      })).statusCode,
    ).toBe(401);
  }, 30_000);
});
