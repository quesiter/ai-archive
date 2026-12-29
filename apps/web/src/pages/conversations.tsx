import { ChevronLeft, ChevronRight, RefreshCw, Search, SlidersHorizontal, TextSearch } from "lucide-react";
import { HighlightText } from "../message-search.js";
import { useDialogs } from "../dialogs.js";
import type { Conversation, ProjectOption, Tag, SavedSearch, ProviderCount } from "../api-types.js";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { providerLabels } from "@chatarchive/contracts/presentation";
import type { Provider } from "@chatarchive/contracts";
import { api, ApiError, jsonBody } from "../api.js";
import { buildConversationListSearch, countActiveConversationListFilters, filterConversationTags } from "../conversation-list.js";
import { sourceDeviceFilterLabel, sourceDeviceLabel } from "../source-device.js";
import { conversationArchiveHref } from "../conversation-archive.js";
import { ConversationSubagentLink } from "../conversation-lineage.js";
import { SearchableSelect } from "../searchable-select.js";
import { formatTaskTime, instanceTimeZone, errorText, useLoad, Loading, ErrorBanner, PageHeader, sourceLabels, captureModeLabels, triggerReasonLabels, formatCount, providerCountsFromRows, providerLabelWithCount, downloadResponse } from "../shared-ui.js";

const visitedRows = new Map<string, string>();

