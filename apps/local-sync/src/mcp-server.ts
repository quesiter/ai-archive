import { createInterface } from "node:readline";
import { z } from "zod";
import {
  loadMcpBridgeConfig,
  signedArchiveFetch,
  type McpBridgeConfig,
} from "./mcp-client.js";

export interface McpJsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface McpJsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export type ArchiveFetchFn = <T = unknown>(
  pathAndQuery: string,
  options?: { method?: "GET" | "POST"; body?: unknown },
) => Promise<T>;

export const CHATARCHIVE_REPLY_LANGUAGE = "汇报知言归藏接入结果或回答归档检索问题时，默认使用简体中文。用户明确指定其他语言时，使用指定语言。";

export const MCP_TOOLS = [
  {
    name: "search_archive",
    description:
      "Search archived AI conversations across web platforms and local coding agents. Returns compact matching excerpts with conversationId and messageId.",
    inputSchema: {
      type: "object",
      properties: {
        q: { type: "string", description: "Search query text" },
        mode: {
          type: "string",
          enum: ["hybrid", "keyword"],
          description: "hybrid combines pgvector semantic search with full-text search",
        },
        projectId: { type: "string", description: "Optional project UUID filter" },
        role: {
          type: "string",
          enum: ["user", "assistant", "system", "tool", "unknown"],
        },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 15 },
      },
      required: ["q"],
    },
  },
  {
    name: "get_conversation_messages",
    description:
      "Read accumulated messages for a specific conversationId. Supports pagination via offset and limit.",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: { type: "string", description: "Conversation UUID" },
        offset: { type: "integer", minimum: 0, default: 0 },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 40 },
      },
      required: ["conversationId"],
    },
  },
  {
    name: "list_projects",
    description: "List active projects in the archive with conversation counts and descriptions.",
    inputSchema: {
      type: "object",
      properties: {
        q: { type: "string", description: "Optional project name filter" },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 30 },
      },
    },
  },
  {
    name: "get_project_context",
    description:
      "Get deterministic PROJECT-CONTEXT.md summary, active decisions, pitfalls, and conversation index for a project.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "Project UUID" },
      },
      required: ["projectId"],
    },
  },
  {
    name: "get_recent_reports",
    description: "Fetch recent weekly or monthly archive reports.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["weekly", "monthly"] },
        limit: { type: "integer", minimum: 1, maximum: 20, default: 5 },
      },
    },
  },
  {
    name: "list_project_knowledge",
    description:
      "List structured project knowledge items (decisions, pitfalls, open questions, prompt templates).",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "Project UUID" },
        kind: {
          type: "string",
          enum: ["decision", "pitfall", "open_question", "prompt_template"],
        },
        status: {
          type: "string",
          enum: ["active", "superseded", "resolved"],
          default: "active",
        },
      },
      required: ["projectId"],
    },
  },
  {
    name: "search_code_history",
    description:
      "Find past coding-agent conversations that read, edited, or referenced a specific file path or repository.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "File path or suffix to match" },
        repo: { type: "string", description: "Repository root or folder name" },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
      },
    },
  },
] as const;

const SearchArchiveArgs = z.object({
  q: z.string().trim().min(1).max(500),
  mode: z.enum(["hybrid", "keyword"]).default("hybrid"),
  projectId: z.string().uuid().optional(),
  role: z.enum(["user", "assistant", "system", "tool", "unknown"]).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(15),
});

const ConversationMessagesArgs = z.object({
  conversationId: z.guid(),
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(40),
});

export async function readConversationMessages(fetchJson: ArchiveFetchFn, rawArgs: unknown) {
  const { conversationId, offset, limit } = ConversationMessagesArgs.parse(rawArgs);
  const { conversation, messages, messagePagination } = await fetchJson<{
    conversation: { id: string; title: string | null; provider: string };
    messagePagination: { total: number; offset: number };
    messages: unknown[];
  }>(`/api/v1/conversations/${conversationId}?messageOffset=${offset}&messageLimit=${limit}`);
  return {
    id: conversation.id,
    title: conversation.title,
    provider: conversation.provider,
    totalMessages: messagePagination.total,
    offset,
    limit,
    // The web detail endpoint clamps an out-of-range offset to its last page.
    // A caller iterating by offset needs an empty page, not duplicate messages.
    messages: offset >= messagePagination.total ? [] : messages,
  };
}

