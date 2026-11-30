// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invalidateLoads } from "./load-cache.js";
import { Projects } from "./pages/projects.js";
import { TaskProvider } from "./task-tray.js";

vi.mock("./shared-ui.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./shared-ui.js")>(),
  Modal: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

const taskList = "/api/v1/tasks";
const taskDetail = "/api/v1/classification/tasks/test-task";
const projectOverview = "/api/v1/projects/overview";
const projectList = "/api/v1/projects?limit=40&offset=0&q=";
type TaskStatus = "queued" | "running" | "completed";

function taskWithStatus(status: TaskStatus) {
  return {
    id: "test-task", kind: "classification_rebuild", status,
    processedCount: { queued: 0, running: 1, completed: 2 }[status], totalCount: 2,
    createdAt: "2026-11-27T00:00:00Z", updatedAt: new Date().toISOString(),
  };
}

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  invalidateLoads();
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function setup(start?: () => Promise<Response>) {
  const startedAt = Date.now();
  const requests: { path: string; time: number }[] = [];
  let task: ReturnType<typeof taskWithStatus> | null = null;
  const setStatus = (status: TaskStatus) => { task = taskWithStatus(status); };
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    requests.push({ path, time: Date.now() - startedAt });
    if (path === taskList) return Response.json({ items: task ? [task] : [] });
    if (path === "/api/v1/classification/tasks/latest") return Response.json({ task: null });
    if (path === taskDetail) return Response.json(task);
    if (path === "/api/v1/classification/run" && init.method === "POST") {
      if (start) return start();
      setStatus("running");
      return Response.json({ task: taskWithStatus("queued") }, { status: 202 });
    }
    if (path === projectOverview) return Response.json({ totals: {} });
    if (path === projectList) return Response.json({ items: [] });
    throw new Error(`Unexpected endpoint ${path}`);
  }));
  return {
    setStatus,
    times: (path: string) => requests.filter(request => request.path === path).map(request => request.time),
    projectStatus: () => host.querySelector(".project-status-summary strong")?.textContent,
    render: (open: boolean, children?: ReactNode) => act(async () => {
      root.render(<MemoryRouter><TaskProvider open={open} close={() => {}}>{children}</TaskProvider></MemoryRouter>);
    }),
    visibility: (state: DocumentVisibilityState) => act(async () => {
      visibility.mockReturnValue(state);
      document.dispatchEvent(new Event("visibilitychange"));
    }),
  };
}

function advance(ms: number) {
  return act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

function startClassification() {
  return act(async () => {
    const button = Array.from(host.querySelectorAll("button")).find(item => item.textContent === "整理项目与标签");
    expect(button).toBeDefined();
    button!.click();
  });
}

it("discovers a task started just after idle polling and refreshes project data at completion", async () => {
  const app = setup();
  await app.render(false, <Projects />);
  await advance(1);
  await startClassification();
  const submittedStatus = app.projectStatus();

  app.setStatus("completed");
  await advance(5_000);
  const completedStatus = app.projectStatus();
  await advance(39_999);
  await advance(5_000);

  expect({
    tray: app.times(taskList),
    details: app.times(taskDetail),
    overview: app.times(projectOverview),
    projects: app.times(projectList),
    submittedStatus,
    completedStatus,
  }).toEqual({
    tray: [0, 1, 5_001],
    details: [1, 5_001],
    overview: [0, 5_001],
    projects: [0, 5_001],
    submittedStatus: "项目与标签整理 · 运行中",
    completedStatus: "项目与标签整理 · 已完成",
  });

  await advance(1);
  expect(app.times(taskList)).toEqual([0, 1, 5_001, 50_001]);
  expect(app.times(taskDetail)).toEqual([1, 5_001]);
  expect(app.times("/api/v1/projects/options")).toEqual([]);
  expect(app.times("/api/v1/unclassified?limit=40&offset=0")).toEqual([]);
});

it("refreshes the selected task even when the tray saw completion before the enqueue response", async () => {
  let respond!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { respond = resolve; });
  const app = setup(() => pending);
  await app.render(false, <Projects />);
  await startClassification();
  app.setStatus("completed");
  await advance(45_000);
  expect(app.times(taskList)).toEqual([0, 45_000]);
  expect(app.times(taskDetail)).toEqual([]);

  await act(async () => respond(Response.json({ task: taskWithStatus("queued"), reused: true }, { status: 202 })));
  expect(app.times(taskDetail)).toEqual([45_000]);
  expect(app.projectStatus()).toBe("项目与标签整理 · 已完成");
  expect(app.times(projectOverview)).toEqual([0, 45_000]);
});

it("refreshes an opened tray and a newly visible tab while skipping hidden polling", async () => {
  const app = setup();
  await app.render(false);
  await advance(1);
  app.setStatus("running");
  await app.render(true);
  expect(app.times(taskList)).toEqual([0, 1]);
  expect(host.textContent).toContain("运行中");

  await app.visibility("hidden");
  app.setStatus("completed");
  await advance(10_000);
  expect(app.times(taskList)).toEqual([0, 1]);

  await advance(1);
  await app.visibility("visible");
  expect(app.times(taskList)).toEqual([0, 1, 10_002]);
  expect(host.textContent).toContain("已完成");
});
