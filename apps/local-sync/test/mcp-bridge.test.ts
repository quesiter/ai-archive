import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  buildSignedHeaders,
  decryptMcpPayload,
  encryptMcpPayloadForTest,
  normalizeMcpServerUrl,
} from "../src/mcp-client.js";
import { handleMcpJsonRpcRequest, MCP_TOOLS } from "../src/mcp-server.js";
import { connectLocalAiClients, runQueryCommand } from "../src/ai-connect.js";

describe("local-sync MCP bridge", () => {
  it("accepts the credential flags shown in the web connection commands", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "chatarchive-mcp-cli-"));
    const configPath = join(tempDir, "mcp-bridge.json");
    const flags = ["--server", "https://chatarchive.example.com", "--key-id", "ak_test", "--secret", "sec_test"];
    const run = (command: string, ...args: string[]) => execFileSync(
      process.execPath,
      ["--import", "tsx", "src/index.ts", command, ...flags, ...args],
      // A cold TypeScript loader on a busy Windows runner can take several seconds.
      { encoding: "utf8", env: { ...process.env, CHATARCHIVE_MCP_CONFIG: configPath }, timeout: 15_000 },
    );

    try {
      expect(run("connect", "--dry-run")).toContain("默认使用简体中文");
      expect(existsSync(configPath)).toBe(false);
      expect(run("mcp-init", "--no-encrypt")).toContain("响应加密已关闭");
      expect(JSON.parse(readFileSync(configPath, "utf8"))).toMatchObject({
        serverUrl: "https://chatarchive.example.com",
        keyId: "ak_test",
        signingSecret: "sec_test",
        encryptResponse: false,
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 35_000);

  it("builds HMAC headers and decrypts AES-256-GCM envelopes", () => {
    const cfg = {
      serverUrl: "https://chatarchive.example.com",
      keyId: "ak_test123",
      signingSecret: "sec_test_secret_123456",
      encryptResponse: true,
    };
    const headers = buildSignedHeaders(cfg, "GET", "/api/v1/projects", "");
    expect(headers["X-ChatArchive-Key-Id"]).toBe("ak_test123");
    expect(headers["X-ChatArchive-Signature"]).toMatch(/^[a-f0-9]{64}$/);
    expect(headers["X-ChatArchive-Accept-Enc"]).toBe("aes-256-gcm-v1");

    const encrypted = encryptMcpPayloadForTest(cfg.signingSecret, { items: [{ id: "p1" }] });
    expect(decryptMcpPayload(cfg.signingSecret, encrypted)).toEqual({ items: [{ id: "p1" }] });
    expect(() => normalizeMcpServerUrl("http://chatarchive.example.com")).toThrow();
    expect(normalizeMcpServerUrl("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
  });

  it("handles MCP JSON-RPC initialize, tools/list, and tools/call", async () => {
    const fetchMock = vi.fn(async (path: string) => {
      if (path.startsWith("/api/v1/search/messages")) {
        return { items: [{ conversationId: "00000000-0000-4000-8000-000000000001", title: "Auth" }] };
      }
      if (path.startsWith("/api/v1/code-refs")) {
        return { items: [{ filePath: "apps/server/src/http.ts", action: "edit" }] };
      }
      return { items: [] };
    });

    const initResp = await handleMcpJsonRpcRequest(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
      fetchMock as never,
    );
    expect((initResp?.result as { serverInfo: { name: string } }).serverInfo.name).toBe("chatarchive-mcp");
    expect(initResp?.result).toMatchObject({
      instructions: expect.stringMatching(/默认使用简体中文.*用户明确指定其他语言/),
    });

    const listResp = await handleMcpJsonRpcRequest(
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      fetchMock as never,
    );
    expect((listResp?.result as { tools: typeof MCP_TOOLS }).tools).toHaveLength(MCP_TOOLS.length);

    const callResp = await handleMcpJsonRpcRequest(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "search_code_history", arguments: { file: "http.ts" } },
      },
      fetchMock as never,
    );
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/code-refs?limit=20&file=http.ts");
    expect((callResp?.result as { isError?: boolean }).isError).toBeUndefined();
  });

  it("installs chatarchive SKILL.md and merges MCP configs idempotently", async () => {
    const tempHome = mkdtempSync(join(tmpdir(), "chatarchive-connect-"));
    try {
      mkdirSync(join(tempHome, ".claude", "skills"), { recursive: true });
      mkdirSync(join(tempHome, ".cursor"), { recursive: true });
      mkdirSync(join(tempHome, ".codex"), { recursive: true });
      writeFileSync(
        join(tempHome, ".cursor", "mcp.json"),
        JSON.stringify({ mcpServers: { existing: { command: "foo", args: [] } } }, null, 2),
      );
      writeFileSync(join(tempHome, ".codex", "config.toml"), 'model = "gpt-5"\n');

      const opts = {
        serverUrl: "https://chatarchive.example.com",
        keyId: "ak_123",
        signingSecret: "sec_456",
        homeDir: tempHome,
        mcpConfigPath: join(tempHome, ".config", "chatarchive", "mcp-bridge.json"),
        command: "chatarchive-sync",
        commandArgs: [] as string[],
      };

      const res1 = await connectLocalAiClients(opts);
      expect(res1.skillsInstalled.length).toBeGreaterThanOrEqual(2);
      expect(res1.mcpConfigured).toHaveLength(3);

      const skillText = readFileSync(
        join(tempHome, ".claude", "skills", "chatarchive", "SKILL.md"),
        "utf8",
      );
      expect(skillText).toContain("name: chatarchive");
      expect(skillText).toContain("query search");
      expect(skillText).toMatch(/默认使用简体中文.*用户明确指定其他语言/);

      const cursorJson = JSON.parse(readFileSync(join(tempHome, ".cursor", "mcp.json"), "utf8")) as {
        mcpServers: Record<string, { command: string; args: string[] }>;
      };
      expect(cursorJson.mcpServers.existing).toEqual({ command: "foo", args: [] });
      expect(cursorJson.mcpServers["chatarchive"]).toEqual({
        command: "chatarchive-sync",
        args: ["mcp"],
      });

      // Run a second time to verify TOML idempotency
      await connectLocalAiClients(opts);
      const codexToml = readFileSync(join(tempHome, ".codex", "config.toml"), "utf8");
      expect(codexToml.match(/\[mcp_servers\.chatarchive\]/g)).toHaveLength(1);
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it("dispatches CLI query subcommands for skill-only agents", async () => {
    const fetchMock = vi.fn(async (path: string) => ({ path }));
    const res = await runQueryCommand(["search", "--q", "oauth", "--limit", "5"], fetchMock as never);
    expect(res).toEqual({ path: "/api/v1/search/messages?q=oauth&mode=hybrid&limit=5" });
  });

  it("reads late pages through the same detail API for CLI and MCP without slicing twice", async () => {
    const conversation = { id: "00000000-0000-4000-8000-000000000001", title: "长对话", provider: "codex" };
    const fetchMock = vi.fn(async () => ({
      conversation,
      messagePagination: { offset: 80, total: 81, limit: 40, hasMore: false },
      messages: [{ ordinal: 80 }],
    }));
    const expected = { ...conversation, totalMessages: 81, offset: 80, limit: 40, messages: [{ ordinal: 80 }] };
    const cli = await runQueryCommand(["conversation", "--id", conversation.id, "--offset", "80"], fetchMock as never);
    expect(cli).toEqual(expected);
    const response = await handleMcpJsonRpcRequest({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "get_conversation_messages", arguments: { conversationId: conversation.id, offset: 80, limit: 40 } },
    }, fetchMock as never);
    const content = (response?.result as { content: Array<{ text: string }> }).content;
    expect(JSON.parse(content[0]!.text)).toEqual(expected);
    const url = `/api/v1/conversations/${conversation.id}?messageOffset=80&messageLimit=40`;
    expect(fetchMock.mock.calls).toEqual([[url], [url]]);
    const end = await runQueryCommand(["conversation", "--id", conversation.id, "--offset", "120"], fetchMock as never);
    expect(end).toMatchObject({ offset: 120, messages: [], totalMessages: 81 });
  });
});
