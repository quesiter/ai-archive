# 知言归藏 ChatArchive Windows 本地同步代理

> 更新日期：2026-12-30，发布包和同步内核 `V2.9.1`。Codex/Claude Code 支持真实来源工作目录采集及历史目录元数据补传。代理只读扫描本地 OpenClaw、Codex、Claude Code 会话并通过设备 Token 上传；不会读取模型密钥、Cookie 或 credential 文件。

| 文档属性 | 内容 |
| --- | --- |
| 文档类型 | Windows 客户端安装与运行手册 |
| 配置项标识 | `DOC-WIN-AGENT-V2.3` |
| 状态 | 发布基线 |

## 1. 首次使用

从更名前的版本切换时，用原版启动器卸载旧计划任务，保留配置备份。ChatArchive 使用新的配置和进度目录，需要重新配对并核对自定义采集目录。下文的升级和重配说明适用于已使用 ChatArchive 的设备。

1. 安装 Node.js 22 或 24 LTS，确认 `node` 在 `PATH` 中。
2. 解压 `chatarchive-windows-sync-V2.9.1.zip` 到固定目录，例如 `%LOCALAPPDATA%\ChatArchive\Sync`。
3. 在 Web“设备”页创建“本地同步代理”配对码。
4. 双击 `sync-local-windows.bat`，输入配对码。
5. 默认先执行近期安全重建，再安装并启动当前用户的隐藏计划任务。

配对配置和增量状态默认写入：

```text
%USERPROFILE%\.config\chatarchive\local-sync.json
%USERPROFILE%\.config\chatarchive\local-sync-state.json
```

程序使用临时文件加原子 rename 保存，并尝试把目录/文件权限设置为 0700/0600。设备 Token 在配置内，请不要发送或纳入云盘公开分享。

## 2. 后台任务与日志

安装后创建当前用户计划任务 `ChatArchive Local Sync`，登录后隐藏运行。日志目录：

```text
%LOCALAPPDATA%\ChatArchive\Sync\Logs
```

常用命令：

```bat
sync-local-windows.bat install
sync-local-windows.bat uninstall
sync-local-windows.bat run
sync-local-windows.bat pair
sync-local-windows.bat rebuild-only
sync-local-windows.bat watch-only
sync-local-windows.bat full-rebuild
```

- `install`：安装/更新隐藏后台任务。
- `uninstall`：移除后台任务，不删除配对配置和状态。
- `run`：在当前终端扫描近期记录并持续监听；无需创建计划任务，关闭终端后停止。别名为 `foreground`。
- `pair`：使用新的“本地同步代理”配对码重新配对。保留原有采集目录、自定义配置和同步进度，并启动已有后台任务。Chrome 扩展配对码不能用于本代理。别名为 `re-pair`。
- `rebuild-only`：按安全窗口扫描一次后退出；`once` 是同义命令。
- `watch-only`：跳过启动扫描，只监听后续变化。
- `full-rebuild`：显式包含全部历史和大文件，可能产生较高 CPU、磁盘、网络和模型归类负载。

移动目录时必须复制整个解压文件夹。源码入口和便携包入口均只负责调用同一个 `sync-local-windows-core.ps1`，配对、安全窗口、危险操作确认和安装逻辑不会维护两份；打包 agent/后台脚本仍需与入口同目录，单独复制 `.bat` 不能工作。

若安装时报 `Register-ScheduledTask: Access is denied` / `0x80070005`，表示当前账户无法创建或更新后台任务。原因可能是同名任务属于其他账户或公司策略限制，需由管理员核实。当前账户可以使用 `sync-local-windows.bat run` 手动前台同步；这不会建立登录自启动，也不会修改系统权限。公司明确禁止运行同步软件时应先联系 IT。

### 后台自动更新

安装带发布公钥的 Windows 安装包并启用后台任务后，采集器会通过已配对的 HTTPS 归档服务检查更新。默认约每 15 分钟在同步结束时检查一次，电脑离线时会在恢复同步后继续检查。验证版本、发布签名和文件完整性后，后台任务切换采集程序并继续使用已有配对、采集目录和同步进度。新版启动失败时会恢复上一版，保留失败记录供排查。

已经安装旧版的电脑需要先安装一次支持自动更新的版本。自动更新覆盖 Windows 后台采集的程序本体。发布方在服务端批准更新后，符合条件的电脑自动接收。

## 3. 默认安全限制

Windows 包装脚本默认：

| 限制 | 默认值 |
| --- | --- |
| 最近历史 | 14 天 |
| 文件数 | 60 |
| 单文件 | 50 MiB |
| 单会话消息 | 12,000 |
| 文件间隔 | 750 ms |

