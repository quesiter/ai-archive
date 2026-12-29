import {
  Activity, ArchiveRestore, CalendarClock, ChartColumn, ClipboardList,
  ChevronRight, Ellipsis, Folder, House, Inbox, ListTodo, LockKeyhole, LogOut, MessagesSquare, MonitorSmartphone,
  Search, Settings as SettingsIcon, ShieldCheck, Tags as TagsIcon, Trash2, Users as UsersIcon, type LucideIcon,
} from "lucide-react";
import { lazy, Suspense } from "react";
import { FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { NavLink, Navigate, Route, Routes, useNavigate, useLocation } from "react-router-dom";
import { api, ApiError, jsonBody } from "./api.js";
import { TaskProvider } from "./task-tray.js";
import { Modal, WEB_VERSION, useLoad, Loading, ErrorBanner, setInstanceTimeZone } from "./shared-ui.js";

const Dashboard = lazy(() => import("./pages/dashboard.js").then(module => ({ default: module.Dashboard })));
const Logs = lazy(() => import("./pages/logs.js").then(module => ({ default: module.Logs })));
const ArchiveSearch = lazy(() => import("./message-search.js").then(module => ({ default: module.ArchiveSearch })));
const Conversations = lazy(() => import("./pages/conversations.js").then(module => ({ default: module.Conversations })));
const ConversationDetail = lazy(() => import("./pages/conversation-detail.js").then(module => ({ default: module.ConversationDetail })));
const Projects = lazy(() => import("./pages/projects.js").then(module => ({ default: module.Projects })));
const Tags = lazy(() => import("./pages/tags.js").then(module => ({ default: module.Tags })));
const Reports = lazy(() => import("./pages/reports.js").then(module => ({ default: module.Reports })));
const ReportDetail = lazy(() => import("./pages/reports.js").then(module => ({ default: module.ReportDetail })));
const Imports = lazy(() => import("./pages/imports.js").then(module => ({ default: module.Imports })));
const ActivityPage = lazy(() => import("./pages/activity.js").then(module => ({ default: module.ActivityPage })));
const Trash = lazy(() => import("./pages/trash.js").then(module => ({ default: module.Trash })));
const Devices = lazy(() => import("./pages/devices.js").then(module => ({ default: module.Devices })));
const Settings = lazy(() => import("./pages/settings.js").then(module => ({ default: module.Settings })));
const Users = lazy(() => import("./pages/users.js").then(module => ({ default: module.Users })));
const ChangelogPage = lazy(() => import("./pages/changelog.js").then(module => ({ default: module.ChangelogPage })));
const RecapturePage = lazy(() => import("./recapture-panel.js").then(module => ({ default: module.RecapturePage })));

function AuthScreen({ onAuthenticated }: { onAuthenticated: () => void }) {
  const status = useLoad(() => api<{ initialized: boolean; instance?: { timezone?: string } }>("/api/v1/auth/status"), []);
  const [bootstrapResult, setBootstrapResult] = useState<{
    secret: string;
    otpauthUrl: string;
  } | null>(null);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const submittingRef = useRef(false);

  if (status.loading) return <Loading />;
  if (status.error) return <ErrorBanner message={status.error} />;
  setInstanceTimeZone(status.data?.instance?.timezone);
  const initialized = Boolean(status.data?.initialized);

  async function bootstrap(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submittingRef.current) return;
    const form = new FormData(event.currentTarget);
    submittingRef.current = true;
    setSubmitting(true);
    setError("");
    try {
      setBootstrapResult(
        await api("/api/v1/auth/bootstrap", {
          method: "POST",
          ...jsonBody({
            username: form.get("username"),
            password: form.get("password"),
          }),
        }),
      );
      status.reload();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submittingRef.current) return;
    const form = new FormData(event.currentTarget);
    submittingRef.current = true;
    setSubmitting(true);
    setError("");
    try {
      await api("/api/v1/auth/login", {
        method: "POST",
        ...jsonBody({
          username: form.get("username"),
          password: form.get("password"),
          totpCode: form.get("totpCode"),
        }),
      });
      onAuthenticated();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  return (
    <div className="auth-shell">
      <header className="auth-topbar">
        <div className="auth-brand-heading">
          <img className="auth-brand-logo" src="/brand/logo-64.webp" width="42" height="42" alt="" />
          <strong>知言归藏</strong>
          <span className="auth-brand-kicker">ChatArchive</span>
        </div>
        <small>{WEB_VERSION}</small>
      </header>
      <main className="auth-layout">
        <section className="auth-brand-panel" aria-labelledby="auth-title">
          <div className="auth-brand-copy">
            <h1 id="auth-title">汇智能之言，<br /><span>成项目之知。</span></h1>
            <p>把分散在不同 AI 平台与本地工具里的对话，沉淀为可检索、可演进、可复用的项目历史。</p>
          </div>
          <ul className="auth-archive-map" aria-label="归档工作区功能">
            <li><MessagesSquare aria-hidden="true" />跨平台会话</li>
            <li><Folder aria-hidden="true" />项目与标签</li>
            <li><Search aria-hidden="true" />全文检索</li>
            <li><ChartColumn aria-hidden="true" />项目报告</li>
          </ul>
        </section>

        <section className="auth-form-panel" aria-labelledby="auth-form-title">
          <div className="auth-form-content">
            <header className="auth-form-header">
              <ShieldCheck aria-hidden="true" />
              <h2 id="auth-form-title">{initialized ? "欢迎回来" : "创建管理员"}</h2>
              <p>{initialized ? "使用用户名、密码和六位动态验证码进入归档。" : "创建首个管理员账号，开始建立你的私人 AI 归档。"}</p>
            </header>
            <ErrorBanner message={error} />
            {initialized ? (
              <>
                {bootstrapResult && (
                  <div className="alert success" role="status">
                    <strong>请立即加入验证器：</strong>
                    <code className="breakable">{bootstrapResult.secret}</code>
                    <details><summary>OTP URI</summary><code className="breakable">{bootstrapResult.otpauthUrl}</code></details>
                  </div>
                )}
                <form onSubmit={login} className="auth-form stack" aria-busy={submitting}>
                  <label htmlFor="login-username"><span>用户名</span><input id="login-username" name="username" autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder="请输入用户名" autoFocus required /></label>
                  <div className="password-group">
                    <label htmlFor="login-password"><span>密码</span></label>
                    <div className="password-field">
                      <input id="login-password" name="password" type={showPassword ? "text" : "password"} autoComplete="current-password" placeholder="请输入密码" required />
                      <button type="button" className="password-toggle" aria-label={showPassword ? "隐藏密码" : "显示密码"} aria-controls="login-password" onClick={() => setShowPassword(value => !value)}>
                        {showPassword ? "隐藏" : "显示"}
                      </button>
                    </div>
                  </div>
                  <label htmlFor="login-totp"><span>六位验证码</span><input id="login-totp" name="totpCode" inputMode="numeric" enterKeyHint="done" autoComplete="one-time-code" pattern="[0-9]{6}" minLength={6} maxLength={6} placeholder="000000" required /></label>
                  <button type="submit" disabled={submitting}>{submitting ? "正在登录…" : "登录归档"} <ChevronRight aria-hidden="true" /></button>
                </form>
              </>
            ) : (
              <form onSubmit={bootstrap} className="auth-form stack" aria-busy={submitting}>
                <label htmlFor="setup-username"><span>用户名</span><input id="setup-username" name="username" autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} minLength={3} placeholder="至少 3 个字符" autoFocus required /></label>
                <label htmlFor="setup-password"><span>密码</span><input id="setup-password" name="password" type="password" autoComplete="new-password" minLength={11} enterKeyHint="done" placeholder="至少 11 个字符" required /></label>
                <button type="submit" disabled={submitting}>{submitting ? "正在初始化…" : "创建并初始化"} <ChevronRight aria-hidden="true" /></button>
              </form>
            )}
          </div>
          <p className="auth-security-note"><LockKeyhole aria-hidden="true" />私有部署 · 数据留在自己的服务器</p>
        </section>
      </main>
    </div>
  );
}

interface CurrentUserInfo {
  id: string;
  username: string;
  displayName?: string | null;
  role: "admin" | "member";
}

function buildNavigation(isAdmin: boolean): Array<{ group: string; links: Array<[string, string, LucideIcon]> }> {
  return [
    { group: "工作区", links: [
      ["/", "总览", House], ["/conversations", "会话", MessagesSquare], ["/search", "检索问答", Search],
      ["/projects", "项目", Folder], ["/tags", "标签", TagsIcon], ["/reports", "报告", ChartColumn],
    ] },
    { group: "采集", links: [
      ["/recapture", "批量补采", ArchiveRestore], ["/imports", "导入", Inbox], ["/devices", "设备", MonitorSmartphone],
    ] },
    { group: "管理", links: [
      ["/activity", "活动", Activity],
      ...(isAdmin ? [["/users", "用户管理", UsersIcon] as [string, string, LucideIcon], ["/logs", "日志", ClipboardList] as [string, string, LucideIcon]] : []),
      ["/trash", "回收站", Trash2],
      ...(isAdmin ? [["/settings", "设置", SettingsIcon] as [string, string, LucideIcon]] : []),
    ] },
  ];
}

function Shell({ children, currentUser, onLogout }: { children: ReactNode; currentUser: CurrentUserInfo | null; onLogout: () => void }) {
  const isAdmin = currentUser?.role === "admin";
  const navigation = buildNavigation(isAdmin);
  const [panel, setPanel] = useState<"commands" | "tasks" | "menu" | null>(null);
  const [query, setQuery] = useState("");
  const navigate = useNavigate();
  const location = useLocation();
  useEffect(() => { setPanel(null); setQuery(""); }, [location.key]);
  useEffect(() => {
    function keydown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat || event.altKey ||
          document.querySelector("dialog[open]")) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault(); setQuery(""); setPanel("commands"); return;
      }
      if (event.metaKey || event.ctrlKey || event.shiftKey ||
          (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable]:not([contenteditable=false])"))) return;
      if (event.key === "/") {
        event.preventDefault();
        const input = document.querySelector<HTMLInputElement>("main input[type=search]");
        if (input) input.focus();
        else navigate("/conversations", { state: { focusSearch: true } });
      }
    }
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [navigate]);

  const commands = navigation.flatMap(group => group.links)
    .filter(([path, label]) => label.includes(query.trim()) || path.slice(1).includes(query.toLowerCase().trim()));
  function menu() {
    return <nav aria-label="主菜单">{navigation.map(group =>
      <div className="nav-group" key={group.group}><strong>{group.group}</strong>
        {group.links.map(([to, label, Icon]) => (
          <NavLink key={to} to={to} end={to === "/"} title={label} onClick={() => setPanel(null)}>
            <Icon aria-hidden="true" /><span>{label}</span>
          </NavLink>
        ))}
      </div>)}</nav>;
  }
  function commandsButton() {
    return <button className="sidebar-jump" title="快速跳转" aria-keyshortcuts="Control+k Meta+k" onClick={() => { setQuery(""); setPanel("commands"); }}><Search aria-hidden="true" /><span>快速跳转</span><kbd>Ctrl K</kbd></button>;
  }
  return <TaskProvider open={panel === "tasks"} close={() => setPanel(null)}>
    <div className="app-shell">
      <a className="skip-link" href="#main-content">跳到主要内容</a>
      <aside className="sidebar">
        <div className="sidebar-brand"><img className="sidebar-brand-mark" src="/brand/logo-64.webp" alt="" width="38" height="38" />
          <div className="sidebar-brand-copy"><strong>知言归藏</strong><small>{currentUser ? `${currentUser.displayName || currentUser.username} · ${currentUser.role === "admin" ? "管理员" : "成员"}` : "个人 AI 会话归档"}</small></div></div>
        {commandsButton()}
        {menu()}
        <div className="sidebar-meta">
          <button className="ghost" title="后台任务" onClick={() => setPanel("tasks")}><ListTodo aria-hidden="true" /><span>后台任务</span></button>
          <NavLink className="sidebar-changelog-link" to="/changelog" title={`更新记录 · ${WEB_VERSION}`}><CalendarClock aria-hidden="true" /><span>更新记录 · {WEB_VERSION}</span></NavLink>
          <button className="ghost" title="退出登录" onClick={onLogout}><LogOut aria-hidden="true" /><span>退出登录</span></button>
        </div>
      </aside>
      <main className="content" id="main-content" tabIndex={-1}>{children}</main>
      <nav className="mobile-tabs" aria-label="移动导航">
        <NavLink to="/" end><House aria-hidden="true" />总览</NavLink>
        <NavLink to="/conversations"><MessagesSquare aria-hidden="true" />会话</NavLink>
        <NavLink to="/projects"><Folder aria-hidden="true" />项目</NavLink>
        <button onClick={() => setPanel("tasks")}><ListTodo aria-hidden="true" />任务</button>
        <button onClick={() => setPanel("menu")}><Ellipsis aria-hidden="true" />更多</button>
      </nav>
      {panel === "menu" && <Modal title="导航" onClose={() => setPanel(null)}>
        <div className="drawer-nav">{menu()}{commandsButton()}<NavLink to="/changelog">更新记录</NavLink>
          <button className="ghost" onClick={onLogout}>退出登录</button></div>
      </Modal>}
      {panel === "commands" && <Modal title="快速跳转" onClose={() => setPanel(null)}>
        <form className="stack" onSubmit={event => { event.preventDefault(); const first = commands[0]; if (first) { setPanel(null); navigate(first[0]); } }}>
          <label htmlFor="command-query">查找页面<input type="search" id="command-query" data-initial-focus value={query} onChange={event => setQuery(event.target.value)} /></label>
          <nav aria-label="匹配页面" className="command-links">{commands.map(([path, label]) =>
            <NavLink key={path} to={path} onClick={() => setPanel(null)}>{label}</NavLink>)}</nav>
          {!commands.length && <p className="muted">没有匹配的页面</p>}
        </form>
      </Modal>}
    </div>
  </TaskProvider>;
}

