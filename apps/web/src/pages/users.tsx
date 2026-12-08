import { FormEvent, useState } from "react";
import { api, jsonBody } from "../api.js";
import { useDialogs } from "../dialogs.js";
import { ErrorBanner, Loading, PageHeader, formatTaskTime, useLoad } from "../shared-ui.js";

interface ManagedUser {
  id: string;
  username: string;
  displayName: string | null;
  role: "admin" | "member";
  disabledAt: string | null;
  createdAt: string;
  deviceCount: number;
  conversationCount: number;
}

interface CreatedUserResult {
  user: ManagedUser;
  secret: string;
  otpauthUrl: string;
}

export function Users() {
  const dialogs = useDialogs();
  const state = useLoad(() => api<{ items: ManagedUser[] }>("/api/v1/users").then((r) => r.items), []);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [totpProvision, setTotpProvision] = useState<{
    username: string;
    secret: string;
    otpauthUrl: string;
    mode: "create" | "reset";
  } | null>(null);
  const [resetTarget, setResetTarget] = useState<ManagedUser | null>(null);
  const [resetPassword, setResetPassword] = useState("");
  const [resetTotp, setResetTotp] = useState(true);

  async function createUser(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setError("");
    setNotice("");
    try {
      const res = await api<CreatedUserResult>("/api/v1/users", {
        method: "POST",
        ...jsonBody({
          username: String(form.get("username") ?? "").trim(),
          displayName: String(form.get("displayName") ?? "").trim() || undefined,
          password: String(form.get("password") ?? ""),
          role: String(form.get("role") ?? "member"),
        }),
      });
      setTotpProvision({
        username: res.user.username,
        secret: res.secret,
        otpauthUrl: res.otpauthUrl,
        mode: "create",
      });
      event.currentTarget.reset();
      state.reload();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  async function toggleDisabled(item: ManagedUser) {
    const nextDisabled = !item.disabledAt;
    if (
      nextDisabled &&
      !(await dialogs.confirm(
        `停用“${item.displayName || item.username}”后，其网页会话、采集设备与 MCP 只读密钥将立即失效。`,
        "停用账户",
        true,
      ))
    ) {
      return;
    }
    setError("");
    try {
      await api(`/api/v1/users/${item.id}`, {
        method: "PATCH",
        ...jsonBody({ disabled: nextDisabled }),
      });
      state.reload();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  async function toggleRole(item: ManagedUser) {
    const nextRole = item.role === "admin" ? "member" : "admin";
    setError("");
    try {
      await api(`/api/v1/users/${item.id}`, {
        method: "PATCH",
        ...jsonBody({ role: nextRole }),
      });
      state.reload();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  async function submitReset(event: FormEvent) {
    event.preventDefault();
    if (!resetTarget) return;
    setError("");
    setNotice("");
    try {
      const res = await api<{ ok: true; secret?: string; otpauthUrl?: string }>(
        `/api/v1/users/${resetTarget.id}/reset-credentials`,
        {
          method: "POST",
          ...jsonBody({
            password: resetPassword || undefined,
            resetTotp,
          }),
        },
      );
      if (res.secret && res.otpauthUrl) {
        setTotpProvision({
          username: resetTarget.username,
          secret: res.secret,
          otpauthUrl: res.otpauthUrl,
          mode: "reset",
        });
      }
      setNotice(`已重置 ${resetTarget.username} 的登录凭据。`);
      setResetTarget(null);
      setResetPassword("");
      state.reload();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  async function removeUser(item: ManagedUser) {
    if (
      !(await dialogs.confirm(
        `确定删除账户“${item.displayName || item.username}”吗？该用户归档的所有会话、项目与设备将被永久删除。`,
        "删除账户",
        true,
      ))
    ) {
      return;
    }
    setError("");
    try {
      await api(`/api/v1/users/${item.id}`, { method: "DELETE" });
      state.reload();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  return (
    <>
      <PageHeader
        title="家庭成员与用户管理"
        subtitle="为家人创建独立账户；每位成员拥有完全隔离的归档、设备、项目、报告与只读 MCP 密钥，共享全局 AI 与系统配置。"
      />
      <ErrorBanner message={error || state.error} />
      {notice && <p className="muted">{notice}</p>}

      <section className="two-column">
        <article className="panel">
          <h2>新增家庭成员</h2>
          <form className="stack compact" onSubmit={(e) => void createUser(e)}>
            <label>
              用户名（仅限字母/数字/._-）
              <input name="username" required minLength={3} maxLength={64} placeholder="family_member" />
            </label>
            <label>
              显示昵称（可选）
              <input name="displayName" maxLength={64} placeholder="爸爸 / 妈妈 / 小明" />
            </label>
            <label>
              初始密码（至少 11 位）
              <input name="password" type="password" required minLength={11} maxLength={256} />
            </label>
            <label>
              角色
              <select name="role" defaultValue="member">
                <option value="member">家庭成员（独立数据与采集/MCP）</option>
                <option value="admin">管理员（含系统设置、用户与备份）</option>
              </select>
            </label>
            <button type="submit">创建账户并生成 TOTP</button>
          </form>

          {totpProvision && (
            <div className="pair-code" role="status" style={{ textAlign: "left", marginTop: 12 }}>
              <strong>
                {totpProvision.mode === "create"
                  ? `账户 ${totpProvision.username} 已创建（请让对方绑定 TOTP 验证器）`
                  : `已为 ${totpProvision.username} 重新生成 TOTP 密钥`}
              </strong>
              <div style={{ marginTop: 6 }}>
                <small>TOTP Secret：</small>
                <code>{totpProvision.secret}</code>
              </div>
              <div style={{ marginTop: 6 }}>
                <small>otpauth URI（可导入验证器 App）：</small>
                <pre style={{ whiteSpace: "pre-wrap", fontSize: 12 }}>{totpProvision.otpauthUrl}</pre>
              </div>
            </div>
          )}
        </article>

        <article className="panel">
          <h2>已注册账户</h2>
          {state.loading ? (
            <Loading />
          ) : state.data?.length ? (
            state.data.map((item) => (
              <div className="device-row" key={item.id}>
                <div>
                  <strong>
                    {item.displayName || item.username}{" "}
                    <span className={`pill ${item.role === "admin" ? "complete" : "partial"}`}>
                      {item.role === "admin" ? "管理员" : "家庭成员"}
                    </span>
                    {item.disabledAt && <span className="pill failed">已停用</span>}
                  </strong>
                  <span>
                    @{item.username} · {item.deviceCount} 台活跃设备 · {item.conversationCount} 个归档会话
                  </span>
                  <small>创建于 {formatTaskTime(item.createdAt)}</small>
                </div>
                <div className="button-group">
                  <button className="secondary small" type="button" onClick={() => void toggleRole(item)}>
                    {item.role === "admin" ? "设为成员" : "设为管理员"}
                  </button>
                  <button className="secondary small" type="button" onClick={() => setResetTarget(item)}>
                    重置凭据
                  </button>
                  <button className="secondary small" type="button" onClick={() => void toggleDisabled(item)}>
                    {item.disabledAt ? "启用" : "停用"}
                  </button>
                  <button className="danger small" type="button" onClick={() => void removeUser(item)}>
                    删除
                  </button>
                </div>
              </div>
            ))
          ) : (
            <p className="muted">暂无用户</p>
          )}
        </article>
      </section>

      {resetTarget && (
        <section className="panel" style={{ marginTop: 16 }}>
          <h2>重置登录凭据：{resetTarget.displayName || resetTarget.username}</h2>
          <form className="stack compact" onSubmit={(e) => void submitReset(e)}>
            <label>
              新密码（留空则保持原密码，至少 11 位）
              <input
                type="password"
                minLength={11}
                maxLength={256}
                value={resetPassword}
                onChange={(e) => setResetPassword(e.target.value)}
              />
            </label>
            <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <input
                type="checkbox"
                checked={resetTotp}
                onChange={(e) => setResetTotp(e.target.checked)}
              />
              <span>同时重新生成 TOTP 密钥</span>
            </label>
            <div className="button-group">
              <button type="submit">确认重置</button>
              <button className="secondary" type="button" onClick={() => setResetTarget(null)}>
                取消
              </button>
            </div>
          </form>
        </section>
      )}
    </>
  );
}
