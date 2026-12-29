import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { loadMcpBridgeConfig, signedArchiveFetch } from "./mcp-client.js";

function safeFileSegment(value: string, fallback = "item"): string {
  const cleaned = value
    .normalize("NFKC")
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : fallback;
}

interface ProjectListResponse {
  items: Array<{ id: string; name: string; description: string; conversationCount?: number }>;
  pagination?: { offset: number; hasMore: boolean };
}

interface ProjectContextResponse {
  projectId: string;
  projectName: string;
  markdown: string;
}

interface ProjectKnowledgeResponse {
  items: Array<{
    id: string;
    kind: string;
    title: string;
    summary: string;
    status: string;
    updatedAt: string;
  }>;
}

interface ReportsListResponse {
  items: Array<{ id: string }>;
}

export async function exportWikiToDirectory(options: {
  outDir: string;
  projectId?: string | undefined;
}): Promise<{ projectsExported: number; reportsExported: number; outDir: string }> {
  const cfg = await loadMcpBridgeConfig();
  const targets: ProjectListResponse["items"] = [];
  let offset = 0;
  while (true) {
    const page = await signedArchiveFetch<ProjectListResponse>(
      cfg,
      `/api/v1/projects?archived=false&limit=100&offset=${offset}`,
    );
    for (const project of page.items) {
      if (!options.projectId || project.id === options.projectId) targets.push(project);
    }
    if (!page.pagination?.hasMore || (options.projectId && targets.length)) break;
    if (!page.items.length || page.pagination.offset !== offset) throw new Error("项目列表分页异常，请稍后重试。");
    offset += page.items.length;
  }
  if (options.projectId && !targets.length) throw new Error("找不到指定的启用项目，请核对项目 ID 或归档状态。");

  const rootDir = resolve(options.outDir);
  const projectsDir = join(rootDir, "Projects");
  const reportsDir = join(rootDir, "Reports");
  await mkdir(projectsDir, { recursive: true });
  await mkdir(reportsDir, { recursive: true });

  let projectsExported = 0;
  for (const project of targets) {
    const [contextResp, knowledgeResp] = await Promise.all([
      signedArchiveFetch<ProjectContextResponse>(cfg, `/api/v1/projects/${project.id}/context`),
      signedArchiveFetch<ProjectKnowledgeResponse>(
        cfg,
        `/api/v1/projects/${project.id}/knowledge?status=active`,
      ),
    ]);

    const folderName = safeFileSegment(project.name, project.id);
    const projectFolder = join(projectsDir, folderName);
    await mkdir(projectFolder, { recursive: true });

    const knowledgeLines = knowledgeResp.items.length
      ? [
          "## 结构化知识账本",
          "",
          "| 类型 | 标题 | 摘要 | 状态 |",
          "| --- | --- | --- | --- |",
          ...knowledgeResp.items.map(
            (k) =>
              `| ${k.kind} | ${k.title.replace(/\|/g, "\\|")} | ${k.summary.replace(/\r?\n/g, " ").replace(/\|/g, "\\|")} | ${k.status} |`,
          ),
          "",
        ]
      : [];

    const md = [
      "---",
      `project_id: "${project.id}"`,
      `project_name: "${project.name.replace(/"/g, '\\"')}"`,
      `exported_at: "${new Date().toISOString()}"`,
      "tags:",
      "  - chatarchive",
      "---",
      "",
      `[[../../INDEX|返回知识库总览]]`,
      "",
      contextResp.markdown,
      "",
      ...knowledgeLines,
    ].join("\n");

    await writeFile(join(projectFolder, "INDEX.md"), md, "utf8");
    projectsExported += 1;
  }

  const reports = await signedArchiveFetch<ReportsListResponse>(cfg, "/api/v1/reports?limit=10");
  let reportsExported = 0;
  const reportLinks: string[] = [];
  for (const r of reports.items) {
    const detail = await signedArchiveFetch<{
      id: string;
      kind: string;
      title: string;
      periodStart: string;
      bodyMarkdown: string;
    }>(cfg, `/api/v1/reports/${r.id}`);
    if (typeof detail.bodyMarkdown !== "string") throw new Error(`报告 ${r.id} 缺少正文，请检查服务端版本。`);
    const dateTag = String(detail.periodStart).slice(0, 10);
    const fileName = `${safeFileSegment(`${detail.kind}-${dateTag}-${detail.id.slice(0, 8)}`)}.md`;
    const reportMd = [
      "---",
      `report_id: "${detail.id}"`,
      `kind: "${detail.kind}"`,
      `period_start: "${detail.periodStart}"`,
      "tags:",
      "  - chatarchive-report",
      "---",
      "",
      detail.bodyMarkdown,
      "",
    ].join("\n");
    await writeFile(join(reportsDir, fileName), reportMd, "utf8");
    reportLinks.push(`- [[Reports/${fileName.replace(/\.md$/, "")}|${detail.title}]]`);
    reportsExported += 1;
  }

  const indexMd = [
    "---",
    `exported_at: "${new Date().toISOString()}"`,
    "---",
    "",
    "# 知言归藏本地知识库",
    "",
    "## 项目",
    "",
    ...targets.map((p) => {
      const folder = safeFileSegment(p.name, p.id);
      return `- [[Projects/${folder}/INDEX|${p.name}]]`;
    }),
    "",
    "## 近期报告",
    "",
    ...(reportLinks.length ? reportLinks : ["- 暂无报告"]),
    "",
  ].join("\n");
  await writeFile(join(rootDir, "INDEX.md"), indexMd, "utf8");

  return { projectsExported, reportsExported, outDir: rootDir };
}