export default function App() {
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);
  const [currentUser, setCurrentUser] = useState<CurrentUserInfo | null>(null);
  const [authError, setAuthError] = useState("");
  const navigate = useNavigate();

  function refreshMe() {
    let cancelled = false;
    void api<{ user?: CurrentUserInfo; instance?: { timezone?: string } }>("/api/v1/auth/me")
      .then(result => {
        if (cancelled) return;
        setInstanceTimeZone(result.instance?.timezone);
        setCurrentUser(result.user ?? null);
        setAuthenticated(true);
        setAuthError("");
      })
      .catch(reason => {
        if (cancelled) return;
        if (reason instanceof ApiError && reason.status === 401) {
          setCurrentUser(null);
          setAuthenticated(false);
          return;
        }
        setAuthError(reason instanceof ApiError
          ? `服务器异常（${reason.status}）：${reason.message}`
          : "无法连接服务器，请检查网络、反向代理和服务状态");
      });
    return () => { cancelled = true; };
  }

  useEffect(() => refreshMe(), []);

  async function logout() {
    await api("/api/v1/auth/logout", { method: "POST" });
    setCurrentUser(null);
    setAuthenticated(false);
    navigate("/");
  }

  if (authError) return <main className="auth-page"><section className="auth-card">
    <ErrorBanner message={authError} />
    <button onClick={() => window.location.reload()}>重新连接</button>
  </section></main>;
  if (authenticated === null) return <Loading />;
  if (!authenticated) return <AuthScreen onAuthenticated={() => { refreshMe(); }} />;

  return <Shell currentUser={currentUser} onLogout={() => void logout()}>
    <Suspense fallback={<Loading />}>
      <Routes>
        <Route path="/" element={<Dashboard />} />
        <Route path="/conversations" element={<Conversations />} />
        <Route path="/search" element={<ArchiveSearch />} />
        <Route path="/recapture" element={<RecapturePage />} />
        <Route path="/conversations/:id" element={<ConversationDetail />} />
        <Route path="/activity" element={<ActivityPage />} />
        <Route path="/projects" element={<Projects />} />
        <Route path="/tags" element={<Tags />} />
        <Route path="/classification" element={<Navigate to="/projects" replace />} />
        <Route path="/reports" element={<Reports />} />
        <Route path="/reports/:id" element={<ReportDetail />} />
        <Route path="/imports" element={<Imports canCleanup={currentUser?.role === "admin"} />} />
        <Route path="/devices" element={<Devices />} />
        <Route path="/users" element={currentUser?.role === "admin" ? <Users /> : <Navigate to="/" replace />} />
        <Route path="/logs" element={currentUser?.role === "admin" ? <Logs /> : <Navigate to="/" replace />} />
        <Route path="/trash" element={<Trash />} />
        <Route path="/settings" element={currentUser?.role === "admin" ? <Settings /> : <Navigate to="/" replace />} />
        <Route path="/changelog" element={<ChangelogPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Suspense>
  </Shell>;
}
