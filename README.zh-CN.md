[English](README.en.md) | [日本語](docs/i18n/README.ja.md) | [한국어](README.md) | **简体中文** | [繁體中文](README.zh-TW.md)

# Gemination — Gemini Web → 本地 PC MCP 连接器

`gemination` 是一个本地 MCP 服务器。通过 [gemini.google.com](https://gemini.google.com) 官方的 **MCP 连接器（Custom Connector）**，你可以从网页对话窗口控制本地 PC（**macOS · Windows · Linux**）上的文件、搜索、Git、Shell 命令和后台进程。

- **跨平台原生支持（macOS · Windows · Linux）**：同一份代码支持 macOS 的 Finder／`.command`、Windows 的 PowerShell／`winget`／`.bat`／启动项，以及 Linux 的 `zenity`／`kdialog`／`systemd --user`／`start-ui.sh`。
- **遵循官方协议**：内置无状态 **Streamable HTTP**（`/mcp`）＋ **OAuth 2.1**（RFC 9728 Protected Resource Metadata、RFC 8414 Authorization Server Metadata、RFC 7591 Dynamic Client Registration、PKCE `S256`、RFC 8707 Resource Indicators）。
- **内置通道方式选择界面**：启动时可选择 **Tailscale Funnel（无需自有域名、免费固定 HTTPS）**、**Cloudflare Quick Tunnel（立即获得临时 HTTPS）** 或 **自有 HTTPS 地址（自有域名／Named Tunnel）**。
- **双端口本地安全边界**：对外通道接入的 MCP 端口（`3847`）与仅限本地的 Studio 管理界面端口（`3848`）分离，并提供工作区隔离（阻断悬空符号链接）、敏感路径阻断（含各 OS 的凭据／钥匙串／浏览器配置文件）、一次性本地所有者批准 PIN（`scrypt` 哈希）、Secret Shield 与 JSONL 审计日志。
- **四种语言的 Studio 界面**：韩文、英文、繁体中文、简体中文，可在顶栏切换，并记录在 `localStorage`。

---

## 重要说明：韩国地区的 `gemini.google.com` 自定义应用（Custom Apps）限制与解决方式

按 Google 目前政策，**`gemini.google.com` 网页对话的「自定义应用（Custom Apps／自定义连接器）」功能仅限美国（US）地区、英文设置、年满 18 岁的个人 Google 账号**，因此在韩国地区／韩文账号可能看不到菜单，或菜单处于停用状态。

Gemination 为韩国地区提供两种连接方式。

1. **韩国地区即时集成 — `stdio` MCP ＋ 一键客户端注册（`bun run connect`）**：
   - 无需公网 HTTPS 通道（Tailscale／Cloudflare），也无需网页「自定义应用」设置，即可直接连接本地 **Gemini CLI（`@google/gemini-cli`）**、**Claude Desktop**、**Cursor**、**Oh My Pi（omp）**、VS Code／Antigravity 等。
   - 尤其是 Google 官方的 **Gemini CLI**，使用**韩国个人 Google 账号登录**即可不受地区限制，立即使用 15 个本地 MCP 工具。
   ```sh
   npm install -g @google/gemini-cli   # （若尚未安装）
   bun run connect gemini-cli           # 自动写入 ~/.gemini/settings.json（也可在 Studio UI 一键完成）
   gemini                               # 用个人 Google 账号登录后输入 /mcp 确认连接
   ```
2. **韩国 `gemini.google.com` 普通网页对话用的 Context Pack ＋ Developer Mode**：
   - 在 Gemination Studio UI 的**任务提示启动器**中开启「自动附加文件树 ＋ Git diff」，应用 Secret Shield 的内容会连同提示一起复制到剪贴板，可直接粘贴到韩国的 `gemini.google.com` 对话窗口。
   - 美国／英文账号或可访问 Developer Mode 的账号，也可通过 HTTPS 通道（`Tailscale Funnel`／`Cloudflare Quick Tunnel`）配合 [gemini.google.com/devmode](https://gemini.google.com/devmode) 使用官方 Streamable HTTP ＋ OAuth 2.1 连接器。

---

## 安装与快速开始（macOS · Windows · Linux）

需求：[Bun](https://bun.sh) 1.4+（**macOS · Windows · Linux** 均支持）

```sh
git clone https://github.com/remorser58/gemination.git
cd gemination
bun install --frozen-lockfile
```

按你要用的通道，只需准备**下列其中一种**（两者都不需要自有域名）：
- **想要固定地址（推荐）**：[Tailscale](https://tailscale.com)
  - macOS：`brew install --cask tailscale` 或 App Store
  - Windows：`winget install Tailscale.Tailscale`
  - Linux：`curl -fsSL https://tailscale.com/install.sh | sh`
- **想不注册、不设置就直接试用**：`cloudflared`
  - macOS：`brew install cloudflared`
  - Windows：`winget install Cloudflare.cloudflared`
  - Linux：包管理器，或 `github.com/cloudflare/cloudflared/releases`

### 方式 A · 用 Gemination Studio GUI 开始（推荐）

在资源管理器／Finder 中双击对应 OS 的启动文件，或在终端运行 `bun run gui`：

- **macOS**：在 Finder 中双击 **[Start-Gemination-UI.command](Start-Gemination-UI.command)**（或 `./start-ui.sh`）
- **Windows**：在资源管理器中双击 **[Start-Gemination-UI.bat](Start-Gemination-UI.bat)**
- **Linux**：`./start-ui.sh` 或 `bun run gui`

```sh
bun run gui
```

- **首次启动自动准备**：启动脚本会在未安装 Bun 时引导安装（`brew`／官方脚本／PowerShell `irm bun.sh/install.ps1 | iex`），并在首次运行时自动处理 `bun install`、默认工作文件夹与 PIN 签发。（若先前已保存 Tailscale Funnel 或固定地址，重新打开 GUI 时会自动重连。）
- **专用浏览器配置文件登录**：在 Studio 的「连接与登录」界面按下**用专用浏览器打开 Gemini**，即可用所选的 Chromium 系列浏览器登录。通道请使用专用配置文件，不要使用日常浏览器。
- **UI 内一键控制通道**：可直接在 UI 内选择并开关 Tailscale Funnel／Quick Tunnel（含需重新注册的提醒）／直接输入地址。
- **工作区浏览与安全控制**：OS 原生文件夹选择器（macOS Finder／Windows 资源管理器／Linux zenity·kdialog）、文件与 Git diff 查看（应用 Secret Shield）、实时工具审计日志，以及紧急令牌吊销，全部集中在同一界面。

### 方式 B · 直接用终端 CLI 开始

- **macOS**：双击 **[Start-Gemination.command](Start-Gemination.command)** 或运行 `./start.sh`
- **Windows**：双击 **[Start-Gemination.bat](Start-Gemination.bat)** 或运行 `bun run up`
- **Linux**：`./start.sh` 或 `bun run up`

```sh
./start.sh    # macOS/Linux · 或 bun run up（含 Windows 的全 OS 通用）
```

运行后会先出现**通道方式选择窗口**：

```text
  [1] Tailscale Funnel（推荐 · 免费固定 HTTPS · 无需自有域名）
  [2] Cloudflare Quick Tunnel（临时 HTTPS · 无需账号／域名）
      - 注意：服务器重启后地址每次都会改变，
        因此每次重启都要重新注册 gemini.google.com 连接器。
  [3] 自行输入 HTTPS 地址（自有域名／Cloudflare Named Tunnel）
  [4] 仅限本地（127.0.0.1 · 不使用公网通道／测试用）
```

选择后会依次完成依赖检查、自动设置默认工作区根目录（`~/Projects` 等）、签发 **Approval Code（`XXXX-XXXX-XXXX`）**、启动 HTTPS 通道，并**自动将 `Gemini MCP URL` 复制到剪贴板**。

---

## 通道方式对比（真的需要域名吗？）

| 选项 | 自有域名 | 需要账号 | 重启后地址是否保持 | 特点 |
| --- | --- | --- | --- | --- |
| **1. Tailscale Funnel（推荐）** | **不需要**（免费 `*.ts.net`） | Tailscale 账号 | **保持（固定）** | 只需向 Gemini 注册一次，重启后依然可用 |
| **2. Cloudflare Quick Tunnel** | **不需要**（`*.trycloudflare.com`） | **不需要** | **会改变（需重新注册）** | 安装后 5 秒内即可测试，但每次重启都要重新注册 Gemini 连接器 |
| **3. 自行输入 HTTPS 地址** | 自有域名或自建服务器 | 可选 | **保持（固定）** | 可连接 Cloudflare Named Tunnel／Caddy／Nginx 等 |

> **重要（使用 Cloudflare Quick Tunnel 时）**
> Cloudflare Quick Tunnel（`https://<random>.trycloudflare.com`）是一次性通道，**服务器重启后地址每次都会改变。**
> 因此每次重启都要在 `gemini.google.com` 重新注册连接器。若不想反复重新注册，请使用 **[1] Tailscale Funnel**。

---

新生成的批准码支持韩文两套式键盘、全角字符及省略连字符。已有批准码与自定义 PIN 沿用原有输入规则。若 Studio 提示缺少账号轮换组件，请安装 Rust 和 Cargo，再运行 `bun run core:build`。

## Tailscale Funnel 首次一次性设置（无需自有域名 · 美国／英文账号或 Developer Mode 适用）

可用 `TAILSCALE_BIN` 指定 CLI 可执行文件，用 `TS_SOCKET` 指定自定义的 tailscaled 套接字路径。状态查询与 Funnel 会使用同一个套接字。

连接后若 `tailscaled` 重启，Gemination 会在原地址和端口自动重新打开 Funnel。恢复期间 Studio 会显示正在启动。停止隧道或切换模式会取消重试，且只关闭 Gemination 启动的连接。

若已安装并登录 Tailscale，即可在无需自有域名的情况下获得免费的固定 HTTPS 地址（`https://<设备>.<tailnet>.ts.net`）。

1. 在使用的 OS（macOS／Windows／Linux）上安装并登录 Tailscale。
2. 在 [Tailscale Admin Console → DNS](https://login.tailscale.com/admin/dns) 确认 **MagicDNS** 与 **HTTPS Certificates** 已启用。
3. 在 `./start.sh` 或 Studio GUI 中选择 **Tailscale Funnel**。
   - 若账号尚未开启 Funnel 权限，会显示启用链接（`https://login.tailscale.com/...`）。在浏览器打开一次并点击 **Enable Funnel**，连接就会自动继续。

---

## `gemini.google.com` 连接方式

1. 登录 [gemini.google.com](https://gemini.google.com)。*（Google Workspace／学校账号可能因管理员政策停用自定义连接器；个人 Google 账号可正常工作。）*
2. 在左侧菜单依次点击 **Customize（自定义）** → **Connectors（连接器）** → **+ Custom**。
3. 在 **MCP Server URL** 输入终端或 Studio UI 显示的 `https://.../mcp` 地址。
4. **Client ID／Client Secret** 字段**留空**（会通过 Dynamic Client Registration 自动注册）。
5. **Next** → 同意风险说明后点击 **Connect** → 在 Google 账号关联界面点击 **Agree and continue**。
6. 本地 `gemination` 批准界面打开后，输入已签发的 **Local Owner Approval Code（`XXXX-XXXX-XXXX`）**，再点击 **Approve Connection**。
7. 之后即可在 Gemini 对话中，通过 `@` 连接器或普通提示词，指示它查询／修改本地文件并执行命令。

---

## 提供的便利功能

- **启动时的通道与文件夹选择窗口（`./start.sh`／`Start-Gemination.command`／`Start-Gemination.bat`）**：
  - 可选 `[1] Tailscale Funnel（推荐）`、`[2] Cloudflare Quick Tunnel`、`[3] 自行输入 HTTPS 地址`、`[4] 仅限本地`
  - 在 `[s]` 菜单中可一步设置 **OS 原生文件夹选择弹窗**（macOS Finder／Windows 资源管理器／Linux zenity·kdialog）与**安全模式（只读）／开发模式**预设
  - 未安装 `Tailscale`／`cloudflared` 时，会建议通过 OS 包管理器（`brew`／`winget`）自动安装，并自动用浏览器打开 Tailscale Funnel 首次启用链接
- **独立端口的仅限本地 Studio UI（`http://127.0.0.1:3848/`）**：
  - 在与 MCP 端口（`3847`）分离、仅限 loopback 的端口（`port + 1`，默认 `3848`）上运行，确保公网通道与反向代理绝对无法触及（以 `Host`、代理头、`Sec-Fetch-Site`、CSRF token 多重校验）
  - MCP URL 一键复制、重新签发一次性批准 PIN、新增／删除允许文件夹、写入／Shell／机密遮蔽实时切换、查看最近工具审计日志、**一键紧急吊销令牌（Revoke All）**
  - **连接状态与待完成动作**：按「未连接 → 等待批准（已签发 PIN）→ 已签发令牌·等待工具调用 → 已连接（客户端·时间）」顺序显示，被拒绝或未响应的批准显示为「批准被拒绝·已取消」。`待完成动作` 列表会按文件夹、写入权限、连接器、对话设置中仍缺的步骤引导。连接记录只保存在内存，重启后会在下次工具调用成功时再次显示 `已连接`。
  - **接续上次工作**：按配置文件记住最后批准的文件夹与 Gemini 对话地址于 `<配置文件夹>/studio-state.json`。启动器会打开该对话并复制提示；若无法写入剪贴板，会改以可选择的文本框显示。对话地址可保存、替换、删除，或改为新对话。
  - **文件操作回执**：`write_file`／`edit_file` 在修改文件前，先在 `<配置文件夹>/file-receipts.jsonl` 将操作记为待处理，执行后留下回执（操作 ID、路径、变更前后 SHA-256、字节数、是否变更），并随结果一并返回。若待处理记录写入失败，就不修改文件。Studio 的最近文件面板只显示当前配置文件与批准文件夹的已完成回执。同一配置文件夹的配置文件会按顺序执行文件变更，来自其他配置文件的重试也会与先前的操作记录比对。若相同的新增／编辑请求重复发送，不会再次修改文件，而会报告 `changed: false` 并以 `duplicateOf` 指向先前的操作。若文件变更后回执写入失败，或进程中途结束，之后任何时候重发相同请求都不会再次修改文件。若文件与「未留下回执的最后一次变更」的起始内容和预期内容都不同（例如变更中途停止），则拒绝该文件的后续新增／编辑；请先查看文件并以 `write_file` 覆盖即可继续。若变更后立即检查发现文件内容与预期不同（例如 Gemination 以外的程序同时修改），则不留回执并返回错误。
- **运行中的终端快捷键**：
  - `c`（复制 MCP URL）· `p`（签发新 PIN）· `d`（打开 Studio UI）· `g`（打开 Gemini Web）· `r`（立即吊销所有令牌）· `q`／`Ctrl+C`（退出）
- **自动机密遮蔽（Secret Shield）**：
  - 在 `read_file`／`run_command`／本地预览与审计日志中，自动检测 OpenAI／Anthropic／GitHub／AWS／Google／Stripe／Slack 密钥、`gma_`／`gmr_`／`gsec_` 令牌、Bearer 头、JWT、PEM 私钥、含凭据的 URL、`API_KEY=`／`PASSWORD=`／`PIN=` 设置值，替换为 `[... hidden]` 后才发送与记录（可用 `--no-secret-shield` 或在 UI 中关闭）。
- **稳定性与各 OS 的原生常驻**：
  - **公网 HTTPS 自检**：通道启动后立即自动确认外部 HTTPS 是否确实可达
  - **防止休眠（各 OS 原生）**：macOS（`caffeinate`）· Windows（`SetThreadExecutionState`）· Linux（`systemd-inhibit`）（可用 `--no-caffeinate` 关闭）
  - **防止重复运行锁与自动切换端口**：阻断同一配置文件的重复运行，默认端口被占用时自动改用可用端口
  - **多配置文件与登录时自动启动**：支持 `--profile <name>`、`bun run config`、`bun run service:install`（macOS LaunchAgent／Linux `systemd --user`／Windows 启动项 `.vbs`）

---

## 提供的 MCP 工具（15 种）

| 工具 | 说明 | 权限 |
| --- | --- | --- |
| `local_info` | 查询主机 OS／架构、允许根目录（`roots`／`readonlyRoots`）、功能标志、运行中进程数 | 读取 |
| `list_directory` | 查询允许根目录内的目录列表（`recursive`、`maxDepth`、`limit`） | 读取 |
| `read_file` | 读取 UTF-8 文本文件的行范围（自动阻断二进制与超大文件） | 读取 |
| `write_file` | 创建、覆盖、追加文件（`--read-only` 时阻断） | 写入 |
| `edit_file` | 精确替换文本块（支持 `replaceAll`） | 写入 |
| `undo_file` | 还原 `write_file`·`edit_file`·`trash_file`·`move_file` 变更前的快照、取消已创建文件的删除，并查询回执 | 写入 |
| `trash_file` | 即使没有 Shell（`--no-shell`）也能在快照备份与回执记录后安全删除现有文件（可用 `undo_file` 还原） | 写入 |
| `move_file` | 即使没有 Shell（`--no-shell`）也能在允许的写入根目录内移动／重命名文件（移动前自动保存快照） | 写入 |
| `search_files` | 基于 `rg`（未安装时使用纯 TS 后备）的内容／文件名搜索 | 读取 |
| `run_command` | 在允许根目录内执行 Shell 命令（超时与输出字节上限） | 执行 |
| `start_process` | 将长时间运行的构建／测试／服务器作为后台进程启动 | 执行 |
| `poll_process` | 查询后台进程状态与增量的 stdout／stderr | 读取 |
| `stop_process` | 停止后台进程（`SIGTERM`／`SIGKILL`） | 执行 |
| `list_processes` | 列出本次会话启动的后台进程 | 读取 |
| `git_inspect` | 只读的 `status`、`diff`、`log`、`branch` 检查 | 读取 |

另外提供 3 种账号轮换工具（上述 15 种的输入输出契约保持不变）：

| 工具 | 说明 | 权限 |
| --- | --- | --- |
| `accounts_status` | 使用中账号、各账号最后成功／失败／冷却、`waiting_for_quota` 状态 | 读取 |
| `accounts_wait_ready` | 轮询直到出现可用账号，超过上限时返回 `retry_after` 错误 | 读取 |
| `work_context` | 以工作键为单位查询／记录上下文（进度摘要、打开文件、线程、账号交接） | 写入 |

---

## 安全模型摘要

1. **Loopback 绑定与管理端口分离**：MCP／OAuth（`3847`）与 Studio 管理 UI（`3848`）均只绑定 `127.0.0.1`，通道只连接到 MCP 端口，因此管理 API（`/_local/*`）不会被外部或反向代理触及。
2. **OAuth 2.1 ＋ 一次性所有者 PIN 同意**：所有 `/mcp` 调用都需要有效的 Bearer 令牌，浏览器同意时需以 `scrypt` ＋ `timingSafeEqual` 验证的一次性 PIN（批准后立即作废并轮换，全局 5 次／5 分钟失败锁定）。
3. **令牌／机密哈希存储**：`~/.config/gemination/state.json`（`0600`）不存储原始令牌、PIN 或机密，只记录哈希。
4. **Redirect URI 白名单**：DCR 与授权请求只允许 Google 官方 OAuth 重定向主机（`oauth-redirect.googleusercontent.com`、`oauth-redirect-sandbox.googleusercontent.com`、`oauth-redirect-test.googleusercontent.com`、`vertexaisearch.cloud.google.com`）与本地测试地址（`127.0.0.1`、`localhost`），含片段（`#`）或 userinfo 的 URI 一律拒绝。
5. **工作区隔离 ＋ 悬空符号链接与敏感路径阻断**：以 `lstatSync`·`readlinkSync`·`realpathSync` 阻断利用损坏符号链接的逃逸，并阻断 `~/.ssh`、`~/.gnupg`、`~/.aws`、`~/.kube`、`~/.docker`、`~/.npmrc`、`~/.netrc`、`~/.git-credentials`、`~/.config/{gh,gcloud,gemination}`、`~/Library/Keychains` 与 Chrome 用户数据的访问。
6. **最小权限标志与注意事项**：`checkCommandSafety` 是防止误触破坏性命令的护栏，并非 OS 级沙箱。处理不受信任的仓库时，建议使用**安全模式（`--read-only --no-shell`）**。在 `--no-shell` 模式下，除 `rg`／`git` 以外的外部执行选项会被阻断，Git 会作为仓库信息读取的文件写入也会被阻断。范围包含 `.git` 文件夹内的文件（`config`·`hooks`·`commondir`·`info/attributes` 等）、`.git` 文件，以及写入后 Git 会识别为仓库的文件夹（`HEAD` 与 `objects`·`refs`，或 `HEAD` 与 `commondir`，不考虑文件／文件夹形式）内的文件；名称比对忽略大小写与 NTFS 流标记。`git_inspect` 不论模式，都不会执行仓库设置（本地／工作树范围及其包含的文件）中定义的过滤命令（`filter.<名称>.clean`·`smudge`·`process`），若存在无法读取名称的过滤器，则不进行检查。全局／系统设置的过滤器（例如 Git LFS）仍会应用。
7. **审计日志与立即吊销**：所有工具调用都会在机密遮蔽后记录到 `~/.config/gemination/audit.jsonl`，并可用 `bun run revoke` 或 UI 立即吊销所有有效令牌。

---

## CLI 命令

HTTP 和普通 `stdio` 保留现有 MCP 工具。仅对可信的本地客户端，运行 `bun run stdio --code-mode` 可在本次启动中使用 `search_tools` 和 `execute_code`，通过 Bun 的 TypeScript、JavaScript 或已安装的 Python 3 批量操作。**代码以当前系统用户的权限运行。** 需要具备写入和 Shell 权限，且不能配置只读根目录。脚本超时后已启动的工具操作可能继续执行。

```sh
bun run gui                                       # Gemination Studio GUI ＋ 本地 MCP 一键集成 ＋ Chrome 登录
bun run connect gemini-cli                        # 韩国地区专用 Gemini CLI stdio MCP 自动注册（无需通道）
bun run connect agy                               # Google Antigravity stdio MCP 自动注册（~/.gemini/config/mcp_config.json，需重启）
bun run connect omp                               # Oh My Pi（omp）stdio MCP 自动注册（~/.omp/agent/mcp.json）
bun run connect claude-desktop                    # Claude Desktop stdio MCP 自动注册
bun run connect cursor                            # Cursor stdio MCP 自动注册
bun run stdio                                     # 直接运行 MCP stdio 服务器（JSON-RPC over stdin/stdout）
bun run up                                        # 通道选择窗口 ＋ 自动初始化 ＋ Studio UI 说明 ＋ 复制地址
bun run setup                                     # 工作文件夹（Finder 选择）·安全模式·默认通道向导
bun run start:tailscale                           # 不显示选择窗口，直接启动 Tailscale Funnel
bun run start:quick                               # 不显示选择窗口，直接启动 Cloudflare Quick Tunnel
bun run serve:local                               # 不使用通道，仅本地（127.0.0.1）运行
bun run config get                                # 查询当前设置 JSON
bun run config read-only on                       # 切换为安全模式（阻断写入）
bun run config add-root ~/MyProject               # 新增允许写入的文件夹
bun run config add-readonly-root ~/ReferenceRepos  # 新增只读参考文件夹（支持上层读取／下层写入的分层）
bun run service:install                           # 登录 OS 时自动后台启动注册（LaunchAgent／systemd／Startup）
bun run service:status                            # 确认后台服务与运行状态
bun run service:uninstall                         # 解除后台自动启动
bun run src/cli.ts up --profile work              # 以独立配置文件（`work`）独立运行
bun run src/cli.ts serve --tunnel none --public-url https://gemination.yourdomain.com
bun run credentials --rotate-pin                  # 重新签发批准 PIN
bun run credentials --rotate-static-client        # 重新签发手动／Enterprise 用的静态 Client ID／Secret
bun run revoke                                    # 吊销所有已签发的 OAuth 令牌
bun run doctor                                    # 检查 Bun、Tailscale、cloudflared、caffeinate、rg、git 与端口
bun run typecheck && bun test tests               # 类型检查与测试
bun run core:build                                # 构建 Rust rotation-core 边车（仅首次，之后自动）
                                                  # 更新后若出现边车协议错误请重新运行；若使用 GEMINATION_ROTATION_CORE，请改为新路径后重启
bun run core:test                                 # Rust 核心单元测试
bun run core:bench                                # 账号选择／冷却／上下文热路径基准测试
```

### 2cli 直接调用（`gemi` / `gemination ask|repl|status`）

可在脚本或终端中直接调用本地模型网关（`http://127.0.0.1:8083/v1`）或 Gemini Agent 轨道（`http://127.0.0.1:8084/v1`）（详见[技能文档](skills/gemination-cli/SKILL.md)）。

```sh
bun run install-cli --json                        # 安装 ~/.local/bin/gemi 与 gemination 启动脚本
export GEMINATION_PROVIDER_API_KEY="your-key"     # Gemini Web：或使用 --key-file / ~/.config/gemination/provider.key
gemi status --json                                # Gemini Web：查询 /v1/capabilities、/v1/models、/v1/pool
gemi ask --json "总结当前工作"                     # 单次提问（自动附带 Idempotency-Key）
git diff | gemi ask -f src/cli.ts --json "评审"   # 组合 stdin 与 -f 文件附件
gemi ask -s my-work -a work --json "继续回答"     # 指定会话/账号，并可用 -o 保存输出
gemi repl -m gemini-web                           # Gemini Web 交互式 REPL（/model, /account, /session, /new, /status）

export GEMINATION_AGENTS_API_KEY="agent-key"      # Gemini Agent：或使用 --key-file / ~/.config/gemination/agents.key
gemi status --agent --json                        # Gemini Agent：查询 /v1/capabilities、/v1/models
gemi ask --agent --json "整理当前工作区"            # Gemini Agent 单次提问（默认模型 gemini-agents，端口 8084）
gemi ask -m gemini-agents:my-agent --json "继续"  # 模型前缀也会自动选择 Agent 轨道
gemi repl --agent                                 # Gemini Agent 交互式 REPL（/new 清空本地历史）
```

### 网页多账号轮换

某个 Google 账号达到额度或被封锁时，会改用下一个账号。一个账号 = 一个配置文件
（`~/.config/gemination/profiles/<name>`）= 一个浏览器配置文件，也可以把已登录的浏览器配置文件直接连接到账号
（不会读取或复制 Cookie 与会话文件）。

```sh
bun run src/cli.ts profiles discover              # 列出已登录的 Chrome／Brave／Edge／Safari 配置文件（只读）
bun run src/cli.ts profiles add work --profile-ref Chrome:Default   # 新增账号 ＋ 关联现有配置文件
bun run src/cli.ts profiles list                  # 账号列表（active／selected／冷却）
bun run src/cli.ts profiles status --json         # 状态：active、selected、各账号成功／失败／冷却、next_retry_at
bun run src/cli.ts profiles rotate on|off         # 开启／关闭轮换
bun run src/cli.ts profiles success work          # 报告实际请求成功（停留在该账号）
bun run src/cli.ts profiles failure work --text "usage limit reached"   # 报告失败 → 自动分类信号
bun run src/cli.ts profiles wait                  # 全账号冷却时轮询至恢复（上限默认 10 分钟）
bun run src/cli.ts profiles open work             # 以该账号的浏览器打开 Gemini Web
```

失败信号只按实际响应判断：额度／配额超限、429、登录过期、验证码／封锁。成功时会停留在该账号，
不会因非失败原因切换。若所有账号都在冷却，会从 60 秒起以指数退避（上限 15 分钟）轮询恢复，
超过等待上限时返回明确错误并附带 `retry_after`（MCP：`accounts_wait_ready`）。同一配置文件夹的账号在
`work_context` 中共享相同工作键。在 CLI 以 `profiles failure <账号> --work-key <工作键>` 交接后，
可从新配置文件的 MCP 以该键接续。旧版本在各配置文件存储的记录也会接续到共享记录。

详细架构与 UI 设计请参阅 [docs/architecture.md](docs/architecture.md) 与 [docs/design.md](docs/design.md)。
本 README 的其他语言版本：[한국어](README.md) · [English](README.en.md) · [繁體中文](README.zh-TW.md)。

---

## OpenAI 兼容模型网关

### 多账号 API 池与代理绑定

`provider serve --pool <JSON 文件>` 可将最多 32 个隔离账号接入一个 API。Chromium 账号支持固定 HTTP、HTTPS 或无认证 SOCKS5 代理；请求状态不明时不会自动换账号重新生成。先运行 `provider validate --pool <文件>`，再用 `provider login --pool <文件> --account <别名>` 登录。`provider pool-status` 提供不含凭据的状态和恢复提示。

此配置与 Studio 的手动账号轮换分开。并发、重放、代理认证及重启步骤见[账号池指南](docs/provider-pool.md)和[示例 JSON](docs/provider-pool.example.json)。下文的网络共享冷却适用于默认网络路径；显式代理按规范化端点共享冷却。

Gemination 模型网关在本地 `http://127.0.0.1:8083/v1` 提供 OpenAI 兼容 API。请在下载 Gemination 发行源码并完成上述安装步骤的文件夹中运行下列命令。

### 不使用 Aside，直接用 Chrome·Edge·Brave·Chromium 运行

在 macOS·Windows·Linux 上使用已安装的浏览器，不会额外下载浏览器或 WebDriver。**请勿关联日常使用的配置文件**，而是如下在 Gemination 专用配置文件中，只用**指定的一个** Google 账号亲自登录。登录时请勿开启调试。

```sh
export GEMINATION_BROWSER=chrome                 # 也可用 edge、brave、chromium
export GEMINATION_GOOGLE_ACCOUNT='you@example.com'
export GEMINATION_PROVIDER_API_KEY="$(bun -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')"
bun run provider build-browser                   # 以此版本的网关重新构建（需要 Go 1.23 以上）
bun run provider login                           # 亲自登录后，将这个专用浏览器完全退出
bun run provider serve                           # 默认：窗口模式
```

在第二个终端以相同 API 密钥运行 `bun run provider omp`。PowerShell 请以 `$env:GEMINATION_BROWSER = 'edge'` 设置，而非 `export`。请勿与既有 Aside 设置一起使用。可以保留 Aside 服务，只要**在新进程的环境中**移除 `GEMINATION_ASIDE_PROFILE` 即可。

| 设置 | CLI | 用途 |
|---|---|---|
| `GEMINATION_BROWSER` | `--browser chrome\|edge\|brave\|chromium\|ego-lite` | 在所选用产品的标准安装路径中查找可执行文件。`ego-lite` 仅支持 macOS·Windows。 |
| `GEMINATION_CHROME_BIN` | `--browser-bin <路径>` | 不自动探测，直接指定已安装的可执行文件。登录与运行请使用同一文件。 |
| `GEMINATION_BROWSER_PROFILE_DIR` | `--browser-profile-dir <绝对路径>` | 默认为 Gemination 配置文件夹内的 `browser-profile`。若要使用其他位置，请指定尚不存在的路径，Gemination 会以本人专用权限创建（macOS·Linux 也接受空目录）。 |
| `GEMINATION_BROWSER_HEADLESS=0` 或 `1` | `--headed` 或 `--headless` | 默认为 `0`（窗口）；登录一律在窗口中进行，与此设置无关。 |
| `GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION=1` | 无 | 默认关闭。仅在只有你使用的 Mac 上跳过下列两项位置检查。开启后每次运行都会警告。 |

CLI 优先于环境变量。命名的 Gemination 配置文件可用 `bun run src/cli.ts profiles open <名称> --browser chrome` 登录，再以 `bun run provider serve --profile <名称> --browser chrome` 使用。Studio 的**用专用浏览器打开 Gemini** 也使用相同的浏览器设置。若保留登录窗口不关，专用配置文件就无法同时打开。[从 Chrome 136 起，默认配置文件不会应用远程调试。](https://developer.chrome.com/blog/remote-debugging-port)

请将独立的专用目录放在 MCP 工具已批准工作文件夹的**外部**。即使放在其中，MCP 文件工具（读取·写入·编辑·还原·列表·搜索）与 Studio 文件视图也不会打开或显示 Gemination 标记的专用配置文件内文件，无论位置为何。`git_inspect` 与 Studio 的 Git·上下文视图也会把仓库内的专用配置文件从状态与变更中排除。文件夹被移动或删除后，残留在 Git 索引或最后提交中的配置文件（含专用标记文件或 Chromium `Local State` 的文件夹）仍会持续排除。通过 Shell 工具（`run_command`、`start_process`）执行的命令，以及 OMP 等客户端自身的读取·Shell 工具，不受此保护；这类工具可以读取专用配置文件，或以该配置文件打开浏览器操作已登录会话。网关在每次请求时都会执行 Gemination 工作目录（`src`、`node_modules`）中的代码，因此能修改这些文件的写入工具也可能触及该会话。若要避免 Gemini 触及此会话，请以 `--read-only --no-shell` 运行并使用没有自身文件·Shell 工具的客户端，或将网关（`provider serve`）改用另一个 OS 账号运行，且使用只有该账号能修改的工作目录与 Bun。请将 Gemination 工作目录放在已批准工作文件夹之外。首次关联既有的 Gemination `browser-profile` 时，请以 `provider login` 打开后退出。以任意既有配置文件或不同可执行文件准备的目录，网关不会接手。

由于已登录会话会进入此文件夹，首次使用时会收紧权限，使其他使用者无法打开（macOS·Linux `chmod 700`；macOS 也会清除上层文件夹继承的访问控制列表（ACL））。Windows 只使用 Gemination 从一开始就创建为本人·Administrators·SYSTEM 专用的文件夹，不接受既有的空文件夹（既有 `browser-profile` 除外）。若此文件夹或上层文件夹为其他使用者所有则拒绝，Windows 上也会检查文件夹内所有项目的所有者，且任一深度若有链接（如 junction）即拒绝。Windows 上若此检查超过 30 秒，会停止运行并提示改用新目录。macOS·Linux 允许 root 所有的上层文件夹。Windows 允许 Administrators·SYSTEM·TrustedInstaller 所有的上层文件夹。若之后变成其他使用者可打开（含 macOS ACL 允许项目），会停止运行。网关在每次请求打开浏览器前都会再次进行相同检查。若请求期间被拒绝，会在不发送任何内容的情况下回复 `503 browser_profile_refused`，并在网关重启时显示拒绝原因。期间可能有人修改过，请不要还原权限继续使用，而是创建新目录并登录一次。

专用配置文件的位置也会检查。若任一上层文件夹可被其他使用者新增·删除·重命名项目，则拒绝。macOS·Linux 会拒绝可被其他使用者或组写入的上层文件夹，但排除 `/tmp` 等带固定位的文件夹，因为组是否与其他账号共享、Linux 的 POSIX ACL 是否允许写入，无法仅凭权限位判断。macOS 也会检查 ACL 允许项目。Windows 会检查上层文件夹的访问控制列表。在卷根目录，因为所有已登录使用者默认都有新增文件夹权限，因此允许。不存在的上层文件夹由 Gemination 创建：Windows 上以与配置文件相同的权限，macOS 上则不继承 ACL。在 macOS 上，开启[「忽略此卷的所有权」](https://support.apple.com/zh-cn/guide/mac-help/mchlp1204/mac)的外接磁盘会遭到拒绝，因为该 Mac 上的所有使用者都能打开其文件。无法确认磁盘设置时也会拒绝。在忽略所有权期间于该磁盘创建的配置文件与上层文件夹，即使之后重新开启所有权，仍可能被其他使用者打开；请在开启所有权后创建新目录并登录一次。

若在只有你使用的 Mac 上确实必须使用此类磁盘，可用 `GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION=1` 跳过这两项检查（卷所有权、可修改上层文件夹的人）。开启此设置即放弃「其他已登录使用者，或以该账号运行的程序，无法读取或替换含已登录 Google 会话之配置文件」的保证。请勿在有多人使用账号的 Mac 上开启。开启后每次运行都会留下警告，且 `1` 以外的值会被拒绝。macOS 以外的系统不会跳过检查。

网关只在请求期间通过 CDP（Chrome DevTools Protocol）管道操作专用浏览器。不会开启调试 TCP 端口，也不会导入登录 Cookie 或凭据文件。`/u/0/app` 只是起始地址。账号显示·对话·模式·撰写内容会从实际发送的文档确认，响应确认与模式还原由下方 Aside 路径相同的页面程序负责。

**无头模式只在 Google 允许时运行。** 在窗口中登录后可尝试 `bun run provider serve --headless`。`/sorry/`·CAPTCHA 会以 `429 google_sorry_cooldown` 中止。登录·额外验证界面会以 `403 browser_login_required` 中止。请勿重试；冷却期间请先等待，再于专用窗口确认状态。不做 UA 伪装、验证码破解、账号切换，或自动以窗口模式重发。窗口中运行正常也不保证无头登录可行。

**ego lite（macOS·Windows）：** 安装[官方应用](https://github.com/citrolabs/ego-lite#quick-start)，并在上述示例的 `provider login` **之前**设置下列两项。以 `GEMINATION_BROWSER=ego-lite` 选择产品，并在 `GEMINATION_BROWSER_PROFILE_DIR` 放入与 Chrome 文件夹不同的新绝对路径。首次窗口打开时**跳过 Chrome 数据导入**，以指定的单一账号登录后退出专用应用。登录与 `serve` 使用相同设置。

默认安装会自动查找可执行文件。若安装在外接磁盘或自定义路径，请在 `GEMINATION_CHROME_BIN` 放入 macOS 应用本体 `ego lite.app/Contents/MacOS/ego lite` 或 Windows `Citro Labs\ego lite\Application\ego.exe` 的完整路径。`ego-browser` 是独立命令而非应用本体，请勿指定。Linux 没有 ego lite 应用。[实际应用验证范围请见发行说明](docs/release-notes-chromium.md)。

**ABKit** 通过 `GEMINATION_BROWSER=abkit` 为 `provider serve` 和 `provider login` 启用 [ABKit](https://github.com/stencil-hq/abkit)（协议版本 2 及以上）。默认使用 `~/.o2/lib/abkit/ABHost`。`GEMINATION_ABKIT_BIN` 指定可执行文件，`GEMINATION_ABKIT_DATA_DIR` 指定专用数据目录，`GEMINATION_ABKIT_PROFILE` 指定其中的配置文件名。macOS 用户可以通过 `provider login --browser abkit` 打开 ABView 登录，完成后请关闭窗口。[账号池](docs/provider-pool.md)中每个账号必须使用独立的配置文件。同一账号的并行请求共用一个 ABHost，各自使用独立标签页。

### 使用在 Aside 登录的 Gemini Web 账号

在 Aside 登录 Gemini Web 后，于 `aside host profiles --host local` 确认要使用的配置文件 ID。需要 Go 1.23 以上。若 Aside 或 Go 不在 `PATH` 中，请在 `GEMINATION_ASIDE_BIN` 或 `GEMINATION_GO_BINARY` 指定可执行文件的绝对路径。

```sh
export GEMINATION_ASIDE_PROFILE='<your-aside-profile-id>'
export GEMINATION_GOOGLE_ACCOUNT='you@example.com'
export GEMINATION_PROVIDER_API_KEY="$(bun -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')"
bun run provider build-browser
bun run provider omp
bun run provider serve
```

请将账号值改为你自己的，并在服务器与客户端环境设置相同的 API 密钥。PowerShell 请以 `$env:变量名 = '值'` 设置。若使用 `--config-dir` 或 Gemination 的 `--profile`，请在建置与运行时给出相同选项。

Gemination 将请求专用标签页设为 1280×900，并通过可见的 Google 账号菜单核对邮箱。即使顶部按钮隐藏，也能识别左下角的账号链接。若无法确认账号或显示的邮箱不一致，就不会发送。在受保护模式下，新聊天还需显示对话列表，以确认消息的去向。

服务器启动后，可用 `omp models gemination` 确认模型并以 `omp --model gemination/gemini-web` 选择。若无额外设置，`gemini-web` 会使用 Aside 的 Gemini Web 中所选模型。支持文本与函数调用，`stream: true` 会在网页响应完成后发送 SSE。若返回 `browser_failed`，请在 Aside 确认配置文件与登录账号。若 Gemini 响应未在时限内完成，会返回 504 `browser_timeout`。浏览器会话失败的响应（`browser_failed`、`browser_timeout`、`browser_canceled`、`invalid_browser_tool_reply`，以及处理中的 429 `browser_busy`）会附带 `X-Should-Retry: false`，避免客户端自动重发，因为提示可能已发送。

Gemination 也支持 Gemini 的新版输入表单，只读取紧接在所发问题之后且已完成的答复正文。如果表单里有草稿，Gemination 会保留草稿并返回 `409 conversation_mismatch`。再次发送前，请先在 Gemini 中确认上一个问题是否已发出。

多行提示会保留换行。若发送前输入内容发生变化，Gemination 会停止发送。即使答复延迟出现，也会等待答复完成，不会重复发送。

`response_format` 支持 `text`、`json_object` 与 `json_schema`，在生成完成后校验 JSON 回复与函数参数。格式错误或不支持的 schema 关键字会在发送前返回 400。除基本类型、范围、对象与数组约束外，还支持 `anyOf`、`oneOf`、`allOf`、`not`、有限的本地 `$ref`、Go RE2 `pattern` 与 `uniqueItems`；不支持 `format`、远程或递归引用。`strict: true` 要求对象根节点、每个对象的 `additionalProperties: false`，并将所有属性列入 `required`；可选数据请用 nullable。完成输出不符合规则时返回 502，strict 工具批次不会只交付有效部分。完整规则与迁移请见 [Provider 契约](docs/provider-contract.md)。

**Harness 契约：** 需要认证的 `GET /v1/capabilities` 返回浏览器后端的实际能力。调用 ID 在提交的完整历史中必须唯一；每批 assistant 调用之后，须连续提交每个 ID 恰好一条结果。结果顺序不限，也可以为空字符串；缺失或重复批次在发送前返回 400。

使用 `Idempotency-Key` 时，网关先加密保存完成响应与调用 ID 再交付。同一 key 与正文可在 24 小时内重放；仅忽略 JSON 空白，字段顺序与值必须保留。首次结果不明时保留原始错误并附上 `unknown` 响应头；同一 key 的后续重试返回 409，不再次发送。此模式停用浏览器新对话重发与 SSE keepalive。每个账号/API 密钥最多 256 条、128 MiB；结果不明的记录不会自动过期。工具执行去重仍由 harness 负责。

更新后的 managed OMP 扩展仅对确认此能力的浏览器服务器启用 key 与重试控制。禁止重试、结果不明及空响应会保留原始诊断与 key，以适配器 `aborted` 错误结束，阻止自动重新生成及模型 fallback；这不是用户取消或成功。既有 `models.yml`、旧扩展及独立 stock 网关不会自动迁移。设置与恢复请见 [Provider 契约](docs/provider-contract.md)。

**未使用 key 的流式响应：** 默认情况下 `stream: true` 会在网页响应结束后才开始返回，从而完整保留状态码及 `Retry-After`、`X-Should-Retry` 响应头。若配置 `GEMINATION_STREAM_KEEPALIVE`（默认关闭；可设为 `5ms` 到 `5m` 的 Go 时长或 `off`），等待期间会按该间隔发送 SSE 注释（`: ping`）。由于首条 ping 会发出 HTTP 200，此后出现的错误将不带状态码与重试头，而是以流内错误事件（type `upstream_error`）传递；此时 OMP 等客户端可能会对已发往 Gemini 的提示重发一次。

若要在服务中固定 `gemini-web` 的默认模式，请将 `GEMINATION_ASIDE_MODE_ID` 设为已登录账号模式菜单项的 `data-mode-id` 值（16 位十六进制）。明确选择的 `gemini-web-<名称>` 优先。网关只在请求期间选择该模式，若使用者选择未变，结束后会还原原始模式。

`gemini-web` 以外的模型是 Gemini Web 界面模型选择菜单中的项目。在不知道模型列表时发送的请求，驱动程序会在同一标签页打开选择菜单读取项目（不切换标签页），因此第一笔请求结束后，`/v1/models` 会为每个项目列出 `gemini-web-<名称>`。`<名称>` 是将界面项目名称转为小写，并以 `-` 连接非字母数字字符（例如 `Quick` 为 `gemini-web-quick`）。名称相同的项目或没有字母数字的项目不会列入。列表只存在于内存，网关重启后会重新填入。不在列表中的 ID 不会送往 Gemini，而是返回 404 `model_not_found`。选择 `gemini-web-<名称>` 时，会在发送前于同一标签页的菜单确认模型 ID、显示名称与指定的思考等级。若确认到选择已变更，每次请求最多在菜单中重新选择三次，提示发送次数与间隔限制保持不变。最后确认与发送之间，仍可能从其他标签页手动变更选择。若无法确认选择，则不发送并返回 422 `web_model_mismatch`（type `upstream_error`）与 `X-Should-Retry: false`，并清空列表直到下次请求重新读取项目。请求结束后会还原原始选择。在按下发送按钮前结束的请求，会在变更菜单之标签页的该地址（若为续写则在存储的对话地址）还原。若已在新对话按下发送按钮，或无法确认是否已按下，则不点击任何对话的菜单，而是以新标签页再打开该账号的对话首页，只在其首次打开的文档中还原后关闭。若该文档不是对话首页的正确地址、已跳转到其他地址、已重新加载，或显示其他账号，则不还原；若在还原时限内未打开新标签页，也不还原。若客户端取消了请求，或请求期间确认到共享冷却，则不打开此标签页，因此请求所选的选项会保留。若 Google 拒绝请求，则不在任何标签页还原；若还原期间出现 Google 验证界面，则不在该界面下变更选择。若期间账号已变更或其他选择已成，也不还原。为保留还原时间，指定模型的新对话等待答案的时间会少 11 秒。响应中的 `model` 为请求的 ID。

网关只对从菜单读到对应思考等级的 `gemini-web-<名称>` 模型标记 `reasoning: true`。请求的 `reasoning_effort` 会对应菜单显示的等级：`low` 对应 `Low` 或 `낮음`，`medium` 对应 `Medium`、`중간` 或 `Standard`，`high` 对应 `High` 或 `높음`。省略值或发送 `none` 会使用目前等级。发送前会选择并确认指定等级。请求结束后，会与模式在同一处、在账号与选择未变时还原原始等级。对 `gemini-web` 或不支持等级的模型指定努力值会返回 400。其他无法选择的值（如 `minimal`、`xhigh`）会返回 400 与支持值列表，OMP 可从该列表选择最接近的等级重试。[Gemini 思考等级说明](https://support.google.com/gemini/answer/18648722)

Aside 网关会在所有模型的 `/v1/models` 中带上 `max_model_len` 与 `max_output_tokens`，OMP 扩展会将这些值用作上下文与输出预算。默认分别为 163,840（160 Ki）与 16,384（16 Ki）个令牌。若提示超过 `GEMINATION_MAX_PROMPT_BYTES`（默认 UTF-8 512 KiB），`GEMINATION_CONTEXT_COMPACTION`（默认 `auto`）会在保留系统指示·初始目标·最近的工具／响应回合的前提下，将中间历史压缩为结构化记忆（可用 `off` 关闭）。Google 公开的 Gemini Apps 上下文上限为：未订阅 AI 方案 32k、AI Plus 128k、AI Pro·Ultra 100 万令牌。Gemini Web 返回的输出长度可能与设置的输出预算不同。[Gemini Apps 上限](https://support.google.com/gemini/answer/16275805)

在运行 `bun run provider serve` 前，可用 `GEMINATION_CONTEXT_WINDOW` 与 `GEMINATION_MAX_OUTPUT_TOKENS` 调整两项预算。留空则使用默认值。设置值为 1 到 9,007,199,254,740,991 的整数，输出预算若超过上下文预算会缩减为其大小。值不正确时，启动时会显示该变量名称与错误。HTTP 请求正文上限为 8 MiB，送往浏览器的提示上限为 `GEMINATION_MAX_PROMPT_BYTES`（默认 UTF-8 512 KiB），含格式与工具说明。续写对话记录（continuation store）会持久化至 `$XDG_STATE_HOME/gemination/continuations`，网关重启后仍可接续增量发送。

使用 `GEMINATION_BROWSER_TIMEOUT_MS` 设置每次请求的浏览器时限。可填写 30000 到 1800000 的整数，单位为毫秒，默认为 120000。Chromium 预留 5 秒关闭进程，Aside 驱动程序最多运行 115 秒。更新后请运行 `bun run provider build-browser` 并重启网关。

打开模式菜单最多使用剩余请求时间中的 15 秒。如果点击超时或 Gemini 显示元素周期表，驱动程序可再次核对账号和对话地址，然后重试打开菜单一次。此操作不会重新发送提示词。可在单请求驱动程序的标准错误输出中查找 `PickerTimeout` 了解按钮状态。

工具请求不会自动重发。其他请求若已显示发出的问题、流式回答、思考文本或响应区域的进度指示，驱动程序会继续等待。如需避免服务器已接收但页面尚无进度时重发，请使用 `Idempotency-Key`。

**未使用 key 的重发：** 新对话会在该账号的对话首页（`https://gemini.google.com/u/<编号>/app`）打开一个新标签页。由于 Gemini 有时收到提示却不开始作答，若发送后已过 40 秒且已超过最小发送间隔，同时标签页地址没有对话 ID、没有响应元素，且距离期限仍有 45 秒以上，则可作为新对话重发一次。打开新标签页前与关闭第一个标签页前都会再次确认第一个对话。若已产生对话 ID 或响应元素，则从第一个对话读取答案。若共享冷却已开始且第一个对话仍停滞，则关闭该对话并以既有期限返回 429。由于已发送，不会还原所选模式。若重发前剩余时间不足 30 秒，则以 504 `browser_timeout` 结束。单次驱动程序运行最多向 Gemini 发送 2 次。账号确认、答案等待、答案读取只使用所打开标签页的地址与 DOM。驱动程序结束时会将「发送提示前所打开的标签页数」以 `navigations=<n>` 写入 stderr。为还原选择而打开的清理标签页不计入。网关会丢弃驱动程序 stderr，因此直接运行驱动程序时可确认。

当 Gemini 为新对话分配对话 ID 并重绘回合时，无论是普通请求还是工具请求，只要原提问已离开文档、标签页停留在分配后的对话路径且仅有这一回合、显示的提问文本（含任何请求识别值）完全一致且后续无其他提问，都会从重绘后的回合读取答案。若在两次渲染之间短暂找不到回合或响应，会在回复期限内最多等待 3 秒并重读，不会重复发送。

**在 Aside 封锁页面脚本的标签页中不会重发。** 含工具的请求会使用画面快照与其中显示的操作目标（`ref`），且单次请求最多按下发送按钮一次。新对话会在按下按钮的首个画面，记录 Gemini 新选择的「当前对话」链接目标地址。标签页必须到达该地址，之后偶然打开的对话地址不会被替代使用。已存储的对话在发送前即已知地址。

只有在记录的对话中仅有一个带有每请求识别值（nonce）的提问，且最后提问的全文与发送内容一致时，才会直接读取其后的答案。若确认前地址变更，或无法确认折叠提问的全文与答案的代码块结构，则以 502 `aside_scripts_blocked` 与 `X-Should-Retry: false` 结束。即使发生错误，提问可能已发送。无工具的请求不会加入识别值。续写前会比较上次答案记录的 SHA-256 与目前答案原文。若答案已变更，则以 409 `conversation_mismatch` 结束且不发送工具结果。

**操作前后确认的限制：** 本地测试中，快照后到按钮接受第一次输入为 308–350ms，点击完成为 399–487ms，编辑器输入为 10–25ms。实际页面可能不同。

- **对话切换或重绘：** 若期间在同一标签页切换到其他对话，提问可能送往该对话。立即确认时若地址不同，仅会以失败结束，无法还原已按下的按钮。编辑器被替换时，输入也可能进入新编辑器。
- **其他元素覆盖按钮：** 测试中操作前后快照都显示按钮，且被覆盖的按钮仍接受点击。仅凭两次快照无法识别覆盖层。作业期间请勿在该标签页切换对话或打开对话框。

若要在 OMP 中读写文件，请在工作文件夹运行 `omp --model gemination/gemini-web --tools read,write`。若已直接在 `models.yml` 等文件注册提供者，可用 `--no-tools --tools read,write` 只允许这两个内置工具。在以新安装的 OMP 扩展加载提供者的环境中，请省略 `--no-tools`。

工具结果回来后，网关会与前次调用及请求记录比对。存储对话的账号、答案数、最后答案正文都必须一致，才会将新结果送往该对话。若对话已不同，会在发送前中止。若首次请求无法确认模式菜单，或调用记录已过期，则以下次请求的完整记录开始新对话。

**未使用 key 且沿用旧 OMP 适配器的错误重试：** 若 Gemini Web 只显示自身错误语句（`I encountered an error doing what you asked. Could you try again?`、`Sorry, something went wrong. Please try your request again.`、`I seem to be encountering an error. Can I try something else for you?` 或 `I'm having a hard time fulfilling your request. Can I help you with something else instead?`）而没有函数调用，则返回 502 `gemini_error_reply`（type `upstream_error`）。由于工具未运行，客户端可重发相同请求；网关不会自行重发。若该语句是较长答案的一部分，或与函数调用一同出现，则照常处理。连续错误语句回合数由网关计算，出现正常答案即归零。第一个错误语句之后，下次发送会等该回合结束后经过 `GEMINATION_ERROR_REPLY_RETRY_DELAY`（默认 `15s`，0 以上）才进行，且不会作为新对话重发。连续第 `GEMINATION_ERROR_REPLY_LIMIT`（默认 `2`，1 以上）个错误语句，以及驱动程序已作为新对话重发之回合中的错误语句，会附带 `X-Should-Retry: false`。Gemini 拒绝请求时也会用 `I'm having a hard time…` 这一句，因此该语句第一次出现就附带 `X-Should-Retry: false`。达到上限后，在 `GEMINATION_ERROR_REPLY_COOLDOWN`（默认 `15m`，大于 0）期间，所有请求都会不送往 Gemini 而立即返回 429 `gemini_error_cooldown`（type `rate_limit_error`）、`Retry-After`（剩余秒数）与 `X-Should-Retry: false`。旧 OMP 默认 HTTP 发送尝试预算为 6 次，但上层恢复可能启动另一组尝试。managed 扩展会另外阻止 keyed 请求自动重新生成。期间使用 Go 格式（`15s`、`15m`），值不正确时网关不会启动。此状态只存在于内存，网关重启即清除。

若 Google 认为此网络的流量异常，而以 `/sorry/` 页面（验证码）取代 Gemini，或在 Gemini 界面显示验证码，驱动程序会在发送提示前停止，且不触碰验证码。由于此页面通常按网络（公网 IP）而非账号触发，网关会记录一个不分账号·插槽的网络冷却，时间为 `GEMINATION_GOOGLE_SORRY_COOLDOWN`（默认 `60m`，大于 0），并返回 429 `google_sorry_cooldown`（type `rate_limit_error`）、`Retry-After` 与 `X-Should-Retry: false`。冷却期间，此电脑上使用相同状态目录的所有网关都不会以任何账号打开 Gemini，并以相同 429 响应，即使切换到其他插槽也一样。记录会保存在磁盘（`$XDG_STATE_HOME/gemination/google-cooldown/network`，若不存在则为 `~/.local/state/gemination/google-cooldown/network`），因此网关重启后仍有效，且不包含账号地址或配置文件。若无法读取记录，则视为冷却中；即使无法写入记录，该网关仍会在内存中遵守冷却。网关不会破解或绕过验证码，也不会变更 IP、使用代理或切换账号。冷却结束前请勿重试。

其他设备的网关不会共享冷却。同一网络中请只使用一台设备的网关配合 Gemini Web。若某台设备出现 `/sorry/`，同一网络中的其他设备也请休息到冷却结束。

**同一账号并行请求**

使用 `bun run provider serve` 启动浏览器网关时，每个账号默认可处理两个请求。启动前可将 `GEMINATION_MAX_CONCURRENT_PER_ACCOUNT` 设为 `1`（旧版串行模式）、`2` 或 `3`。升级后请执行 `bun run provider build-browser` 并重启网关。可通过 `GET /v1/capabilities` 的 `max_concurrent_per_account` 查看生效值。账号池还受 `maxConcurrentPerEgress` 限制，默认为 `1`。

不同会话可在各自的标签页同时生成回答。模型选择、提交与还原依次进行。确认发送并还原后，至少等待 `GEMINATION_MIN_SEND_INTERVAL`（默认 `20s`）再提交下一个请求，短回答可能在此之前完成。并行模式关闭浏览器自动重发。达到上限、并发续写同一会话或共享状态目录的另一网关占用该账号时，会返回 `429 browser_busy`。网络冷却仍然有效。

Gemini Web 会清除代码块的语言标记，因此网关会为每次请求创建新的 nonce 并放入提示。只有在行首打开并关闭的单一最上层代码块，且仅包含一个 `{"nonce": "<本次请求的 nonce>", "name": "<工具名称>", "arguments": {...}}` 对象时，才会被视为函数调用。名称必须是请求中声明的工具，参数必须符合该工具的结构定义（[支持范围](docs/provider-contract.md#schema-enforcement)）。没有 nonce 或使用前次请求 nonce 的代码块、没有 `arguments` 或 `arguments` 不是对象的代码块（含将对象包成 JSON 字符串者）、引号（`>`）·列表内的代码块、较长代码块内的示例（含行首缩进至 3 个空白的代码块）、代码块外的 JSON，都不会执行而保留为文本。Aside 驱动程序只会将界面上呈现为代码块的内容转为围栏行。段落中以文字书写的反引号（```` ``` ````）或波浪号（`~~~`）围栏行，会加上 `\` 前缀后通过，因此不会成为调用。限制：以 4 个空格缩进书写的代码块在 Gemini Web 界面上是否能与围栏代码块区分，尚未确认。因此若模型在缩进代码块中写入带有本次 nonce 的调用，可能被读为最上层代码块而执行。nonce 每次请求都会重新创建且只放入提示，因此这类代码块只能由模型自行写出，且该调用同样会经过工具名称与结构定义检查。nonstrict `auto` 不会执行无效调用，并以 `[Gemination did not run tool call ...]` 注明原因；strict 批次只要一个调用无效就会全部拒绝。不支持的 schema assertion 会在发送前返回 400。大整数参数会不经四舍五入原样传递，`enum`·`const`·范围与整数检查会以精确值比较数字。

### 使用默认 Gemini 网关

在没有浏览器绑定（`GEMINATION_BROWSER`、`GEMINATION_ASIDE_PROFILE`、`GEMINATION_GOOGLE_ACCOUNT`）的情况下运行 `bun run provider serve`，会启动默认的 `gemini-web2api-go` v4.33.0 网关。首次运行会下载符合 OS 与 CPU 的二进制文件，并在每次运行前验证 SHA-256。账号与数据库保存在 Gemination 配置文件夹的 `provider/`。若要使用账号注册界面 `http://127.0.0.1:8083/admin`，请在启动前将 `GEMINATION_PROVIDER_ADMIN_TOKEN` 设为与 API 密钥不同的值；省略时，每次运行会生成随机管理令牌。完成注册后，请从模型列表选择 ID。[上游发行](https://github.com/zexadev/gemini-web2api-go/releases/tag/v4.33.0) · [MIT 声明](providers/gemini-web2api-go/LICENSE)

### 客户端连接（三协议 + 一键 `connect` / `launch` / `relay`）

浏览器网关（`gemination provider build-browser && gemination provider serve`）在单个端点上同时提供 **OpenAI（`/v1/chat/completions`、`/v1/responses`）、Anthropic（`/v1/messages`、`/v1/messages/count_tokens`）与 Gemini/Vertex（`/v1beta/models*`、`/v1beta1/projects/.../models/*`）**，不读取个人浏览器 Keychain/Cookies，拒绝 URL `?key=` 参数鉴权，也不向配置文件写入明文密钥。

```sh
bun run provider connect codex --write
bun run provider connect opencode --write
GEMINATION_PROVIDER_API_KEY=... bun run provider launch claude
GEMINATION_PROVIDER_API_KEY=... bun run provider launch codex
GEMINATION_PROVIDER_API_KEY=... bun run provider launch opencode
GEMINATION_PROVIDER_API_KEY=... bun run provider launch agy
bun run provider relay install --target all
```

```sh
curl --fail --silent --show-error \
  -H "Authorization: Bearer $GEMINATION_PROVIDER_API_KEY" \
  http://127.0.0.1:8083/v1/models
```

`bun run provider omp` 会在作用中的 OMP 代理文件夹安装 `extensions/gemination-provider.js`。OMP 平时启动时会加载此扩展，若 OMP 运行环境中有 `GEMINATION_PROVIDER_API_KEY`，就会查找并注册网关的模型。若 OMP 模型文件中已有兼容的 `providers.gemination` 项目，则原样使用且不修改文件。OMP 可能会将 `models.json` 移为 `models.yml`，请确认两者中实际存在的文件。若使用其他本地端口，请在 `provider serve` 与 `provider omp` 指定相同的 `--port`。若要变更以扩展注册的地址，请将受管理的扩展文件移出 `extensions` 文件夹后重新执行注册。若以模型文件注册，请修改该文件的 `providers.gemination.baseUrl`。既有的 HTTPS 网关可用 `bun run provider omp https://gateway.example/v1` 注册。MCP 工具请以下方的 `bun run connect omp` 连接。

---

## Gemini Agent 轨道

在保留现有 Gemini Web 浏览器网关及 `/v1/agents`·`/v1/interactions` 接口的同时，Gemination 还提供与 OpenAI 兼容的 Gemini Agent 轨道。

```sh
export GEMINI_API_KEY=...
export GEMINATION_AGENTS_ALLOW_PAID=1
export GEMINATION_AGENTS_API_KEY="$(openssl rand -hex 24)"
export GEMINATION_AGENT_ID=antigravity-preview-09-2026
bun run src/cli.ts agents serve --port 8084 --local-mcp
```

- `POST /v1/chat/completions` — 支持 `gemini-agents` 或 `gemini-agents:<agent-id>`（兼容旧别名 `gemini-agent`）、`Idempotency-Key` 幂等重放与 `: waiting` 心跳保活 SSE
- `POST /v1/responses` · `GET /v1/responses/<id>` · `POST /v1/responses/<id>/cancel` — OpenAI Responses API 文本输入/`instructions`、心跳保活 SSE、幂等重放、查询与取消
- `GET /v1/capabilities` · `/v1/models` — Bot Hub 契约校验与模型列表
- `GEMINATION_AGENT_TOOLS_FILE` — 配置 `google_search`、`url_context`、`code_execution` 与 `mcp_server` 工具
- `GEMINATION_AGENTS_LOCAL_MCP=1` 或 `--local-mcp` — 将 Gemination 的 20 个本地 MCP 工具以 `gemination_local` 暴露给远程代理，自动读取 `gemination.lock` 实时 HTTPS 隧道或 `config.publicUrl`，复用 1 小时有效期的 `gma_` OAuth 令牌（`state.json` 仅存哈希，`revoke` 即时失效），并启用提示词注入隔离（不可信输出定界符与系统护栏）、工作区隔离、Secret Shield 与审计日志；`agents serve` 同时支持 `--key-file`、`--config-dir`、`--profile` 与 `<configDir>/agents.key`
- `GEMINATION_BOTHUB_MCP_URL` + `GEMINATION_BOTHUB_PEER_KEY_FILE` — 通过 Bot Hub 远程 MCP 实现多机器人协作通信
- **Gemini Agent 2CLI**：`gemi status --agent`、`gemi ask --agent`、`gemi repl --agent`、`gemi ask -m gemini-agents:<id>`（默认端口 `8084`）

详细配置与 Bot Hub 连接请参阅 [docs/agent-track.md](docs/agent-track.md)。

---

## Oh My Pi（omp）子代理集成

一次 `bun run connect omp` 会同时注册三项（全部带有 `managed-by: gemination connect omp` 标记，因此 `bun run connect remove omp` 只会删除自己的文件）：

| 对象 | 路径 | 角色 |
| --- | --- | --- |
| MCP 服务器 | `~/.omp/agent/mcp.json`（`mcpServers.gemination`，`type: "stdio"`） | `mcp__gemination__*` 工具 15 种 ＋ 轮换 3 种 |
| 子代理 | `~/.omp/agent/agents/gemination.md` | 以 `agent: "gemination"` 委派主机工作（仅读取工具 ＋ MCP，无自身 spawn） |
| 指引分类 | `~/.agents/skills/gemination/SKILL.md` | `skill://gemination`／`/skill:gemination` — 工具契约、委派格式、omp-superkit 组合、模型提示 register |

确认运行：

```sh
bun run connect omp        # 注册（既有 mcp.json 会备份为 .gemination.bak）
bun run connect status     # 确认 omp：已注册（最新）
# 在 omp 会话中 /mcp reload → 显示 mcp__gemination__*，task 工具出现 agent: "gemination"
```

- omp 配置位置依 `PI_CODING_AGENT_DIR` → `PI_CONFIG_DIR`／`OMP_PROFILE` 顺序决定。技能一律安装到 `~/.agents/skills/`（omp `agents` provider 扫描的根目录）。
- 与 superkit 的组合：规划·工作流（`/super`、`/super-plan`、`/super-run`、`/super-loop`、`/super-graph`、`/super-research`、`/superstack`）交给 superkit，主机执行交给 gemination。规划留在主线程，只把主机切片交给 `gemination` 子代理。
- 注册的 bun 路径是 `PATH` 中的 `bun`（例如 `/opt/homebrew/bin/bun`），因此 brew 升级后仍可维持。

---

## Google Antigravity（agy）集成

一次 `bun run connect agy`（或 `connect antigravity`）即可注册 stdio MCP。

| 项目 | 值 |
| --- | --- |
| 配置文件 | `~/.gemini/config/mcp_config.json`（`mcpServers.gemination`） |
| 读取时机 | **应用启动时** — 注册后需完全退出 Antigravity 再重新启动，工具才会出现 |
| 确认 | 对话中显示 gemination 工具 15 种（`local_info`、`read_file`、`undo_file`、`trash_file`、`move_file`、`run_command`、`git_inspect` 等）＋ 轮换 3 种 |

注意事项：

- Antigravity 2.36.0 的语言服务器实际只读取上述单一路径。`~/.gemini/antigravity/mcp_config.json` 在此版本不会被打开，写入该处即使注册也不会出现工具。
- 此文件与其他 MCP 服务器（例如 `rea`）共享。注册只新增·替换 `gemination` 键，其余服务器与最上层键保持不变。既有文件会备份为 `mcp_config.json.gemination.bak`。
- 解除：`bun run connect remove agy` — 只删除 `gemination` 键并保留其他服务器。
- Gemini CLI（`connect gemini-cli`）因个人 Google 账号路径已废止，有时只会显示「migrate to Antigravity」提示。此时请改用 `agy`。

---

## 许可证

[MIT License](LICENSE)