export function Conversations() {
  const dialogs = useDialogs();
  const listTime = useMemo(() => new Intl.DateTimeFormat("zh-CN", {
    dateStyle: "short", timeStyle: "short", hour12: false, timeZone: instanceTimeZone,
  }), [instanceTimeZone]);
  const navigate = useNavigate();
  const location = useLocation();
  useEffect(() => {
    if (location.state?.focusSearch) document.getElementById("conversation-search")?.focus();
  }, [location.key, location.state]);
  useEffect(() => {
    function move(event: KeyboardEvent) {
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || event.defaultPrevented || event.isComposing ||
        !["j", "k"].includes(event.key) || document.querySelector("dialog[open]") ||
        (event.target instanceof Element && event.target.closest("input,textarea,select,[contenteditable]:not([contenteditable=false])"))) return;
      const links = Array.from(document.querySelectorAll<HTMLAnchorElement>(".conversation-main-link"));
      if (!links.length) return;
      event.preventDefault();
      const index = links.indexOf(document.activeElement as HTMLAnchorElement);
      const next = index < 0 ? (event.key === "j" ? 0 : links.length - 1) : Math.min(links.length - 1, Math.max(0, index + (event.key === "j" ? 1 : -1)));
      links[next]?.focus();
    }
    window.addEventListener("keydown", move);
    return () => window.removeEventListener("keydown", move);
  }, []);
  const [searchParams, setSearchParams] = useSearchParams();
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [tagQuery, setTagQuery] = useState("");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [matchingCount, setMatchingCount] = useState<number | null>(null);
  const [batchPanel, setBatchPanel] = useState<"project" | "tags" | "export" | null>(null);
  const pageCheckRef = useRef<HTMLInputElement>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [selectingAll, setSelectingAll] = useState(false);
  const selectionRequest = useRef(0);
  const anchor = useRef<string | null>(null);
  const selectedCount = matchingCount ?? selectedIds.size;
  const [batchProjectId, setBatchProjectId] = useState("");
  const [batchTagId, setBatchTagId] = useState("");
  const [batchMessage, setBatchMessage] = useState("");
  const [batchError, setBatchError] = useState("");
  const [batchExportFormat, setBatchExportFormat] = useState<"csv" | "md" | "xlsx" | null>(null);
  const actionPending = batchBusy || selectingAll || batchExportFormat !== null;
  const [selectedSavedSearchId, setSelectedSavedSearchId] = useState("");
  const tagSearchRef = useRef<HTMLInputElement>(null);
  const q = searchParams.get("q") ?? "";
  const provider = searchParams.get("provider") ?? "";
  const source = searchParams.get("source") ?? "";
  const sourceDevice = searchParams.get("sourceDevice") ?? "";
  const completeness = searchParams.get("completeness") ?? "";
  const captureMode = searchParams.get("captureMode") ?? "";
  const projectId = searchParams.get("projectId") ?? "";
  const tagIds = searchParams.get("tagIds") ?? "";
  const selectedTagIds = tagIds.split(",").filter(Boolean);
  const from = searchParams.get("from") ?? "";
  const to = searchParams.get("to") ?? "";
  const rawLimit = Number(searchParams.get("limit") ?? 100);
  const limit = [20, 50, 100].includes(rawLimit) ? rawLimit : 100;
  const rawOffset = Number(searchParams.get("offset") ?? 0);
  const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;
  const sort = searchParams.get("sort") ?? "";
  const [pageJumpInput, setPageJumpInput] = useState("");
  const cursor = offset ? "" : searchParams.get("cursor") ?? "";
  const trail: string[] = Array.isArray(location.state?.cursorTrail) ? location.state.cursorTrail : [];
  const conversationQuery = {
    limit,
    offset,
    q,
    provider,
    source,
    sourceDevice,
    completeness,
    captureMode,
    projectId,
    tagIds,
    from,
    to,
  };
  const activeFilterCount = countActiveConversationListFilters(conversationQuery);
  // Filtered pages need their own exact total. Keep fast cursor traversal for the full archive.
  const keyset = !offset && (!activeFilterCount || Boolean(cursor));
  const conversationSearch = buildConversationListSearch(keyset ? { ...conversationQuery, paginationMode: "cursor", cursor } : conversationQuery);
  const state = useLoad(
    () =>
      api<{items: Conversation[]; pagination: { total?: number; limit: number; hasMore: boolean; nextCursor?: string | null }}>(
        `/api/v1/conversations?${conversationSearch}`,
      ),
    [conversationSearch], `/api/v1/conversations?${conversationSearch}`,
  );
  const providerCountsState = useLoad(
    () => api<ProviderCount[]>("/api/v1/conversations/provider-counts"),
    [], "/api/v1/conversations/provider-counts",
  );
  const needFilterLookups = filtersOpen || selectedCount > 0 || Boolean(sourceDevice || projectId || tagIds);
  const sourceDevicesState = useLoad(
    () => needFilterLookups
      ? api<Array<{ key: string; name: string; count: number }>>("/api/v1/conversations/source-devices")
      : Promise.resolve([] as Array<{ key: string; name: string; count: number }>),
    [needFilterLookups],
    needFilterLookups ? "/api/v1/conversations/source-devices" : undefined,
  );
  const projectsState = useLoad(
    () => needFilterLookups
      ? api<ProjectOption[]>("/api/v1/projects/options")
      : Promise.resolve([] as ProjectOption[]),
    [needFilterLookups],
    needFilterLookups ? "/api/v1/projects/options" : undefined,
  );
  const tagsState = useLoad(
    () => needFilterLookups
      ? api<Tag[]>("/api/v1/tags")
      : Promise.resolve([] as Tag[]),
    [needFilterLookups],
    needFilterLookups ? "/api/v1/tags" : undefined,
  );
  const savedSearchesState = useLoad(
    () => needFilterLookups
      ? api<SavedSearch[]>("/api/v1/saved-searches")
      : Promise.resolve([] as SavedSearch[]),
    [needFilterLookups],
    needFilterLookups ? "/api/v1/saved-searches" : undefined,
  );


  function updateQuery(next: Record<string, string | number>) {
    const merged = {
      q,
      provider,
      source,
      sourceDevice,
      completeness,
      captureMode,
      projectId,
      tagIds,
      from,
      to,
      offset,
      ...next,
    };
    const params = new URLSearchParams();
    if (merged.q) params.set("q", String(merged.q));
    if (merged.provider) params.set("provider", String(merged.provider));
    if (merged.source) params.set("source", String(merged.source));
    if (merged.sourceDevice) params.set("sourceDevice", String(merged.sourceDevice));
    if (merged.completeness) params.set("completeness", String(merged.completeness));
    if (merged.captureMode) params.set("captureMode", String(merged.captureMode));
    if (merged.projectId) params.set("projectId", String(merged.projectId));
    if (merged.tagIds) params.set("tagIds", String(merged.tagIds));
    if (merged.from) params.set("from", String(merged.from));
    if (merged.to) params.set("to", String(merged.to));
    if (Number((merged as Record<string, unknown>).limit ?? limit) !== 100) params.set("limit", String((merged as Record<string, unknown>).limit ?? limit));
    if (String((merged as Record<string, unknown>).sort ?? sort)) params.set("sort", String((merged as Record<string, unknown>).sort ?? sort));
    if (Number(merged.offset) > 0) params.set("offset", String(merged.offset));
    setSelectedSavedSearchId("");
    setSearchParams(params, { state: { pageChanged: Object.keys(next).every(key => key === "offset" || key === "limit") } });
  }

  const conversations = state.data?.items ?? [];
  const pageSelected = conversations.length > 0 && (matchingCount !== null || conversations.every(item => selectedIds.has(item.id)));
  useEffect(() => {
    if (pageCheckRef.current) pageCheckRef.current.indeterminate = !pageSelected && selectedIds.size > 0;
  }, [pageSelected, selectedIds, state.data, state.loading, state.error]);
  const providerCounts = providerCountsFromRows(providerCountsState.data);
  const providerTotal = Object.values(providerCounts).reduce(
    (sum, value) => sum + value,
    0,
  );
  const tags = tagsState.data ?? [];
  const matchingTags = filterConversationTags(tags, tagQuery);
  const displayedTags = [...matchingTags].sort(
    (left, right) =>
      Number(selectedTagIds.includes(String(right.id))) -
      Number(selectedTagIds.includes(String(left.id))),
  );
  const projectFilterOptions = useMemo(
    () =>
      (projectsState.data ?? [])
        .filter((project) => !project.archived || project.id === projectId)
        .map((project) => ({
          value: project.id,
          label: project.name,
          meta: typeof project.conversationCount === "number" ? `${formatCount(project.conversationCount)} 会话` : undefined,
        })),
    [projectsState.data, projectId],
  );
  const batchProjectOptions = useMemo(
    () =>
      (projectsState.data ?? [])
        .filter((project) => !project.archived)
        .map((project) => ({ value: project.id, label: project.name })),
    [projectsState.data],
  );
  const batchTagOptions = useMemo(
    () =>
      tags.map((tag) => ({
        value: String(tag.id),
        label: String(tag.name ?? ""),
        meta: typeof tag.conversationCount === "number" ? `${formatCount(tag.conversationCount)} 会话` : undefined,
      })),
    [tags],
  );
  const activeProviders = Object.keys(providerLabels).filter((key) => (providerCounts[key] ?? 0) > 0 || key === provider);
  const emptyProviders = Object.keys(providerLabels).filter((key) => (providerCounts[key] ?? 0) === 0 && key !== provider);
  const restoredKey = useRef("");
  useEffect(() => {
    if (!state.data || restoredKey.current === location.key) return;
    restoredKey.current = location.key;
    const id = visitedRows.get(location.key) ?? location.state?.conversationListAnchor;
    const row = id && document.getElementById(`conversation-row-${id}`);
    if (row) {
      row.focus({ preventScroll: true });
      row.scrollIntoView?.({ block: "center" });
    } else if (location.state?.pageChanged) {
      document.querySelector(".conversation-filter-bar")?.scrollIntoView?.({ block: "start" });
    }
    setPageJumpInput("");
  }, [location.key, state.data]);

  function resetFilters() {
    setTagQuery("");
    setSelectedSavedSearchId("");
    setSearchParams(limit === 100 ? {} : { limit: String(limit) });
  }

  async function saveCurrentSearch() {
    const name = await dialogs.prompt("为当前搜索条件命名");
    if (!name?.trim()) return;
    const query = Object.fromEntries(
      [...searchParams.entries()].filter(([key]) => !["offset", "cursor"].includes(key)),
    );
    try {
      await api("/api/v1/saved-searches", {
        method: "POST",
        ...jsonBody({ name, query }),
      });
      savedSearchesState.reload();
    } catch (reason) {
      setBatchError(errorText(reason));
    }
  }

  async function deleteSavedSearch() {
    if (!selectedSavedSearchId) return;
    const saved = savedSearchesState.data?.find((item) => item.id === selectedSavedSearchId);
    if (!await dialogs.confirm(`删除常用视图“${saved?.name ?? "未命名"}”？`, "删除视图", true)) return;
    try {
      await api(`/api/v1/saved-searches/${selectedSavedSearchId}`, { method: "DELETE" });
      setSelectedSavedSearchId("");
      savedSearchesState.reload();
    } catch (reason) {
      setBatchError(errorText(reason));
    }
  }

  const filter = Object.fromEntries([...new URLSearchParams(conversationSearch)]
    .filter(([key]) => !["limit", "offset", "cursor", "paginationMode"].includes(key)));
  const selection = matchingCount === null ? { conversationIds: [...selectedIds] } : { filter, expectedCount: matchingCount };
  function clearSelection() {
    ++selectionRequest.current;
    setSelectingAll(false);
    setBatchPanel(null);
    setMatchingCount(null);
    setSelectedIds(new Set());
    anchor.current = null;
  }
  useEffect(() => {
    clearSelection();
    setBatchMessage("");
    setBatchError("");
    return () => { ++selectionRequest.current; };
  }, [conversationSearch]);
  async function selectAll() {
    const request = ++selectionRequest.current;
    setSelectingAll(true);
    setBatchError("");
    try {
      const { count } = await api<{count: number}>("/api/v1/conversations/batch/count", { method: "POST", ...jsonBody({ filter }) });
      if (request === selectionRequest.current) { setMatchingCount(count > 0 ? count : null); setSelectedIds(new Set()); }
    } catch (reason) {
      if (request === selectionRequest.current) setBatchError(errorText(reason));
    } finally {
      if (request === selectionRequest.current) setSelectingAll(false);
    }
  }

  function toggleSelected(id: string, shift: boolean) {
    if (matchingCount !== null) return;
    const fromIndex = conversations.findIndex(item => item.id === anchor.current);
    const toIndex = conversations.findIndex(item => item.id === id);
    const ids = shift && fromIndex >= 0
      ? conversations.slice(Math.min(fromIndex, toIndex), Math.max(fromIndex, toIndex) + 1).map(item => item.id) : [id];
    anchor.current = id;
    setSelectedIds(current => {
      const result = new Set(current);
      for (const entry of ids) { if (current.has(id)) result.delete(entry); else result.add(entry); }
      return result;
    });
  }

  function goPage(forward: boolean) {
    if (!keyset) { updateQuery({ offset: Math.max(0, offset + (forward ? limit : -limit)) }); return; }
    const next = forward ? state.data?.pagination.nextCursor : trail.at(-1);
    const params = new URLSearchParams(searchParams);
    if (next) params.set("cursor", next); else params.delete("cursor");
    setSearchParams(params, { state: { pageChanged: true, cursorTrail: forward ? [...trail, cursor] : trail.slice(0, -1) } });
  }

  async function batchChange(kind: "project" | "tags" | "delete", details: Record<string, unknown>, action: string) {
    if (!selectedCount || actionPending) return;
    const scope = matchingCount === null ? "选中的会话" : "符合当前筛选的会话";
    if (!await dialogs.confirm(`将对 ${selectedCount} 个${scope}执行“${action}”。${kind === "delete" ? "移入回收站后可在 30 天内恢复。" : ""}`, action, kind === "delete")) return;
    setBatchBusy(true); setBatchError(""); setBatchMessage("");
    try {
      await api(`/api/v1/conversations/batch/${kind}`, { method: "POST", ...jsonBody({ ...selection, ...details }) });
      setBatchMessage(`已对 ${selectedCount} 个会话执行“${action}”`);
      clearSelection(); state.reload(); providerCountsState.reload();
      if (filtersOpen) { projectsState.reload(); tagsState.reload(); sourceDevicesState.reload(); }
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 409) {
        clearSelection();
        state.reload();
      }
      setBatchError(errorText(reason));
    } finally { setBatchBusy(false); }
  }

  async function batchExport(format: "csv" | "md" | "xlsx") {
    if (!selectedCount || actionPending) return;
    if (!await dialogs.confirm(`导出所选的 ${selectedCount} 个会话为 ${format.toUpperCase()} 文件？`, "导出")) return;
    setBatchExportFormat(format); setBatchError("");
    setBatchMessage(`正在生成 ${selectedCount} 个会话的 ${format.toUpperCase()} 文件…`);
    try {
      await downloadResponse(`/api/v1/conversations/batch/export?format=${format}`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(selection) },
        `已选会话-${selectedCount}.${format}`);
      setBatchMessage(`${format.toUpperCase()} 文件已生成，请查看浏览器下载列表。`);
    } catch (reason) { setBatchMessage(""); setBatchError(errorText(reason)); }
    finally { setBatchExportFormat(null); }
  }

  const extraFilters = activeFilterCount - Number(Boolean(provider)) - Number(Boolean(q));
  const currentPage = cursor ? (trail[0] === "" ? trail.length + 1 : undefined) : Math.floor(offset / limit) + 1;
  const total = state.data?.pagination.total ?? (!activeFilterCount && providerCountsState.data ? providerTotal : undefined);
  const totalPages = total === undefined ? undefined : Math.max(1, Math.ceil(total / limit), currentPage ?? 1);
  function pager(compact = false) {
    if (!cursor && !offset && !state.data?.pagination.hasMore && (compact || limit === 100)) return null;
    return (
      <div className={compact ? "conversation-pagination pager-compact" : "conversation-pagination"} role="group" aria-label="会话翻页">
        {!compact && (
          <label className="pager-limit">
            <span className="visually-hidden">每页条数</span>
            <select
              aria-label="每页条数"
              value={String(limit)}
              onChange={(event) => updateQuery({ limit: Number(event.target.value), offset: 0 })}
            >
              <option value="20">20 条/页</option>
              <option value="50">50 条/页</option>
              <option value="100">100 条/页</option>
            </select>
          </label>
        )}
        <button className="page-step" title={cursor && !trail.length ? "首页" : "上一页"} disabled={state.loading || (!cursor && !offset)} onClick={() => goPage(false)}>
          <ChevronLeft aria-hidden="true" /><span>{cursor && !trail.length ? "首页" : "上一页"}</span>
        </button>
        {!compact && (
          <form
            className="pager-jump"
            onSubmit={(event) => {
              event.preventDefault();
              const target = Number(pageJumpInput);
              if (!Number.isSafeInteger(target) || target < 1 || target === currentPage) return;
              setPageJumpInput("");
              updateQuery({ offset: (target - 1) * limit });
            }}
          >
            <span>第</span>
            <input
              type="number"
              min={1}
              max={totalPages}
              aria-label="跳转到页码"
              placeholder={String(currentPage ?? "—")}
              value={pageJumpInput}
              onChange={(event) => setPageJumpInput(event.target.value)}
            />
            <span>{totalPages ? `/ ${totalPages} ` : ""}页</span>
            <button type="submit" className="secondary small">跳转</button>
          </form>
        )}
        <button className="page-step" title="下一页" disabled={state.loading || !state.data?.pagination.hasMore} onClick={() => goPage(true)}>
          <span>下一页</span><ChevronRight aria-hidden="true" />
        </button>
      </div>
    );
  }

  return (
    <div className="conversation-page">
      <PageHeader title="会话" subtitle={providerCountsState.data
        ? `共 ${formatCount(providerTotal)} 个主会话 · 子代理归入所属会话`
        : "子代理归入所属会话"} actions={<div className="button-group">
        <Link className="list-header-action" to={`/search?${new URLSearchParams(q ? { q } : {})}`}><TextSearch aria-hidden="true" />消息检索与问答</Link>
        <button className="list-header-action" disabled={state.loading || state.refreshing || batchBusy} onClick={() => {
          state.reload(); providerCountsState.reload();
          if (needFilterLookups) { sourceDevicesState.reload(); projectsState.reload(); tagsState.reload(); savedSearchesState.reload(); }
        }}><RefreshCw aria-hidden="true" />{state.refreshing ? "刷新中…" : "刷新"}</button>
      </div>} />
      <div className="conversation-workspace">
      <section className="conversation-filter-panel" aria-label="会话筛选">
        <div className="conversation-filter-bar">
          <form className="conversation-filter-search" role="search" aria-label="搜索全部会话" onSubmit={(event) => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            updateQuery({ q: String(form.get("q") ?? "").trim(), offset: 0 });
          }}>
            <label className="query-input" htmlFor="conversation-search">
              <Search aria-hidden="true" /><span className="visually-hidden">关键词</span>
              <input
                key={q}
                id="conversation-search"
                name="q"
                type="search"
                maxLength={500}
                autoCapitalize="none" autoCorrect="off" spellCheck={false}
                enterKeyHint="search"
                aria-label="搜索全部会话"
                placeholder="搜索标题、正文或会话 ID"
                defaultValue={q}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)) {
                    event.preventDefault();
                  }
                }}
              />
            </label>
            <button type="submit">搜索</button>
          </form>
          <label className="conversation-platform">
            <span className="visually-hidden">平台</span>
            <select
              value={provider}
              onChange={(event) => updateQuery({ provider: event.target.value, offset: 0 })}
            >
              <option value="">全部平台</option>
              {activeProviders.map((key) => (
                <option key={key} value={key}>
                  {providerLabelWithCount(key, providerCounts)}
                </option>
              ))}
              {emptyProviders.length > 0 && (
                <optgroup label="暂无会话的平台">
                  {emptyProviders.map((key) => (
                    <option key={key} value={key}>
                      {providerLabelWithCount(key, providerCounts)}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
          </label>
          <button className="filter-toggle" type="button" aria-expanded={filtersOpen} aria-controls="conversation-extra-filters" onClick={() => setFiltersOpen(open => !open)}>
            <SlidersHorizontal aria-hidden="true" />筛选{extraFilters > 0 && <span>（{extraFilters}）</span>}
          </button>
          {pager(true)}
        </div>
        <div id="conversation-extra-filters" hidden={!filtersOpen}>
        <div className="conversation-filter-grid">
          <label className="conversation-filter-field">
            <span>来源</span>
            <select
              value={source}
              onChange={(event) => updateQuery({ source: event.target.value, offset: 0 })}
            >
              <option value="">全部来源</option>
              {Object.entries(sourceLabels).map(([key, label]) => (
                <option key={key} value={key}>{label}</option>
              ))}
            </select>
          </label>
          <label className="conversation-filter-field">
            <span>来源设备</span>
            <select value={sourceDevice} onChange={(event) => updateQuery({ sourceDevice: event.target.value, offset: 0 })}>
              <option value="">全部设备</option>
              {(sourceDevicesState.data ?? []).map((device) => <option key={device.key} value={device.key}>{device.name}（{formatCount(device.count)}）</option>)}
              {sourceDevice && sourceDevicesState.data && !sourceDevicesState.data.some(device => device.key === sourceDevice) && <option value={sourceDevice}>{sourceDeviceFilterLabel(sourceDevice)}</option>}
            </select>
          </label>
          <label className="conversation-filter-field">
            <span>完整性</span>
            <select
              value={completeness}
              onChange={(event) => updateQuery({ completeness: event.target.value, offset: 0 })}
            >
              <option value="">全部状态</option>
              <option value="complete">完整</option>
              <option value="partial">不完整</option>
            </select>
          </label>
          <label className="conversation-filter-field">
            <span>采集方式</span>
            <select
              value={captureMode}
              onChange={(event) => updateQuery({ captureMode: event.target.value, offset: 0 })}
            >
              <option value="">全部方式</option>
              <option value="full">完整采集</option>
              <option value="append">增量采集</option>
              <option value="import">历史导入</option>
            </select>
          </label>
          <div className="conversation-filter-field conversation-filter-project">
            <span>项目</span>
            <SearchableSelect
              ariaLabel="按项目筛选"
              value={projectId}
              onChange={(nextProjectId) => updateQuery({ projectId: nextProjectId, offset: 0 })}
              options={projectFilterOptions}
              emptyLabel="全部项目"
              placeholder="搜索项目…"
            />
          </div>
          <div className="conversation-filter-field conversation-filter-tags">
            <span>标签</span>
            <details
              className="tag-filter-popover"
              onBlur={event => {
                if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
              }}
              onKeyDown={event => {
                if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
                event.preventDefault();
                event.currentTarget.open = false;
                event.currentTarget.querySelector("summary")?.focus();
              }}
              onToggle={(event) => {
                if (event.currentTarget.open) {
                  requestAnimationFrame(() => tagSearchRef.current?.focus());
                } else {
                  setTagQuery("");
                }
              }}
            >
              <summary>
                {selectedTagIds.length ? `已选 ${selectedTagIds.length} 个标签` : "全部标签"}
              </summary>
              <div className="tag-filter-menu">
                <div className="tag-filter-search">
                  <input
                    ref={tagSearchRef}
                    aria-label="搜索标签"
                    type="search"
                    value={tagQuery}
                    placeholder="搜索标签名称…"
                    onChange={(event) => setTagQuery(event.target.value)}
                  />
                </div>
                <div className="tag-filter-menu-meta">
                  <span role="status">
                    {selectedTagIds.length >= 20 ? "已达 20 个标签上限" : tagQuery.trim()
                      ? `找到 ${matchingTags.length} 个标签`
                      : `共 ${tags.length} 个标签`}
                  </span>
                  {selectedTagIds.length > 0 && (
                    <button
                      type="button"
                      className="tag-filter-clear"
                      onClick={() => updateQuery({ tagIds: "", offset: 0 })}
                    >
                      清除已选（{selectedTagIds.length}）
                    </button>
                  )}
                </div>
                <div className="tag-filter-options">
                  {displayedTags.length ? displayedTags.slice(0, 100).map((tag) => {
                    const selected = selectedTagIds.includes(String(tag.id));
                    return (
                      <label className={selected ? "selected" : ""} key={tag.id}>
                        <input
                          className="tag-filter-native-check"
                          type="checkbox"
                          checked={selected}
                          disabled={!selected && selectedTagIds.length >= 20}
                          onChange={() => {
                            const next = selected
                              ? selectedTagIds.filter((id) => id !== String(tag.id))
                              : [...selectedTagIds, String(tag.id)];
                            updateQuery({ tagIds: next.join(","), offset: 0 });
                          }}
                        />
                        <span className="tag-filter-check" aria-hidden="true">
                          {selected ? "✓" : ""}
                        </span>
                        <span className="tag-filter-name">{tag.name}</span>
                        <small>{formatCount(tag.conversationCount ?? 0)} 会话</small>
                      </label>
                    );
                  }) : (
                    <div className="tag-filter-empty">
                      <strong>没有匹配的标签</strong>
                      <span>换个关键词试试</span>
                    </div>
                  )}
                  {displayedTags.length > 100 && (
                    <div className="tag-filter-more">仅展示前 100 个，请输入关键词精确筛选</div>
                  )}
                </div>
              </div>
            </details>
          </div>
        </div>
        <div className="conversation-filter-footer">
          <div className="conversation-date-filter" aria-label="会话更新时间范围">
            <span className="conversation-filter-label">更新时间</span>
            <label>
              <span>从</span>
              <input
                aria-label="更新时间起始日期"
                max={to || undefined}
                type="date"
                value={from}
                onChange={(event) => updateQuery({ from: event.target.value, offset: 0 })}
              />
            </label>
            <label>
              <span>至</span>
              <input
                aria-label="更新时间结束日期"
                min={from || undefined}
                type="date"
                value={to}
                onChange={(event) => updateQuery({ to: event.target.value, offset: 0 })}
              />
            </label>
          </div>
          <div className="conversation-filter-actions">
            <select
              aria-label="常用视图"
              value={selectedSavedSearchId}
              onChange={(event) => {
                setSelectedSavedSearchId(event.target.value);
                const saved = savedSearchesState.data?.find((item) => item.id === event.target.value);
                if (saved?.query) {
                  const params = new URLSearchParams(Object.entries(saved.query).map(([key, value]) => [key, String(value)]));
                  if (limit !== 100) params.set("limit", String(limit));
                  setSearchParams(params);
                }
              }}
            >
              <option value="">常用视图</option>
              {(savedSearchesState.data ?? []).map((saved) => <option key={saved.id} value={saved.id}>{saved.name}</option>)}
            </select>
            <button className="secondary small" type="button" onClick={() => void saveCurrentSearch()}>保存当前搜索</button>
            {selectedSavedSearchId && <button className="ghost small" type="button" onClick={() => void deleteSavedSearch()}>删除视图</button>}
          </div>
        </div>
        </div>
        {activeFilterCount > 0 && <div className="active-filter-summary">
          <span role="status">{total !== undefined ? `匹配 ${formatCount(total)} 个会话 · ` : ""}已启用 {activeFilterCount} 项筛选</span><button className="ghost small" onClick={resetFilters}>重置筛选</button>
        </div>}
      </section>
      {batchMessage && <p className="conversation-batch-status" role="status">{batchMessage}</p>}
      <ErrorBanner message={batchError} />
      {needFilterLookups && <ErrorBanner message={[projectsState, tagsState, sourceDevicesState, savedSearchesState].find(item => item.error)?.error ?? ""} />}
      {state.loading ? (
        <Loading />
      ) : state.error ? (
        <div className="empty-state"><ErrorBanner message={state.error} /><button onClick={state.reload}>重试</button>
          {cursor && <button className="secondary" onClick={() => updateQuery({ offset: 0 })}>返回第一页</button>}
        </div>
      ) : conversations.length ? (
        <section className="conversation-list-panel" aria-label="会话列表">
          {selectedCount > 0 && <div className="conversation-batch-toolbar" role="group" aria-label="会话批量操作">
            <div className="conversation-batch-group selection-summary">
              <strong aria-live="polite">已选 {formatCount(selectedCount)} 个会话</strong>
              {matchingCount === null && <button className="ghost small" disabled={batchBusy || selectingAll} onClick={() => void selectAll()}>{selectingAll ? "正在统计…" : "选择全部匹配结果"}</button>}
              <button className="ghost small" disabled={batchBusy} onClick={() => { clearSelection(); pageCheckRef.current?.focus(); }}>取消选择</button>
            </div>
            <div className="conversation-batch-group">
              {([["project", "设置项目"], ["tags", "编辑标签"], ["export", "导出"]] as const).map(([panel, label]) =>
                <button key={panel} type="button" className="secondary small" disabled={actionPending} aria-expanded={batchPanel === panel}
                  aria-controls={batchPanel === panel ? "batch-action-options" : undefined} onClick={() => setBatchPanel(batchPanel === panel ? null : panel)}>{label}</button>)}
              <button className="secondary small" disabled={actionPending} onClick={() => navigate("/recapture", { state: selection })}>补采已选会话</button>
              <button className="batch-delete small" disabled={actionPending} onClick={() => void batchChange("delete", {}, "移入回收站")}>移入回收站</button>
            </div>
            {batchPanel && <div className="conversation-batch-group batch-action-options" id="batch-action-options">
              {batchPanel === "project" && <>
                <SearchableSelect
                  disabled={actionPending || projectsState.loading || Boolean(projectsState.error)} ariaLabel="批量设置项目"
                  value={batchProjectId}
                  onChange={setBatchProjectId}
                  options={batchProjectOptions}
                  emptyLabel="待归类"
                  placeholder="搜索项目…"
                />
                <button className="small" disabled={actionPending || projectsState.loading || Boolean(projectsState.error)} onClick={() => void batchChange("project", { projectId: batchProjectId || null }, `设置项目为${projectsState.data?.find(project => project.id === batchProjectId)?.name ?? "待归类"}`)}>应用项目</button>
              </>}
              {batchPanel === "tags" && <>
                <SearchableSelect
                  disabled={actionPending || tagsState.loading || Boolean(tagsState.error)} ariaLabel="批量操作标签"
                  value={batchTagId}
                  onChange={setBatchTagId}
                  options={batchTagOptions}
                  emptyLabel="选择标签"
                  placeholder="搜索标签…"
                />
                {(["add", "remove"] as const).map(operation => {
                  const verb = operation === "add" ? "添加标签" : "移除标签";
                  return <button key={operation} className="secondary small" disabled={actionPending || !batchTagId}
                    onClick={() => void batchChange("tags", { tagIds: [batchTagId], operation }, `${verb}“${tags.find(tag => tag.id === batchTagId)?.name}”`)}>{verb}</button>;
                })}
              </>}
              {batchPanel === "export" && (["csv", "md", "xlsx"] as const).map(format => <button className="secondary small" key={format}
                disabled={actionPending} onClick={() => void batchExport(format)}>
                {batchExportFormat === format ? `正在生成 ${format.toUpperCase()}…` : `导出 ${format.toUpperCase()}`}</button>)}
            </div>}
          </div>}
          <table className="archive-list-table" role="table">
            <caption className="visually-hidden">会话列表</caption>
            <colgroup><col className="col-title" /><col className="col-project" /><col className="col-capture" /><col className="col-status" /><col className="col-updated" /></colgroup>
            <thead role="rowgroup"><tr role="row">
              <th scope="col" role="columnheader"><div className="list-first-heading">
                <input type="checkbox" aria-label="选择本页会话" checked={pageSelected}
                  ref={pageCheckRef}
                  disabled={actionPending}
                  onChange={() => { clearSelection(); if (!pageSelected) setSelectedIds(new Set(conversations.map(item => item.id))); }} />
                <span className="desktop-heading">会话</span><span className="mobile-heading">选择本页</span>
              </div></th>
              <th scope="col" role="columnheader">项目与标签</th>
              <th scope="col" role="columnheader">采集</th>
              <th scope="col" role="columnheader">状态</th>
              <th scope="col" role="columnheader">更新时间</th>
            </tr></thead>
            <tbody role="rowgroup">
            {conversations.map((conversation) => {
              const confidence =
                typeof conversation.projectConfidence === "number"
                  ? `${Math.round(conversation.projectConfidence * 100)}%`
                  : "";
              const projectName = conversation.projectName ?? conversation.suggestedProjectName;
              const attribution = conversation.projectName
                ? (conversation.projectLocked ? "人工" : `AI${confidence ? ` ${confidence}` : ""}`)
                : conversation.suggestedProjectName ? `建议${confidence ? ` ${confidence}` : ""}` : "";
              const tagNames = conversation.tags?.map(tag => tag.name).join(" · ");
              const updatedAt = new Date(conversation.updatedAt);
              const revision = conversation.latestRevision;
              const searchHit = conversation.searchHit;
              const returnState = { conversationListSearch: location.search, cursorTrail: trail, conversationListAnchor: conversation.id };
              const completeness =
                revision?.sourceContentPending ? "原文待核对" : ({ complete: "完整", partial: "不完整", failed: "失败" } as Record<
                  string,
                  string
                >)[String(revision?.completeness)] ?? "未归档";
              return (
                <tr role="row" className="conversation-compact-row" key={conversation.id} data-selected={matchingCount !== null || selectedIds.has(conversation.id) || undefined}
                  onClickCapture={event => {
                    if (event.ctrlKey || event.metaKey || event.shiftKey || !(event.target as Element).closest("a")) return;
                    visitedRows.set(location.key, conversation.id);
                    if (visitedRows.size > 32) visitedRows.delete(visitedRows.keys().next().value!);
                  }}>
                  <td role="cell" className="record-title-cell"><div className="conversation-compact-main">
                    <input aria-label={`选择 ${conversation.title || conversation.externalSessionId}`}
                      checked={matchingCount !== null || selectedIds.has(conversation.id)}
                      disabled={actionPending || matchingCount !== null}
                      onChange={event => toggleSelected(conversation.id, Boolean((event.nativeEvent as MouseEvent).shiftKey))}
                      type="checkbox" />
                    <div className="record-title-content">
                      <div className="conversation-title-row">
                        <Link id={`conversation-row-${conversation.id}`} state={returnState} className="conversation-main-link" title={conversation.title || conversation.externalSessionId}
                          to={conversationArchiveHref(conversation.id, searchHit, q)}><strong>{conversation.title || conversation.externalSessionId}</strong></Link>
                        <ConversationSubagentLink state={returnState} conversationId={conversation.id} childCount={conversation.childCount ?? 0} />
                      </div>
                      <div className="record-meta">
                        <span className="record-platform" data-provider={conversation.provider}>{providerLabels[conversation.provider as Provider] ?? conversation.provider}</span>
                        <span>{formatCount(revision?.messageCount ?? 0)} 条消息</span>
                      </div>
                      {searchHit?.excerpt && <span className="search-hit"><b>{searchHit.reason}：</b><HighlightText text={searchHit.excerpt} query={q} /></span>}
                      {q && searchHit?.reason !== "子代理命中" && <Link state={returnState} className="all-message-hits" to={`/conversations/${conversation.id}?${new URLSearchParams({ reader: "find", find: q })}`}>查看会话内全部命中</Link>}
                    </div>
                  </div></td>
                  <td role="cell" className="record-project-cell">
                    <span className="record-project" title={projectName ?? undefined}>{projectName || "待归类"}</span>
                    <div className="record-project-meta">{attribution && <span className="record-attribution">{attribution}</span>}
                      {tagNames && <span className="record-tags" title={tagNames}>{tagNames}</span>}
                    </div>
                  </td>
                  <td role="cell" className="record-capture-cell">
                    <span>{captureModeLabels[String(revision?.captureMode)] ?? "未记录"}</span>
                    <small title={`${sourceDeviceLabel(revision)} · ${triggerReasonLabels[String(revision?.triggerReason)] ?? "自动采集"}`}>
                      {sourceDeviceLabel(revision)} · {triggerReasonLabels[String(revision?.triggerReason)] ?? "自动采集"}
                    </small>
                  </td>
                  <td role="cell" className="record-status-cell"><span className={`record-status ${revision?.sourceContentPending ? "partial" : revision?.completeness ?? ""}`}>{completeness}</span></td>
                  <td role="cell" className="record-time-cell"><time dateTime={conversation.updatedAt} title={formatTaskTime(conversation.updatedAt)}>{Number.isFinite(updatedAt.getTime()) ? listTime.format(updatedAt) : "—"}</time></td>
                </tr>
              );
            })}
            </tbody>
          </table>
          <footer className="list-pagination"><span>本页 {formatCount(conversations.length)} 个会话</span>{pager()}</footer>
        </section>
      ) : (
        <div className="empty-state">{offset || cursor ? <><p>本页已没有会话</p><button className="secondary" onClick={() => updateQuery({ offset: 0 })}>返回第一页</button></> :
          <><p>没有匹配的会话</p>{activeFilterCount ? <button className="secondary" onClick={resetFilters}>清除筛选</button> : <Link className="button-link" to="/devices">连接采集设备</Link>}</>}</div>
      )}
      <CodeRefsLookupPanel />
      </div>
    </div>
  );
}

interface CodeRefResultItem {
  id: string;
  conversationId: string;
  title: string | null;
  provider: string;
  workingDirectory: string | null;
  updatedAt: string;
  repoRoot: string | null;
  filePath: string;
  action: string;
  toolName: string | null;
}

function CodeRefsLookupPanel() {
  const [fileInput, setFileInput] = useState("");
  const [repoInput, setRepoInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [backfilling, setBackfilling] = useState(false);
  const [notice, setNotice] = useState("");
  const [items, setItems] = useState<CodeRefResultItem[]>([]);

  async function search() {
    setLoading(true);
    setNotice("");
    try {
      const qs = new URLSearchParams({ limit: "30" });
      if (fileInput.trim()) qs.set("file", fileInput.trim());
      if (repoInput.trim()) qs.set("repo", repoInput.trim());
      const res = await api<{ items: CodeRefResultItem[] }>(`/api/v1/code-refs?${qs.toString()}`);
      setItems(res.items);
      if (!res.items.length) setNotice("未找到匹配的代码轨迹记录（可先点击“回填历史索引”）。");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  async function backfill() {
    setBackfilling(true);
    setNotice("");
    try {
      const res = await api<{ scanned: number; indexedRefs: number }>("/api/v1/code-refs/backfill", {
        method: "POST",
        ...jsonBody({ limit: 200 }),
      });
      setNotice(`已扫描 ${res.scanned} 个会话，建立 ${res.indexedRefs} 条文件路径索引。`);
      await search();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBackfilling(false);
    }
  }

  return (
    <details className="panel" style={{ marginTop: 16 }}>
      <summary style={{ cursor: "pointer", fontWeight: 700 }}>
        代码轨迹反查（按仓库 / 文件路径查找 Coding Agent 历史会话）
      </summary>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 12 }}>
        <input
          type="text"
          value={fileInput}
          onChange={(e) => setFileInput(e.target.value)}
          placeholder="文件路径，如 capture.ts 或 src/http.ts"
          style={{ flex: "1 1 220px" }}
        />
        <input
          type="text"
          value={repoInput}
          onChange={(e) => setRepoInput(e.target.value)}
          placeholder="仓库目录关键词（可选）"
          style={{ flex: "1 1 180px" }}
        />
        <button className="small" type="button" disabled={loading} onClick={() => void search()}>
          {loading ? "检索中…" : "反查会话"}
        </button>
        <button className="secondary small" type="button" disabled={backfilling} onClick={() => void backfill()}>
          {backfilling ? "回填中…" : "回填历史索引"}
        </button>
      </div>
      {notice && <p className="muted" style={{ marginTop: 8 }}>{notice}</p>}
      {items.length > 0 && (
        <div className="run-list" style={{ marginTop: 10 }}>
          {items.map((item) => (
            <div className="run-row" key={item.id}>
              <div>
                <Link to={conversationArchiveHref(item.conversationId)}>
                  <strong>{item.title || item.conversationId}</strong>
                </Link>
                <span>
                  {providerLabels[item.provider as Provider] ?? item.provider} · [{item.action}] <code>{item.filePath}</code>
                </span>
                <small>{item.repoRoot || item.workingDirectory || "未知目录"} · {formatTaskTime(item.updatedAt)}</small>
              </div>
            </div>
          ))}
        </div>
      )}
    </details>
  );
}