底层 CLI 自身默认最多 500 文件，但 Windows 包装器始终显式传 60，因此便携包实际以 60 为准。单个解压后的 transcript 还有 200 MiB 内部上限。文件必须是普通文件，符号链接会拒绝。

同步按 mtime/size/state 识别增量；JSONL 追加优先上传 append，改写或基线不一致时转完整快照。扫描期间的新变化会合并到下一轮，不会丢失已排队扫描。

Codex 子代理依据原始 `session_meta` 中的子代理来源及父会话 ID 归组，各自的消息、Revision 和独立 ID 完整保留。V2.3.3 统一主列表、项目时间线、首页/项目会话数与待归类入口；普通任务和用户主动 fork 不会因为标题、目录相同而被合并。

升级服务端和代理到 V2.3.3 或以后版本后，运行一次 `sync-local-windows.bat rebuild-only`，或等待后台下一次扫描。代理会额外只读扫描 Codex `sessions`、`archived_sessions` 下全部 JSONL 的初始 `session_meta` 头部，通过设备认证接口为已有归档补齐关系。这一步不受上表的正文年龄、文件数量和大小窗口限制，不需要扩大窗口、执行 full-rebuild 或删除配置/状态。它不会上传历史正文、创建未归档会话或复活已删除记录；正文归档继续使用原安全限制。

成功日志包含 `Codex history lineage: checked ... files without age/size/count limits` 和 updated/unchanged/not archived 计数。全历史扫描与上传成功后才记录完成标记；遇到冲突、无有效初始头部或上传失败时保留未完成状态，检查日志后在后续扫描重试。只升级服务端不能读取客户端磁盘上的历史父 ID，所有保存 Codex 历史的设备均需升级代理。

### 3.1 V2.5.3 来源工作目录补传

先升级服务端，再更新代理并运行 `sync-local-windows.bat rebuild-only`，或等待后台下一次扫描。代理从 Codex `session_meta.cwd`、Claude Code `record.cwd` 读取完整来源目录，正常快照与 append 都可携带 `workingDirectory`；不根据标题、聊天提及路径或工具参数猜测目录。

历史补传额外扫描 Codex `sessions`、`archived_sessions` 和已配置 Claude Code 目录下的全部受支持 JSONL，按每批最多500条通过 `/api/v1/captures/working-directories` 上传原生目录元数据。该扫描不受正文年龄、数量、大小窗口限制，不上传历史正文，不创建未归档会话、不恢复回收站记录；只补空目录，已有不同非空目录拒绝覆盖。无需删除配置/状态或执行 full-rebuild；新增采集目录会再次触发补传。

每台保存历史日志的设备均需升级。原始文件没有 cwd 时保持未知，项目合并推荐继续使用原有材料；明确不同来源目录的项目不会因相似名称或 AI 建议而被推荐合并。目录相同只影响项目推荐，不会把独立 Session 的正文拼成一条。

## 4. 默认路径

| 内容 | 路径 |
| --- | --- |
| 服务端 | 新配对默认使用 `https://chatarchive.gyee.tech:18447`，升级沿用原配置 |
| Codex | `%USERPROFILE%\.codex` |
| OpenClaw | `%USERPROFILE%\.openclaw` |
| Claude Code | `%USERPROFILE%\.claude\projects`。设置了 `CLAUDE_CONFIG_DIR` 时，首次配对使用该目录下的 `projects`。 |
| 配置 | `%USERPROFILE%\.config\chatarchive\local-sync.json` |
| 状态 | 同目录 `local-sync-state.json` |
| 状态页 | 同目录 `sync-status.html`，运行或单次扫描后生成，可在本机浏览器查看最近检查、成功同步及跳过文件数 |
| 待合并的进度 | 同目录 `local-sync-state.json.changes`。备份同步进度时请一并复制该目录和状态文件。 |

监听补扫周期写在配置中，默认 60 秒，允许 15–3600 秒；包装器没有独立 UI 修改它。

首次配对会记住 Claude Code 的会话目录，之后安装 Claude Code 也能采集。升级时运行 `sync-local-windows.bat` 即可补齐旧配置里缺少的目录。安装程序会启动新目录中的代理，核对实际运行的进程，再显示成功。已有的自定义目录和各来源的同步进度会保留。

会话列表按平台选择 Claude Code 可以查看主会话。原生 `subagents/agent-*.jsonl` 中的会话会显示在所属主会话下。

## 5. 环境变量覆盖

在同一个 cmd 窗口设置后运行脚本：

```bat
set CHATARCHIVE_SERVER=https://chatarchive.example.com:18443
set CHATARCHIVE_CODEX_ROOT=D:\path\to\.codex
set CHATARCHIVE_OPENCLAW_ROOT=D:\path\to\.openclaw
set CHATARCHIVE_CLAUDE_CODE_ROOT=D:\path\to\.claude
set CHATARCHIVE_SYNC_CONFIG=D:\private\local-sync.json
sync-local-windows.bat rebuild-only
```

