import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  defaultMcpBridgeConfigPath,
  loadMcpBridgeConfig,
  saveMcpBridgeConfig,
  signedArchiveFetch,
  type McpBridgeConfig,
} from "./mcp-client.js";
import { ARCHIVE_REPLY_LANGUAGE, type ArchiveFetchFn } from "./mcp-server.js";

export function buildArchiveSkillMarkdown(cliCommand: string): string {
  return `---
name: zhiyan-archive
description: Search and recall personal AI conversation history, project decisions, pitfalls, PROJECT-CONTEXT.md, and coding-agent file edit trails from 知言归藏 (Zhiyan Archive). Use when the user asks about past discussions across ChatGPT, Gemini, DeepSeek, Doubao, Claude Code, Codex, or Antigravity, or wants historical context/decisions for a project or file.
---

# 知言归藏 (Zhiyan Archive) 个人长期记忆接入

你可以直接检索用户在「知言归藏」中归档的全部网页端与本地 Agent 历史会话。所有请求均通过本机加密签名通道执行，且已做脱敏处理。

${ARCHIVE_REPLY_LANGUAGE}

## 1. 优先使用 MCP 工具（如果当前会话已加载 \`zhiyan-archive\` MCP）

- \`search_archive\`: 按关键词检索跨平台历史会话（支持 \`hybrid\` 语义+全文混合检索，返回紧凑摘要与 \`conversationId\`）
- \`get_conversation_messages\`: 按 \`conversationId\` 分页拉取具体对话正文
- \`list_projects\` / \`get_project_context\`: 获取项目列表与 \`PROJECT-CONTEXT.md\`（含项目决策、踩坑与索引）
- \`list_project_knowledge\`: 查看项目结构化知识账本（\`decision\` / \`pitfall\` / \`open_question\` / \`prompt_template\`）
- \`search_code_history\`: 按文件路径或仓库目录反查过去修改/讨论过该文件的历史会话
- \`get_recent_reports\`: 获取近期周报/月报

## 2. 备用 CLI 查询（如果当前客户端未启用 MCP，仅支持 Skill）

直接在终端调用本机已配对的只读 CLI（无需额外传密钥）：

\`\`\`bash
${cliCommand} query search --q "<关键词>" [--project <projectId>] [--limit 10]
${cliCommand} query projects [--q "<项目名>"]
${cliCommand} query context --project <projectId>
${cliCommand} query knowledge --project <projectId> [--kind decision|pitfall|open_question|prompt_template]
${cliCommand} query code --file "<文件路径>" [--repo "<仓库目录>"]
${cliCommand} query conversation --id <conversationId> [--offset 0 --limit 40]
${cliCommand} query reports [--kind weekly|monthly --limit 5]
\`\`\`

## 检索原则
1. 先用 \`search_archive\` / \`query search\` 定位相关会话，再按需用 \`get_conversation_messages\` / \`query conversation\` 读取局部正文，避免一次拉取过多无关消息。
2. 回答用户时附上来源会话标题或项目知识条目标题，方便用户追溯。
`;
}