const ListProjectsArgs = z.object({
  q: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

const ProjectIdArgs = z.object({
  projectId: z.string().uuid(),
});

const ReportsArgs = z.object({
  kind: z.enum(["weekly", "monthly"]).optional(),
  limit: z.coerce.number().int().min(1).max(20).default(5),
});

const KnowledgeArgs = z.object({
  projectId: z.string().uuid(),
  kind: z.enum(["decision", "pitfall", "open_question", "prompt_template"]).optional(),
  status: z.enum(["active", "superseded", "resolved"]).default("active"),
});

const CodeHistoryArgs = z.object({
  file: z.string().trim().max(500).optional(),
  repo: z.string().trim().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

async function executeMcpTool(
  name: string,
  rawArgs: Record<string, unknown>,
  fetchJson: ArchiveFetchFn,
): Promise<unknown> {
  switch (name) {
    case "search_archive": {
      const args = SearchArchiveArgs.parse(rawArgs);
      const qs = new URLSearchParams({
        q: args.q,
        mode: args.mode,
        limit: String(args.limit),
      });
      if (args.projectId) qs.set("projectId", args.projectId);
      if (args.role) qs.set("role", args.role);
      return fetchJson(`/api/v1/search/messages?${qs.toString()}`);
    }
    case "get_conversation_messages":
      return readConversationMessages(fetchJson, rawArgs);
    case "list_projects": {
      const args = ListProjectsArgs.parse(rawArgs);
      const qs = new URLSearchParams({
        archived: "false",
        limit: String(args.limit),
      });
      if (args.q) qs.set("q", args.q);
      return fetchJson(`/api/v1/projects?${qs.toString()}`);
    }
    case "get_project_context": {
      const args = ProjectIdArgs.parse(rawArgs);
      return fetchJson(`/api/v1/projects/${args.projectId}/context`);
    }
    case "get_recent_reports": {
      const args = ReportsArgs.parse(rawArgs);
      const qs = new URLSearchParams({ limit: String(args.limit) });
      if (args.kind) qs.set("kind", args.kind);
      return fetchJson(`/api/v1/reports?${qs.toString()}`);
    }
    case "list_project_knowledge": {
      const args = KnowledgeArgs.parse(rawArgs);
      const qs = new URLSearchParams({ status: args.status });
      if (args.kind) qs.set("kind", args.kind);
      return fetchJson(`/api/v1/projects/${args.projectId}/knowledge?${qs.toString()}`);
    }
    case "search_code_history": {
      const args = CodeHistoryArgs.parse(rawArgs);
      const qs = new URLSearchParams({ limit: String(args.limit) });
      if (args.file) qs.set("file", args.file);
      if (args.repo) qs.set("repo", args.repo);
      return fetchJson(`/api/v1/code-refs?${qs.toString()}`);
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

export async function handleMcpJsonRpcRequest(
  req: McpJsonRpcRequest,
  fetchJson: ArchiveFetchFn,
): Promise<McpJsonRpcResponse | null> {
  if (req.id === undefined && req.method.startsWith("notifications/")) {
    return null;
  }
  const id = req.id ?? null;

  try {
    if (req.method === "initialize") {
      const requestedVersion =
        typeof req.params?.protocolVersion === "string"
          ? req.params.protocolVersion
          : "2024-11-05";
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: requestedVersion,
          capabilities: { tools: {} },
          instructions: CHATARCHIVE_REPLY_LANGUAGE,
          serverInfo: {
            name: "chatarchive-mcp",
            version: "2.9.1",
          },
        },
      };
    }

    if (req.method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (req.method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: MCP_TOOLS },
      };
    }

    if (req.method === "tools/call") {
      const params = req.params ?? {};
      const name = typeof params.name === "string" ? params.name : "";
      const args =
        params.arguments && typeof params.arguments === "object"
          ? (params.arguments as Record<string, unknown>)
          : {};
      try {
        const result = await executeMcpTool(name, args, fetchJson);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify(result, null, 2),
              },
            ],
          },
        };
      } catch (error) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: error instanceof Error ? error.message : String(error),
              },
            ],
            isError: true,
          },
        };
      }
    }

    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32601,
        message: `Method not found: ${req.method}`,
      },
    };
  } catch (error) {
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32603,
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

export async function runMcpStdioServer(explicitConfig?: McpBridgeConfig): Promise<void> {
  const cfg = explicitConfig ?? (await loadMcpBridgeConfig());
  const fetchJson: ArchiveFetchFn = (pathAndQuery, options) =>
    signedArchiveFetch(cfg, pathAndQuery, options);

  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    void (async () => {
      try {
        const req = JSON.parse(trimmed) as McpJsonRpcRequest;
        const resp = await handleMcpJsonRpcRequest(req, fetchJson);
        if (resp) {
          process.stdout.write(`${JSON.stringify(resp)}\n`);
        }
      } catch (error) {
        process.stderr.write(
          `[chatarchive-mcp] parse/dispatch error: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
    })();
  });

  await new Promise<void>((resolve) => {
    rl.on("close", () => resolve());
  });
}