安全窗口可用以下变量调整：

```bat
set CHATARCHIVE_SAFE_RECENT_DAYS=30
set CHATARCHIVE_SAFE_MAX_FILES=100
set CHATARCHIVE_SAFE_MAX_FILE_MB=50
set CHATARCHIVE_SAFE_MAX_MESSAGES=12000
set CHATARCHIVE_SYNC_DELAY_MS=750
```

非本机服务器必须 HTTPS；只有 `localhost`、`127.0.0.1`、`::1` 可使用 HTTP。局域网 IP 的明文 HTTP 会被拒绝。

## 6. 重新配对与状态重建

设备在 Web 被撤销后，代理把401识别为`AUTH_REVOKED`并停止网络重试；撤销不能恢复。停止计划任务后删除配置，再运行脚本领取新 Token：

```powershell
& .\sync-local-windows.bat uninstall
Remove-Item -LiteralPath "$env:USERPROFILE\.config\chatarchive\local-sync.json"
& .\sync-local-windows.bat
```

通常升级代理不需要删除配置。若需要重新扫描文件但保留设备 Token，可先备份后删除 `local-sync-state.json` 以及同目录的 `local-sync-state.json.changes`，或直接使用底层 CLI 的 `--reset-state`；这会增加重新上传量，但服务端 snapshotHash 仍做幂等。

## 7. 排错

- `node` 找不到或版本为奇数 Current：安装 Node.js 22/24 LTS 并打开新终端。
- 配对失败：确认配对码未过期、kind 匹配、服务地址正确、系统时间正常。
- 计划任务未运行：查看任务计划程序和日志目录，重新执行 `install`。
- 某文件被跳过：检查 14 天/60 文件/50 MiB/12,000 消息限制；只在确认负载后用 full-rebuild。
- 会话缺后续答案：先升级代理并运行 `rebuild-only`；不要删除服务端旧 Revision。
- 401：设备撤销或 Token/服务器不匹配，重新配对。
- 409 incremental base mismatch：代理应自动回退完整快照；持续出现时检查状态文件和服务日志。
- 网络/5xx：代理从5秒指数退避，最高15分钟、最多6次；429遵循`Retry-After`；其他验证类4xx不无限重试。
- Web设备状态长期不更新：检查heartbeat请求；正常时会回传V2.4.2、Windows、最近扫描/成功同步/错误和跟踪/跳过文件数。

发布包由仓库根目录 `pnpm package:windows-sync` 生成，默认输出 `release/chatarchive-windows-sync-V2.9.1.zip`，并复用同一core脚本。

## Grok Build CLI 与 Desktop 采集

新版启动器会在启动时探测 `~/.grok`（Windows 为 `%USERPROFILE%\.grok`），也支持 `GROK_HOME` 或 `CHATARCHIVE_GROK_BUILD_ROOT` 指定 Grok 根目录；重启后台同步即可让现有配对配置生效，无需重新配对。Windows 前台和计划任务、macOS 前台和 LaunchAgent 均支持该目录。

直接使用底层 CLI 时，在配置文件添加 `grokBuildRoots` 数组，元素为 Grok 根目录（包含 `sessions` 子目录），或在首次配对时附加 `--with-grok-build` / `--grok-build-root 路径`。多个目录可以配置在同一数组中。

采集源为 `sessions/<编码项目目录>/<会话ID>/updates.jsonl`。CLI 与使用相同 Grok runtime 的 Grok Build Desktop 共用 `grok_build` 来源和会话ID，同一会话不会因界面不同重复归档。支持文本流拼接、思考文本、工具状态及显示日志中的回退标记；流式尾部变化会重组快照，避免把单个 token chunk 当成独立消息。损坏或不支持的事件会标记为部分采集。

代理不读取 `auth.json`，不采集 `chat_history.jsonl` 中的系统上下文或加密思考内容，不把上下文大小当成实际 Token 用量。工具只保存简短状态及最多 600 字符可读输出；原始工具输入不入库。仅写入私有格式而没有 Grok ACP 日志的第三方桌面客户端不在此适配范围内。