function argVal(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

export async function runQueryCommand(
  args: string[],
  fetchOverride?: ArchiveFetchFn,
): Promise<unknown> {
  const [subcommand = "search", ...rest] = args;
  let fetchJson: ArchiveFetchFn;
  if (fetchOverride) {
    fetchJson = fetchOverride;
  } else {
    const cfg = await loadMcpBridgeConfig();
    fetchJson = (pathAndQuery, options) => signedArchiveFetch(cfg, pathAndQuery, options);
  }

  if (subcommand === "search") {
    const q = argVal(rest, "--q") ?? rest.find((a) => !a.startsWith("--")) ?? "";
    if (!q.trim()) throw new Error("Usage: query search --q <keyword> [--project <id>] [--limit 10]");
    const qs = new URLSearchParams({
      q: q.trim(),
      mode: argVal(rest, "--mode") === "keyword" ? "keyword" : "hybrid",
      limit: argVal(rest, "--limit") ?? "10",
    });
    const projectId = argVal(rest, "--project");
    if (projectId) qs.set("projectId", projectId);
    return fetchJson(`/api/v1/search/messages?${qs.toString()}`);
  }

  if (subcommand === "projects") {
    const qs = new URLSearchParams({
      archived: "false",
      limit: argVal(rest, "--limit") ?? "30",
    });
    const q = argVal(rest, "--q");
    if (q) qs.set("q", q);
    return fetchJson(`/api/v1/projects?${qs.toString()}`);
  }

  if (subcommand === "context") {
    const projectId = argVal(rest, "--project");
    if (!projectId) throw new Error("Usage: query context --project <projectId>");
    return fetchJson(`/api/v1/projects/${projectId}/context`);
  }

  if (subcommand === "knowledge") {
    const projectId = argVal(rest, "--project");
    if (!projectId) throw new Error("Usage: query knowledge --project <projectId>");
    const qs = new URLSearchParams({ status: argVal(rest, "--status") ?? "active" });
    const kind = argVal(rest, "--kind");
    if (kind) qs.set("kind", kind);
    return fetchJson(`/api/v1/projects/${projectId}/knowledge?${qs.toString()}`);
  }

  if (subcommand === "code") {
    const qs = new URLSearchParams({ limit: argVal(rest, "--limit") ?? "20" });
    const file = argVal(rest, "--file");
    const repo = argVal(rest, "--repo");
    if (file) qs.set("file", file);
    if (repo) qs.set("repo", repo);
    return fetchJson(`/api/v1/code-refs?${qs.toString()}`);
  }

  if (subcommand === "conversation") {
    const id = argVal(rest, "--id");
    if (!id) throw new Error("Usage: query conversation --id <conversationId>");
    const offset = Number(argVal(rest, "--offset") ?? "0");
    const limit = Number(argVal(rest, "--limit") ?? "40");
    const detail = await fetchJson<{
      id: string;
      title: string;
      provider: string;
      messages?: Array<unknown>;
    }>(`/api/v1/conversations/${id}`);
    const msgs = Array.isArray(detail.messages) ? detail.messages : [];
    return {
      id: detail.id,
      title: detail.title,
      provider: detail.provider,
      totalMessages: msgs.length,
      offset,
      limit,
      messages: msgs.slice(offset, offset + limit),
    };
  }

  if (subcommand === "reports") {
    const qs = new URLSearchParams({ limit: argVal(rest, "--limit") ?? "5" });
    const kind = argVal(rest, "--kind");
    if (kind) qs.set("kind", kind);
    return fetchJson(`/api/v1/reports?${qs.toString()}`);
  }

  throw new Error(`Unknown query subcommand: ${subcommand}`);
}

async function mergeJsonMcpServer(
  filePath: string,
  serverName: string,
  entry: { command: string; args: string[] },
  dryRun: boolean,
): Promise<boolean> {
  let root: Record<string, unknown> = {};
  if (existsSync(filePath)) {
    try {
      const parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        root = parsed as Record<string, unknown>;
      }
    } catch {
      return false;
    }
  }
  const existingServers =
    root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers)
      ? (root.mcpServers as Record<string, unknown>)
      : {};
  const nextRoot = {
    ...root,
    mcpServers: {
      ...existingServers,
      [serverName]: entry,
    },
  };
  if (!dryRun) {
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, `${JSON.stringify(nextRoot, null, 2)}\n`, "utf8");
  }
  return true;
}

function escapeTomlString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

async function mergeCodexTomlMcpServer(
  filePath: string,
  entry: { command: string; args: string[] },
  dryRun: boolean,
): Promise<boolean> {
  const beginMarker = "# BEGIN zhiyan-archive";
  const endMarker = "# END zhiyan-archive";
  const block = [
    beginMarker,
    "[mcp_servers.zhiyan-archive]",
    `command = "${escapeTomlString(entry.command)}"`,
    `args = [${entry.args.map((a) => `"${escapeTomlString(a)}"`).join(", ")}]`,
    endMarker,
  ].join("\n");

  let content = existsSync(filePath) ? await readFile(filePath, "utf8") : "";
  const markerRegex = new RegExp(
    `${beginMarker}[\\s\\S]*?${endMarker}`,
    "m",
  );
  if (markerRegex.test(content)) {
    content = content.replace(markerRegex, block);
  } else if (/^\[mcp_servers\.zhiyan-archive\]/m.test(content)) {
    // Already manually configured without markers; do not duplicate.
    return true;
  } else {
    content = content.trimEnd() ? `${content.trimEnd()}\n\n${block}\n` : `${block}\n`;
  }

  if (!dryRun) {
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, content, "utf8");
  }
  return true;
}

export interface ConnectLocalAiOptions {
  serverUrl: string;
  keyId?: string | undefined;
  signingSecret?: string | undefined;
  token?: string | undefined;
  encryptResponse?: boolean | undefined;
  homeDir?: string | undefined;
  mcpConfigPath?: string | undefined;
  command?: string | undefined;
  commandArgs?: string[] | undefined;
  dryRun?: boolean | undefined;
}

export interface ConnectLocalAiResult {
  configPath: string;
  skillsInstalled: string[];
  mcpConfigured: string[];
  skipped: string[];
}

export async function connectLocalAiClients(
  options: ConnectLocalAiOptions,
): Promise<ConnectLocalAiResult> {
  const home = options.homeDir ?? homedir();
  const mcpConfigPath = options.mcpConfigPath ?? defaultMcpBridgeConfigPath();
  const dryRun = Boolean(options.dryRun);

  const bridgeConfig: McpBridgeConfig = {
    serverUrl: options.serverUrl,
    ...(options.keyId ? { keyId: options.keyId } : {}),
    ...(options.signingSecret ? { signingSecret: options.signingSecret } : {}),
    ...(options.token ? { token: options.token } : {}),
    encryptResponse: options.encryptResponse !== false,
  };

  if (!dryRun) {
    await saveMcpBridgeConfig(bridgeConfig, mcpConfigPath);
  }

  const runningBundle =
    process.argv[1] && (process.argv[1].endsWith(".cjs") || process.argv[1].endsWith(".js"));
  const command = options.command ?? (runningBundle ? process.execPath : "ai-archive-sync");
  const baseArgs = options.commandArgs ?? (runningBundle ? [resolve(process.argv[1]!)] : []);
  const mcpEntry = {
    command,
    args: [...baseArgs, "mcp"],
  };
  const cliCommandForSkill = baseArgs.length
    ? `"${command}" "${baseArgs[0]}"`
    : command;
  const skillMarkdown = buildArchiveSkillMarkdown(cliCommandForSkill);

  const skillsInstalled: string[] = [];
  const skillRoots = [
    { parent: join(home, ".claude"), dir: join(home, ".claude", "skills") },
    { parent: join(home, ".codex"), dir: join(home, ".codex", "skills") },
    { parent: join(home, ".agents"), dir: join(home, ".agents", "skills") },
    { parent: join(home, ".gemini", "antigravity"), dir: join(home, ".gemini", "antigravity", "skills") },
  ];
  for (const root of skillRoots) {
    if (existsSync(root.parent) || existsSync(root.dir)) {
      const target = join(root.dir, "zhiyan-archive", "SKILL.md");
      if (!dryRun) {
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, skillMarkdown, "utf8");
      }
      skillsInstalled.push(target);
    }
  }
  if (!skillsInstalled.length) {
    const fallback = join(home, ".agents", "skills", "zhiyan-archive", "SKILL.md");
    if (!dryRun) {
      await mkdir(dirname(fallback), { recursive: true });
      await writeFile(fallback, skillMarkdown, "utf8");
    }
    skillsInstalled.push(fallback);
  }

  const mcpConfigured: string[] = [];
  const skipped: string[] = [];

  const claudeJson = join(home, ".claude.json");
  if (existsSync(join(home, ".claude")) || existsSync(claudeJson)) {
    if (await mergeJsonMcpServer(claudeJson, "zhiyan-archive", mcpEntry, dryRun)) {
      mcpConfigured.push(`Claude Code (${claudeJson})`);
    } else {
      skipped.push(`Claude Code（无法解析 ${claudeJson}）`);
    }
  }

  const cursorDir = join(home, ".cursor");
  const cursorMcp = join(cursorDir, "mcp.json");
  if (existsSync(cursorDir) || existsSync(cursorMcp)) {
    if (await mergeJsonMcpServer(cursorMcp, "zhiyan-archive", mcpEntry, dryRun)) {
      mcpConfigured.push(`Cursor (${cursorMcp})`);
    } else {
      skipped.push(`Cursor（无法解析 ${cursorMcp}）`);
    }
  }

  const antigravityDir = join(home, ".gemini", "antigravity");
  const antigravityMcp = join(antigravityDir, "mcp_config.json");
  if (existsSync(antigravityDir) || existsSync(antigravityMcp)) {
    if (await mergeJsonMcpServer(antigravityMcp, "zhiyan-archive", mcpEntry, dryRun)) {
      mcpConfigured.push(`Antigravity (${antigravityMcp})`);
    } else {
      skipped.push(`Antigravity（无法解析 ${antigravityMcp}）`);
    }
  }

  const codexDir = join(home, ".codex");
  const codexToml = join(codexDir, "config.toml");
  if (existsSync(codexDir) || existsSync(codexToml)) {
    await mergeCodexTomlMcpServer(codexToml, mcpEntry, dryRun);
    mcpConfigured.push(`Codex (${codexToml})`);
  }

  return {
    configPath: mcpConfigPath,
    skillsInstalled,
    mcpConfigured,
    skipped,
  };
}