格式依据：[Grok 官方会话管理](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/17-sessions.md)；Desktop 采用相同 ACP runtime 的示例：[Grok Build Desktop](https://github.com/phuryn/grok-build-vscode/blob/main/docs/desktop.md)。

## Google Antigravity 采集

V2.5.8 增加 `antigravity` 来源。已配对的同步代理启动时自动探测 `~/.gemini/antigravity`（Windows 为 `%USERPROFILE%\.gemini\antigravity`），安装 Antigravity 后重启同步即可，无需重新配对。自定义目录可用 `CHATARCHIVE_ANTIGRAVITY_ROOT`、配置中的 `antigravityRoots` 数组，或配对参数 `--antigravity-root 路径` / `--with-antigravity` 指定。显式设置 `antigravityRoots: []` 可关闭默认探测，环境变量仍作为显式附加来源。

当前适配并实测 Antigravity 2.35.2 的 `conversations/<会话ID>.db`。代理把数据库及 WAL 复制到私有临时目录、核对复制前后的文件状态，再以只读连接解析；处理完立即清理副本。不会打开应用原库的可写 SQLite 连接。监听 `.db`、`-wal`、`-journal` 和会话标题索引，支持运行中回复改写及标题更改；使用步骤 ID 与正文哈希保持幂等。

采集用户与助手文本、可见思考、工具状态/有限摘要和可见系统消息，保留会话标题、消息时间、父会话和单一可确认工作目录。图片、附件、上下文引用及未知记录不推测正文，并标记部分归档；旧版 `.pb` 文件暂不支持。不会采集凭据文件、模型配置、二进制媒体、签名、原始思考或隐藏上下文。文件大小与消息数仍受安全扫描参数约束，数据库连同 WAL 的读取上限为 200 MiB。

Antigravity 采集需要 **Node.js 22.13+ 或 24 LTS**（内置 SQLite）以及 **V2.5.8 服务端**；应先更新归档服务，再重启本机采集器。其他来源沿用原有读取方式。

## Codex 文件和图片

首次运行新版时，代理会复查过去六个月内本机已同步且仍可读取的 Codex 会话。检查从最近的会话开始，不受日常 14 天和文件数量限制。后续只读新记录，并有限次重试未完成的附件。补采不需要重置正文进度。使用 `--skip-initial-scan` 时只处理之后发生变化的会话。

代理从助手正文中的 Markdown 链接、图片引用和用户明确附带的文件头读取工作目录内的文件。用户明确附带的 Codex 剪贴板图片还可按唯一文件名从本机临时目录取回。支持 Markdown、HTML、图片、Office、PDF、CSV、JSON、日志、补丁、脚本、压缩包、安装包、音频、字幕和模型图纸等格式。支持标记为输出的文件引用和属于同一会话的 Codex 可视化目录。按文件名和常见容器文件头排除视频，不展开压缩包。消息本身含有的 PNG、JPEG、GIF、WebP、AVIF、BMP 图片也会上传。文件最多 512 MiB，超过 32 MiB 时每片 4 MiB。内嵌图片上限 32 MiB。升级后自动补查最近六个月新增格式。服务器按 SHA-256 复用内容，文件内容不做文本脱敏。不会递归查找目录、下载外网资源、追踪链接文件或采集工具截图。缺失、越界、过大或未能对应消息的原件会跳过。

如需关闭自动附件采集，在本机配对配置 JSON 中设置 `"codexAttachments": false` 并重启代理。已保存的文件可以在消息下或“会话附件”里下载。服务器“日志”中可查看批次核验、跳过和待重试数量。

### 根据已归藏的路径补采

当本地会话记录已清理时，Windows 签名更新端可以用本机 Codex 线程索引核对历史路径。只处理操作员签署、绑定本设备、在有效期内的清单。按原会话目录检查，跳过目录外文件、链接、失效引用和未能确认的会话。不会搜索其他磁盘或按名称猜测文件。保存的是采集时可读的文件，晚于原消息的修改时间会在附件区标明。

操作员从受权账号近六个月的 Codex 原设备消息只读导出 JSONL，每行含 device、sessionId、revisionId、conversationId、message、role、created、fingerprint、text，分别使用原设备、会话、修订和消息标识及来源时间。经核对后运行 `pnpm --filter @chatarchive/local-sync exec tsx ../../scripts/prepare-codex-review.mts <输入> <输出目录> <设备UUID...>`。未配置签名私钥时仅预检。配置发布签名私钥环境变量后生成每台设备独立的两天有效清单，只含关联标识、时间、摘要与明确路径。放入只读映射的 `WINDOWS_SYNC_UPDATE_DIR`，检查设备日志中的“Codex 历史路径”。完成后清理导出和清单。关闭附件采集同时关闭历史路径复查。

## 按清单补传 ChatGPT 附件

运行 `chatarchive-sync upload-attachments --manifest ./manifest.json --dry-run` 只在本地核对文件。使用已配对的设备去掉 `--dry-run` 后会逐个补传，收到服务器校验回执才计入成功。遇到失败停止，可重新运行并复用已成功的文件。

清单为 JSON 数组，每项包含 id（ChatGPT 会话 UUID）、conversationId（归藏会话 UUID）、filename、path（清单所在目录内的相对路径）、bytes、sha256（小写十六进制），有确切消息标识时可附 messageKey。单件最大 512 MiB，视频不归档。未列入清单的文件不会上传。
