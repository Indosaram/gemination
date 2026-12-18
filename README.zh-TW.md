[English](README.en.md) | [日本語](docs/i18n/README.ja.md) | [한국어](README.md) | [简体中文](README.zh-CN.md) | **繁體中文**

# Gemination — Gemini Web → 本機 PC MCP 連接器

`gemination` 是一個本機 MCP 伺服器。透過 [gemini.google.com](https://gemini.google.com) 官方的 **MCP 連接器（Custom Connector）**，你可以從網頁對話視窗控制本機 PC（**macOS · Windows · Linux**）上的檔案、搜尋、Git、Shell 指令與背景程序。

- **跨平台原生支援（macOS · Windows · Linux）**：使用同一份程式碼支援 macOS 的 Finder／`.command`、Windows 的 PowerShell／`winget`／`.bat`／啟動程式，以及 Linux 的 `zenity`／`kdialog`／`systemd --user`／`start-ui.sh`。
- **遵循官方協定**：內建無狀態 **Streamable HTTP**（`/mcp`）＋ **OAuth 2.1**（RFC 9728 Protected Resource Metadata、RFC 8414 Authorization Server Metadata、RFC 7591 Dynamic Client Registration、PKCE `S256`、RFC 8707 Resource Indicators）。
- **內建通道方式選擇介面**：啟動時可選擇 **Tailscale Funnel（不需自有網域、免費固定 HTTPS）**、**Cloudflare Quick Tunnel（立即取得臨時 HTTPS）** 或 **自有 HTTPS 網址（自有網域／Named Tunnel）**。
- **雙埠本機安全邊界**：對外通道連入的 MCP 埠（`3847`）與僅限本機的 Studio 管理介面埠（`3848`）分開，並提供工作區隔離（阻擋懸空符號連結）、敏感路徑阻擋（含各 OS 的憑證／鑰匙圈／瀏覽器設定檔）、一次性本機擁有者核准 PIN（`scrypt` 雜湊）、Secret Shield 與 JSONL 稽核記錄。
- **四種語言的 Studio 介面**：韓文、英文、繁體中文、簡體中文，可於頂端列切換，並記住於 `localStorage`。

---

## 重要說明：韓國地區的 `gemini.google.com` 自訂應用程式（Custom Apps）限制與解決方式

依 Google 目前政策，**`gemini.google.com` 網頁對話的「自訂應用程式（Custom Apps／自訂連接器）」功能僅限美國（US）地區、英文設定、年滿 18 歲的個人 Google 帳號**，因此在韓國地區／韓文帳號可能看不到選單，或選單呈停用狀態。

Gemination 為韓國地區提供兩種連線方式。

1. **韓國地區即時整合 — `stdio` MCP ＋ 一鍵用戶端註冊（`bun run connect`）**：
   - 不需對外 HTTPS 通道（Tailscale／Cloudflare），也不需網頁「自訂應用程式」設定，即可直接連上本機的 **Gemini CLI（`@google/gemini-cli`）**、**Claude Desktop**、**Cursor**、**Oh My Pi（omp）**、VS Code／Antigravity 等。
   - 特別是 Google 官方的 **Gemini CLI**，使用**韓國個人 Google 帳號登入**即可不受地區限制、立即使用 15 個本機 MCP 工具。
   ```sh
   npm install -g @google/gemini-cli   # （若尚未安裝）
   bun run connect gemini-cli           # 自動寫入 ~/.gemini/settings.json（也可在 Studio UI 一鍵完成）
   gemini                               # 以個人 Google 帳號登入後輸入 /mcp 確認連線
   ```
2. **韓國 `gemini.google.com` 一般網頁對話用的 Context Pack ＋ Developer Mode**：
   - 在 Gemination Studio UI 的**任務提示啟動器**中開啟「自動附加檔案樹 ＋ Git diff」，套用 Secret Shield 的內容會連同提示一起複製到剪貼簿，可直接貼到韓國的 `gemini.google.com` 對話視窗。
   - 美國／英文帳號或可存取 Developer Mode 的帳號，也可透過 HTTPS 通道（`Tailscale Funnel`／`Cloudflare Quick Tunnel`）搭配 [gemini.google.com/devmode](https://gemini.google.com/devmode) 使用官方的 Streamable HTTP ＋ OAuth 2.1 連接器。

---

## 安裝與快速開始（macOS · Windows · Linux）

需求：[Bun](https://bun.sh) 1.4+（**macOS · Windows · Linux** 皆支援）

```sh
git clone https://github.com/remorser58/gemination.git
cd gemination
bun install --frozen-lockfile
```

依你要用的通道，只需準備**下列其中一種**（兩者都不需要自有網域）：
- **想要固定位址（推薦）**：[Tailscale](https://tailscale.com)
  - macOS：`brew install --cask tailscale` 或 App Store
  - Windows：`winget install Tailscale.Tailscale`
  - Linux：`curl -fsSL https://tailscale.com/install.sh | sh`
- **想不註冊、不設定就直接試用**：`cloudflared`
  - macOS：`brew install cloudflared`
  - Windows：`winget install Cloudflare.cloudflared`
  - Linux：套件管理員，或 `github.com/cloudflare/cloudflared/releases`

### 方式 A · 用 Gemination Studio GUI 開始（推薦）

在檔案總管／Finder 中雙擊對應 OS 的啟動檔，或在終端機執行 `bun run gui`：

- **macOS**：在 Finder 中雙擊 **[Start-Gemination-UI.command](Start-Gemination-UI.command)**（或 `./start-ui.sh`）
- **Windows**：在檔案總管中雙擊 **[Start-Gemination-UI.bat](Start-Gemination-UI.bat)**
- **Linux**：`./start-ui.sh` 或 `bun run gui`

```sh
bun run gui
```

- **首次啟動自動準備**：啟動腳本會在未安裝 Bun 時引導安裝（`brew`／官方腳本／PowerShell `irm bun.sh/install.ps1 | iex`），並在首次執行時自動處理 `bun install`、預設工作資料夾與 PIN 發行。（若先前已儲存 Tailscale Funnel 或固定網址，重新開啟 GUI 時會自動重新連線。）
- **專用瀏覽器設定檔登入**：在 Studio 的「連線與登入」畫面按下**用專用瀏覽器開啟 Gemini**，即可用所選的 Chromium 系列瀏覽器登入。通道請使用專用設定檔，不要使用平時的瀏覽器。
- **UI 內一鍵控制通道**：可直接在 UI 內選擇並開關 Tailscale Funnel／Quick Tunnel（含需重新註冊的提醒）／直接輸入網址。
- **工作區瀏覽與安全控制**：OS 原生資料夾選擇器（macOS Finder／Windows 檔案總管／Linux zenity·kdialog）、檔案與 Git diff 檢視（套用 Secret Shield）、即時工具稽核記錄，以及緊急權杖撤銷，全部集中於同一畫面。

### 方式 B · 直接用終端機 CLI 開始

- **macOS**：雙擊 **[Start-Gemination.command](Start-Gemination.command)** 或執行 `./start.sh`
- **Windows**：雙擊 **[Start-Gemination.bat](Start-Gemination.bat)** 或執行 `bun run up`
- **Linux**：`./start.sh` 或 `bun run up`

```sh
./start.sh    # macOS/Linux · 或 bun run up（含 Windows 的全 OS 通用）
```

執行後會先出現**通道方式選擇視窗**：

```text
  [1] Tailscale Funnel（推薦 · 免費固定 HTTPS · 不需自有網域）
  [2] Cloudflare Quick Tunnel（臨時 HTTPS · 不需帳號／網域）
      - 注意：伺服器重新啟動後網址每次都會改變，
        因此每次重新啟動都要重新註冊 gemini.google.com 連接器。
  [3] 自行輸入 HTTPS 網址（自有網域／Cloudflare Named Tunnel）
  [4] 僅限本機（127.0.0.1 · 不使用對外通道／測試用）
```

選擇後會依序完成依賴檢查、自動設定預設工作區根目錄（`~/Projects` 等）、發行 **Approval Code（`XXXX-XXXX-XXXX`）**、啟動 HTTPS 通道，並**自動將 `Gemini MCP URL` 複製到剪貼簿**。

---

## 通道方式比較（真的需要網域嗎？）

| 選項 | 自有網域 | 需要帳號 | 重新啟動後網址是否維持 | 特點 |
| --- | --- | --- | --- | --- |
| **1. Tailscale Funnel（推薦）** | **不需要**（免費 `*.ts.net`） | Tailscale 帳號 | **維持（固定）** | 只要向 Gemini 註冊一次，重新啟動後依然可用 |
| **2. Cloudflare Quick Tunnel** | **不需要**（`*.trycloudflare.com`） | **不需要** | **會改變（需重新註冊）** | 安裝後 5 秒內即可測試，但每次重新啟動都要重新註冊 Gemini 連接器 |
| **3. 自行輸入 HTTPS 網址** | 自有網域或自架伺服器 | 選用 | **維持（固定）** | 可連接 Cloudflare Named Tunnel／Caddy／Nginx 等 |

> **重要（使用 Cloudflare Quick Tunnel 時）**
> Cloudflare Quick Tunnel（`https://<random>.trycloudflare.com`）是一次性通道，**伺服器重新啟動後網址每次都會改變。**
> 因此每次重新啟動都要在 `gemini.google.com` 重新註冊連接器。若不想反覆重新註冊，請使用 **[1] Tailscale Funnel**。

---

新產生的核准碼支援韓文兩套式鍵盤、全形字元及省略連字號。既有核准碼與自訂 PIN 沿用原本的輸入規則。若 Studio 顯示缺少帳號輪替元件，請安裝 Rust 與 Cargo，再執行 `bun run core:build`。

## Tailscale Funnel 首次一次性設定（不需自有網域 · 美國／英文帳號或 Developer Mode 適用）

可用 `TAILSCALE_BIN` 指定 CLI 執行檔，以 `TS_SOCKET` 指定自訂的 tailscaled 通訊端路徑。狀態查詢與 Funnel 會使用同一個通訊端。

連線後若 `tailscaled` 重新啟動，Gemination 會在原位址和連接埠自動重新開啟 Funnel。復原期間 Studio 會顯示正在啟動。停止通道或切換模式會取消重試，且只關閉 Gemination 啟動的連線。

若已安裝並登入 Tailscale，即可在不需自有網域的情況下取得免費的固定 HTTPS 位址（`https://<裝置>.<tailnet>.ts.net`）。

1. 在使用的 OS（macOS／Windows／Linux）上安裝並登入 Tailscale。
2. 在 [Tailscale Admin Console → DNS](https://login.tailscale.com/admin/dns) 確認 **MagicDNS** 與 **HTTPS Certificates** 已啟用。
3. 在 `./start.sh` 或 Studio GUI 中選擇 **Tailscale Funnel**。
   - 若帳號尚未開啟 Funnel 權限，會顯示啟用連結（`https://login.tailscale.com/...`）。在瀏覽器開啟一次並按下 **Enable Funnel**，連線就會自動接續。

---

## `gemini.google.com` 連線方式

1. 登入 [gemini.google.com](https://gemini.google.com)。*（Google Workspace／學校帳號可能因管理員政策停用自訂連接器；個人 Google 帳號可正常運作。）*
2. 在左側選單依序點選 **Customize（自訂）** → **Connectors（連接器）** → **+ Custom**。
3. 在 **MCP Server URL** 輸入終端機或 Studio UI 顯示的 `https://.../mcp` 位址。
4. **Client ID／Client Secret** 欄位**留空**（會透過 Dynamic Client Registration 自動註冊）。
5. **Next** → 同意風險說明後按 **Connect** → 在 Google 帳號連結畫面按 **Agree and continue**。
6. 本機 `gemination` 核准畫面開啟後，輸入已發行的 **Local Owner Approval Code（`XXXX-XXXX-XXXX`）**，再按 **Approve Connection**。
7. 之後即可在 Gemini 對話中，透過 `@` 連接器或一般提示詞，指示它查詢／修改本機檔案與執行指令。

---

## 提供的便利功能

- **啟動時的通道與資料夾選擇視窗（`./start.sh`／`Start-Gemination.command`／`Start-Gemination.bat`）**：
  - 可選 `[1] Tailscale Funnel（推薦）`、`[2] Cloudflare Quick Tunnel`、`[3] 自行輸入 HTTPS 網址`、`[4] 僅限本機`
  - 在 `[s]` 選單中可一步設定 **OS 原生資料夾選擇彈出視窗**（macOS Finder／Windows 檔案總管／Linux zenity·kdialog）與**安全模式（唯讀）／開發模式**預設
  - 未安裝 `Tailscale`／`cloudflared` 時，會建議透過 OS 套件管理員（`brew`／`winget`）自動安裝，並自動以瀏覽器開啟 Tailscale Funnel 首次啟用連結
- **獨立埠的僅限本機 Studio UI（`http://127.0.0.1:3848/`）**：
  - 在與 MCP 埠（`3847`）分開、僅限 loopback 的埠（`port + 1`，預設 `3848`）上執行，確保對外通道與反向代理絕對無法觸及（以 `Host`、代理標頭、`Sec-Fetch-Site`、CSRF token 多重驗證）
  - MCP URL 一鍵複製、重新發行一次性核准 PIN、新增／刪除允許資料夾、寫入／Shell／機密遮罩即時切換、檢視最近工具稽核記錄、**一鍵緊急撤銷權杖（Revoke All）**
  - **連線狀態與待完成動作**：依「未連線 → 等待核准（已發行 PIN）→ 已發行權杖·等待工具呼叫 → 已連線（用戶端·時間）」順序顯示，被拒絕或未回應的核准顯示為「核准遭拒·已取消」。`待完成動作` 清單會依資料夾、寫入權限、連接器、對話設定中仍缺的步驟引導。連線記錄只保存在記憶體，重新啟動後會在下次工具呼叫成功時再次顯示 `已連線`。
  - **接續上次工作**：依設定檔記住最後核准的資料夾與 Gemini 對話網址於 `<設定資料夾>/studio-state.json`。啟動器會開啟該對話並複製提示；若無法寫入剪貼簿，會改以可選取的文字方塊顯示。對話網址可儲存、替換、刪除，或改為新對話。
  - **檔案操作收據**：`write_file`／`edit_file` 在修改檔案前，先在 `<設定資料夾>/file-receipts.jsonl` 將操作記為待處理，執行後留下收據（操作 ID、路徑、變更前後 SHA-256、位元組數、是否變更），並隨結果一併回傳。若待處理記錄寫入失敗，就不修改檔案。Studio 的最近檔案面板只顯示目前設定檔與核准資料夾的已完成收據。同一設定資料夾的設定檔會依序執行檔案變更，來自其他設定檔的重試也會與先前的操作記錄比對。若相同的新增／編輯請求重複送出，不會再次修改檔案，而會回報 `changed: false` 並以 `duplicateOf` 指向先前的操作。若檔案變更後收據寫入失敗，或程序中途結束，之後任何時候重送相同請求都不會再次修改檔案。若檔案與「未留下收據的最後一次變更」的起始內容與預期內容都不同（例如變更中途停止），則拒絕該檔案的後續新增／編輯；請先檢視檔案並以 `write_file` 覆寫即可繼續。若變更後立即檢查發現檔案內容與預期不同（例如 Gemination 以外的程式同時修改），則不留下收據並回傳錯誤。
- **執行中的終端機快速鍵**：
  - `c`（複製 MCP URL）· `p`（發行新 PIN）· `d`（開啟 Studio UI）· `g`（開啟 Gemini Web）· `r`（立即撤銷所有權杖）· `q`／`Ctrl+C`（結束）
- **自動機密遮罩（Secret Shield）**：
  - 在 `read_file`／`run_command`／本機預覽與稽核記錄中，自動偵測 OpenAI／Anthropic／GitHub／AWS／Google／Stripe／Slack 金鑰、`gma_`／`gmr_`／`gsec_` 權杖、Bearer 標頭、JWT、PEM 私密金鑰、含憑證的網址、`API_KEY=`／`PASSWORD=`／`PIN=` 設定值，替換為 `[... hidden]` 後才傳送與記錄（可用 `--no-secret-shield` 或在 UI 中關閉）。
- **穩定性與各 OS 的原生常駐**：
  - **對外 HTTPS 自我檢查**：通道啟動後立即自動確認外部 HTTPS 是否確實可達
  - **防止休眠（各 OS 原生）**：macOS（`caffeinate`）· Windows（`SetThreadExecutionState`）· Linux（`systemd-inhibit`）（可用 `--no-caffeinate` 關閉）
  - **防止重複執行鎖與自動切換埠**：阻擋同一設定檔重複執行，預設埠被佔用時自動改用可用埠
  - **多重設定檔與登入時自動啟動**：支援 `--profile <name>`、`bun run config`、`bun run service:install`（macOS LaunchAgent／Linux `systemd --user`／Windows 啟動程式 `.vbs`）

---

## 提供的 MCP 工具（15 種）

| 工具 | 說明 | 權限 |
| --- | --- | --- |
| `local_info` | 查詢主機 OS／架構、允許根目錄（`roots`／`readonlyRoots`）、功能旗標、執行中程序數 | 讀取 |
| `list_directory` | 查詢允許根目錄內的目錄清單（`recursive`、`maxDepth`、`limit`） | 讀取 |
| `read_file` | 讀取 UTF-8 文字檔的行範圍（自動阻擋二進位與超大檔案） | 讀取 |
| `write_file` | 建立、覆寫、追加檔案（`--read-only` 時阻擋） | 寫入 |
| `edit_file` | 精確替換文字區塊（支援 `replaceAll`） | 寫入 |
| `undo_file` | 還原 `write_file`·`edit_file`·`trash_file`·`move_file` 變更前的快照、取消已建立檔案的刪除，並查詢收據 | 寫入 |
| `trash_file` | 即使沒有 Shell（`--no-shell`）也能在快照備份與收據記錄後安全刪除既有檔案（可用 `undo_file` 還原） | 寫入 |
| `move_file` | 即使沒有 Shell（`--no-shell`）也能在允許的寫入根目錄內移動／重新命名檔案（移動前自動保存快照） | 寫入 |
| `search_files` | 以 `rg` 為基礎（未安裝時使用純 TS 後備）的內容／檔名搜尋 | 讀取 |
| `run_command` | 在允許根目錄內執行 Shell 指令（逾時與輸出入位元組上限） | 執行 |
| `start_process` | 將長時間執行的建置／測試／伺服器以背景程序啟動 | 執行 |
| `poll_process` | 查詢背景程序狀態與增量的 stdout／stderr | 讀取 |
| `stop_process` | 停止背景程序（`SIGTERM`／`SIGKILL`） | 執行 |
| `list_processes` | 列出本次工作階段啟動的背景程序 | 讀取 |
| `git_inspect` | 唯讀的 `status`、`diff`、`log`、`branch` 檢查 | 讀取 |

另外提供 3 種帳號輪替工具（前述 15 種的輸出入契約維持不變）：

| 工具 | 說明 | 權限 |
| --- | --- | --- |
| `accounts_status` | 使用中帳號、各帳號最後成功／失敗／冷卻、`waiting_for_quota` 狀態 | 讀取 |
| `accounts_wait_ready` | 輪詢直到出現可用帳號，超過上限時回傳 `retry_after` 錯誤 | 讀取 |
| `work_context` | 以工作鍵為單位查詢／記錄脈絡（進度摘要、開啟檔案、執行緒、帳號交接） | 寫入 |

---

## 安全模型摘要

1. **Loopback 綁定與管理埠分離**：MCP／OAuth（`3847`）與 Studio 管理 UI（`3848`）皆只綁定 `127.0.0.1`，通道只連到 MCP 埠，因此管理 API（`/_local/*`）不會被外部或反向代理觸及。
2. **OAuth 2.1 ＋ 一次性擁有者 PIN 同意**：所有 `/mcp` 呼叫都需要有效的 Bearer 權杖，瀏覽器同意時需以 `scrypt` ＋ `timingSafeEqual` 驗證的一次性 PIN（核准後立即作廢並輪替，全域 5 次／5 分鐘失敗鎖定）。
3. **權杖／機密雜湊儲存**：`~/.config/gemination/state.json`（`0600`）不儲存原始權杖、PIN 或機密，只記錄雜湊。
4. **Redirect URI 白名單**：DCR 與授權請求只允許 Google 官方 OAuth 重導主機（`oauth-redirect.googleusercontent.com`、`oauth-redirect-sandbox.googleusercontent.com`、`oauth-redirect-test.googleusercontent.com`、`vertexaisearch.cloud.google.com`）與本機測試位址（`127.0.0.1`、`localhost`），含片段（`#`）或 userinfo 的 URI 一律拒絕。
5. **工作區隔離 ＋ 懸空符號連結與敏感路徑阻擋**：以 `lstatSync`·`readlinkSync`·`realpathSync` 阻擋利用損壞符號連結的逃逸，並阻擋 `~/.ssh`、`~/.gnupg`、`~/.aws`、`~/.kube`、`~/.docker`、`~/.npmrc`、`~/.netrc`、`~/.git-credentials`、`~/.config/{gh,gcloud,gemination}`、`~/Library/Keychains` 與 Chrome 使用者資料的存取。
6. **最小權限旗標與注意事項**：`checkCommandSafety` 是防止誤觸破壞性指令的護欄，並非 OS 層級沙箱。處理不受信任的儲存庫時，建議使用**安全模式（`--read-only --no-shell`）**。在 `--no-shell` 模式下，除 `rg`／`git` 以外的外部執行選項會被阻擋，Git 會作為儲存庫資訊讀取的檔案寫入也會被阻擋。範圍包含 `.git` 資料夾內的檔案（`config`·`hooks`·`commondir`·`info/attributes` 等）、`.git` 檔案，以及寫入後 Git 會辨識為儲存庫的資料夾（`HEAD` 與 `objects`·`refs`，或 `HEAD` 與 `commondir`，不考慮檔案／資料夾型態）內的檔案；名稱比對忽略大小寫與 NTFS 資料流標記。`git_inspect` 不論模式，都不會執行儲存庫設定（本機／工作樹範圍及其包含的檔案）中定義的篩選指令（`filter.<名稱>.clean`·`smudge`·`process`），而若有無法讀取名稱的篩選器，則不進行檢查。全域／系統設定的篩選器（例如 Git LFS）仍會套用。
7. **稽核記錄與立即撤銷**：所有工具呼叫都會在機密遮罩後記錄到 `~/.config/gemination/audit.jsonl`，並可用 `bun run revoke` 或 UI 立即撤銷所有有效權杖。

---

## CLI 指令

HTTP 和一般 `stdio` 保留現有 MCP 工具。僅對可信任的本機用戶端，執行 `bun run stdio --code-mode` 可在本次啟動中使用 `search_tools` 和 `execute_code`，透過 Bun 的 TypeScript、JavaScript 或已安裝的 Python 3 批次操作。**程式碼以目前系統使用者的權限執行。** 需要寫入與 Shell 權限，且不能設定唯讀根目錄。指令碼逾時後，已啟動的工具操作可能繼續執行。

```sh
bun run gui                                       # Gemination Studio GUI ＋ 本機 MCP 一鍵整合 ＋ Chrome 登入
bun run connect gemini-cli                        # 韓國地區專用 Gemini CLI stdio MCP 自動註冊（不需通道）
bun run connect agy                               # Google Antigravity stdio MCP 自動註冊（~/.gemini/config/mcp_config.json，需重新啟動）
bun run connect omp                               # Oh My Pi（omp）stdio MCP 自動註冊（~/.omp/agent/mcp.json）
bun run connect claude-desktop                    # Claude Desktop stdio MCP 自動註冊
bun run connect cursor                            # Cursor stdio MCP 自動註冊
bun run stdio                                     # 直接執行 MCP stdio 伺服器（JSON-RPC over stdin/stdout）
bun run up                                        # 通道選擇視窗 ＋ 自動初始化 ＋ Studio UI 說明 ＋ 複製網址
bun run setup                                     # 工作資料夾（Finder 選擇）·安全模式·預設通道精靈
bun run start:tailscale                           # 不顯示選擇視窗，直接啟動 Tailscale Funnel
bun run start:quick                               # 不顯示選擇視窗，直接啟動 Cloudflare Quick Tunnel
bun run serve:local                               # 不使用通道，僅本機（127.0.0.1）執行
bun run config get                                # 查詢目前設定 JSON
bun run config read-only on                       # 切換為安全模式（阻擋寫入）
bun run config add-root ~/MyProject               # 新增允許寫入的資料夾
bun run config add-readonly-root ~/ReferenceRepos  # 新增唯讀參照資料夾（支援上層讀取／下層寫入的分層）
bun run service:install                           # 登入 OS 時自動背景啟動註冊（LaunchAgent／systemd／Startup）
bun run service:status                            # 確認背景服務與執行狀態
bun run service:uninstall                         # 解除背景自動啟動
bun run src/cli.ts up --profile work              # 以獨立設定檔（`work`）獨立執行
bun run src/cli.ts serve --tunnel none --public-url https://gemination.yourdomain.com
bun run credentials --rotate-pin                  # 重新發行核准 PIN
bun run credentials --rotate-static-client        # 重新發行手動／Enterprise 用的靜態 Client ID／Secret
bun run revoke                                    # 撤銷所有已發行的 OAuth 權杖
bun run doctor                                    # 檢查 Bun、Tailscale、cloudflared、caffeinate、rg、git 與埠
bun run typecheck && bun test tests               # 型別檢查與測試
bun run core:build                                # 建置 Rust rotation-core 側車（僅首次，之後自動）
                                                  # 更新後若出現側車協定錯誤請重新執行；若使用 GEMINATION_ROTATION_CORE，請改為新路徑後重新啟動
bun run core:test                                 # Rust 核心單元測試
bun run core:bench                                # 帳號選擇／冷卻／脈絡熱路徑基準測試
```

### 2cli 直接呼叫（`gemi` / `gemination ask|repl|status`）

可在腳本或終端機中直接呼叫本機模型閘道（`http://127.0.0.1:8083/v1`）或 Gemini Agent 軌道（`http://127.0.0.1:8084/v1`）（詳見[技能文件](skills/gemination-cli/SKILL.md)）。

```sh
bun run install-cli --json                        # 安裝 ~/.local/bin/gemi 與 gemination 啟動腳本
export GEMINATION_PROVIDER_API_KEY="your-key"     # Gemini Web：或使用 --key-file / ~/.config/gemination/provider.key
gemi status --json                                # Gemini Web：查詢 /v1/capabilities、/v1/models、/v1/pool
gemi ask --json "總結目前工作"                     # 單次提問（自動附帶 Idempotency-Key）
git diff | gemi ask -f src/cli.ts --json "審查"   # 組合 stdin 與 -f 檔案附件
gemi ask -s my-work -a work --json "繼續回答"     # 指定工作階段/帳號，並可用 -o 儲存輸出
gemi repl -m gemini-web                           # Gemini Web 互動式 REPL（/model, /account, /session, /new, /status）

export GEMINATION_AGENTS_API_KEY="agent-key"      # Gemini Agent：或使用 --key-file / ~/.config/gemination/agents.key
gemi status --agent --json                        # Gemini Agent：查詢 /v1/capabilities、/v1/models
gemi ask --agent --json "整理目前工作區"            # Gemini Agent 單次提問（預設模型 gemini-agents，連接埠 8084）
gemi ask -m gemini-agents:my-agent --json "繼續"  # 模型前綴也會自動選擇 Agent 軌道
gemi repl --agent                                 # Gemini Agent 互動式 REPL（/new 清空本機紀錄）
```

### 網頁多帳號輪替

某個 Google 帳號達到額度或遭封鎖時，會改用下一個帳號。一個帳號 = 一個設定檔
（`~/.config/gemination/profiles/<name>`）= 一個瀏覽器設定檔，也可以把已登入的瀏覽器設定檔直接連到帳號
（不會讀取或複製 Cookie 與工作階段檔案）。

```sh
bun run src/cli.ts profiles discover              # 列出已登入的 Chrome／Brave／Edge／Safari 設定檔（唯讀）
bun run src/cli.ts profiles add work --profile-ref Chrome:Default   # 新增帳號 ＋ 連接既有設定檔
bun run src/cli.ts profiles list                  # 帳號清單（active／selected／冷卻）
bun run src/cli.ts profiles status --json         # 狀態：active、selected、各帳號成功／失敗／冷卻、next_retry_at
bun run src/cli.ts profiles rotate on|off         # 開啟／關閉輪替
bun run src/cli.ts profiles success work          # 回報實際請求成功（停留在該帳號）
bun run src/cli.ts profiles failure work --text "usage limit reached"   # 回報失敗 → 自動分類訊號
bun run src/cli.ts profiles wait                  # 全帳號冷卻時輪詢至恢復（上限預設 10 分鐘）
bun run src/cli.ts profiles open work             # 以該帳號的瀏覽器開啟 Gemini Web
```

失敗訊號只依實際回應判斷：額度／配額超限、429、登入過期、驗證碼／封鎖。成功時會停留在該帳號，
不會因非失敗原因切換。若所有帳號都在冷卻，會從 60 秒起以指數退避（上限 15 分鐘）輪詢恢復，
超過等待上限時回傳明確錯誤並附上 `retry_after`（MCP：`accounts_wait_ready`）。同一設定資料夾的帳號在
`work_context` 中共用相同工作鍵。在 CLI 以 `profiles failure <帳號> --work-key <工作鍵>` 交接後，
可從新設定檔的 MCP 以該鍵接續。舊版本在各設定檔儲存的記錄也會接續到共用記錄。

詳細架構與 UI 設計請參閱 [docs/architecture.md](docs/architecture.md) 與 [docs/design.md](docs/design.md)。
本 README 的其他語言版本：[한국어](README.md) · [English](README.en.md) · [简体中文](README.zh-CN.md)。

---

## OpenAI 相容模型閘道

### 多帳號 API 池與代理綁定

`provider serve --pool <JSON 檔案>` 可將最多 32 個隔離帳號接入同一個 API。Chromium 帳號支援固定 HTTP、HTTPS 或無認證 SOCKS5 代理；請求狀態不明時不會自動更換帳號重新生成。先執行 `provider validate --pool <檔案>`，再用 `provider login --pool <檔案> --account <別名>` 登入。`provider pool-status` 提供不含憑證的狀態與復原提示。

此設定與 Studio 的手動帳號輪換分開。並行、重播、代理認證及重新啟動步驟請見[帳號池指南](docs/provider-pool.md)和[範例 JSON](docs/provider-pool.example.json)。下文的網路共用冷卻適用於預設網路路徑；明確指定的代理依正規化端點共用冷卻。

Gemination 模型閘道在本機 `http://127.0.0.1:8083/v1` 提供 OpenAI 相容 API。請在下載 Gemination 發行原始碼並完成上述安裝程序的資料夾中執行下列指令。

### 不使用 Aside，直接用 Chrome·Edge·Brave·Chromium 執行

在 macOS·Windows·Linux 上使用已安裝的瀏覽器，不會額外下載瀏覽器或 WebDriver。**請勿連接平時的設定檔**，而是如下在 Gemination 專用設定檔中，只用**指定的一個** Google 帳號親自登入。登入時請勿開啟偵錯。

```sh
export GEMINATION_BROWSER=chrome                 # 也可用 edge、brave、chromium
export GEMINATION_GOOGLE_ACCOUNT='you@example.com'
export GEMINATION_PROVIDER_API_KEY="$(bun -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')"
bun run provider build-browser                   # 以此版本的閘道重新建置（需要 Go 1.23 以上）
bun run provider login                           # 親自登入後，將這個專用瀏覽器完全結束
bun run provider serve                           # 預設：視窗模式
```

在第二個終端機以相同 API 金鑰執行 `bun run provider omp`。PowerShell 請以 `$env:GEMINATION_BROWSER = 'edge'` 設定，而非 `export`。請勿與既有 Aside 設定一起使用。可以保留 Aside 服務，只要**在新程序的環境中**移除 `GEMINATION_ASIDE_PROFILE` 即可。

| 設定 | CLI | 用途 |
|---|---|---|
| `GEMINATION_BROWSER` | `--browser chrome\|edge\|brave\|chromium\|ego-lite` | 在所選產品的標準安裝路徑中尋找執行檔。`ego-lite` 僅支援 macOS·Windows。 |
| `GEMINATION_CHROME_BIN` | `--browser-bin <路徑>` | 不自動探索，直接指定已安裝的執行檔。登入與執行請使用同一檔案。 |
| `GEMINATION_BROWSER_PROFILE_DIR` | `--browser-profile-dir <絕對路徑>` | 預設為 Gemination 設定資料夾內的 `browser-profile`。若要使用其他位置，請指定尚不存在的路徑，Gemination 會以本人專用權限建立（macOS·Linux 也接受空目錄）。 |
| `GEMINATION_BROWSER_HEADLESS=0` 或 `1` | `--headed` 或 `--headless` | 預設為 `0`（視窗）；登入一律在視窗中進行，與此設定無關。 |
| `GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION=1` | 無 | 預設關閉。僅在只有你使用的 Mac 上跳過下列兩項位置檢查。開啟後每次執行都會警告。 |

CLI 優先於環境變數。具名的 Gemination 設定檔可用 `bun run src/cli.ts profiles open <名稱> --browser chrome` 登入，再以 `bun run provider serve --profile <名稱> --browser chrome` 使用。Studio 的**用專用瀏覽器開啟 Gemini** 也使用相同的瀏覽器設定。若保留登入視窗不關，專用設定檔就無法同時開啟。[從 Chrome 136 起，預設設定檔不會套用遠端偵錯。](https://developer.chrome.com/blog/remote-debugging-port)

請將獨立的專用目錄放在 MCP 工具已核准工作資料夾的**外部**。即使放在其中，MCP 檔案工具（讀取·寫入·編輯·還原·清單·搜尋）與 Studio 檔案檢視也不會開啟或顯示 Gemination 標示的專用設定檔內檔案，無論位置為何。`git_inspect` 與 Studio 的 Git·脈絡檢視也會把儲存庫內的專用設定檔從狀態與變更中排除。資料夾被移動或刪除後，殘留在 Git 索引或最後提交中的設定檔（含專用標示檔或 Chromium `Local State` 的資料夾）仍會持續排除。透過 Shell 工具（`run_command`、`start_process`）執行的指令，以及 OMP 等用戶端自身的讀取·Shell 工具，不受此保護；這類工具可以讀取專用設定檔，或以該設定檔開瀏覽器操作已登入工作階段。閘道在每次請求時都會執行 Gemination 工作目錄（`src`、`node_modules`）中的程式碼，因此能修改這些檔案的寫入工具也可能觸及該工作階段。若要讓 Gemini 無法觸及此工作階段，請以 `--read-only --no-shell` 執行並使用沒有自身檔案·Shell 工具的用戶端，或將閘道（`provider serve`）改用另一個 OS 帳號執行，且使用只有該帳號能修改的工作目錄與 Bun。請將 Gemination 工作目錄放在已核准工作資料夾之外。首次連接既有的 Gemination `browser-profile` 時，請以 `provider login` 開啟後結束。以任意既有設定檔或不同執行檔準備的目錄，閘道不會接手。

由於已登入的工作階段會進入此資料夾，首次使用時會收緊權限，使其他使用者無法開啟（macOS·Linux `chmod 700`；macOS 也會清除上層資料夾繼承的存取控制清單（ACL））。Windows 只使用 Gemination 從一開始就建立為本人·Administrators·SYSTEM 專用的資料夾，不接受既有的空資料夾（既有 `browser-profile` 除外）。若此資料夾或上層資料夾為其他使用者所有則拒絕，Windows 上也會檢查資料夾內所有項目的擁有者，且任一深度若有連結（如 junction）即拒絕。Windows 上若此檢查超過 30 秒，會停止執行並提示改用新目錄。macOS·Linux 允許 root 擁有的上層資料夾。Windows 允許 Administrators·SYSTEM·TrustedInstaller 擁有的上層資料夾。若之後變成其他使用者可開啟（含 macOS ACL 允許項目），會停止執行。閘道在每次請求開啟瀏覽器前都會再次進行相同檢查。若請求期間被拒絕，會在不送出任何內容的情況下回覆 `503 browser_profile_refused`，並在閘道重新啟動時顯示拒絕原因。期間可能有人修改過，請不要還原權限繼續使用，而是建立新目錄並登入一次。

專用設定檔的位置也會檢查。若任一上層資料夾可被其他使用者新增·刪除·重新命名項目，則拒絕。macOS·Linux 會拒絕可被其他使用者或群組寫入的上層資料夾，但排除 `/tmp` 等具固定位元的資料夾，因為群組是否與其他帳號共用、Linux 的 POSIX ACL 是否允許寫入，無法只憑權限位元判斷。macOS 也會檢查 ACL 允許項目。Windows 會檢查上層資料夾的存取控制清單。在磁碟區根目錄，因為所有已登入使用者預設都有新增資料夾權限，因此允許。不存在的上層資料夾由 Gemination 建立：Windows 上以與設定檔相同的權限，macOS 上則不繼承 ACL。在 macOS 上，開啟[「忽略此磁碟區的擁有權」](https://support.apple.com/zh-tw/guide/mac-help/mchlp1204/mac)的外接磁碟會遭到拒絕，因為該 Mac 上的所有使用者都能開啟其檔案。無法確認磁碟設定時也會拒絕。在忽略擁有權期間於該磁碟建立的設定檔與上層資料夾，即使之後重新開啟擁有權，仍可能被其他使用者開啟；請在開啟擁有權後建立新目錄並登入一次。

若在只有你使用的 Mac 上確實必須使用這類磁碟，可用 `GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION=1` 跳過這兩項檢查（磁碟區擁有權、可修改上層資料夾的人）。開啟此設定即放棄「其他已登入使用者，或以該帳號執行的程式，無法讀取或替換含已登入 Google 工作階段之設定檔」的保證。請勿在有多人使用帳號的 Mac 上開啟。開啟後每次執行都會留下警告，且 `1` 以外的值會被拒絕。macOS 以外的系統不會跳過檢查。

閘道只在請求期間透過 CDP（Chrome DevTools Protocol）管道操作專用瀏覽器。不會開啟偵錯 TCP 埠，也不會匯入登入 Cookie 或憑證檔案。`/u/0/app` 只是起始位址。帳號顯示·對話·模式·撰寫內容會從實際送出的頁面確認，回應確認與模式還原由下方 Aside 路徑相同的頁面程式負責。

**無頭模式只在 Google 允許時運作。** 在視窗中登入後可嘗試 `bun run provider serve --headless`。`/sorry/`·CAPTCHA 會以 `429 google_sorry_cooldown` 中止。登入·額外驗證畫面會以 `403 browser_login_required` 中止。請勿重試；冷卻期間請先等待，再於專用視窗確認狀態。不做 UA 偽裝、驗證碼破解、帳號切換，或自動以視窗模式重送。視窗中運作正常也不保證無頭登入可行。

**ego lite（macOS·Windows）：** 安裝[官方應用程式](https://github.com/citrolabs/ego-lite#quick-start)，並在上述範例的 `provider login` **之前**設定下列兩項。以 `GEMINATION_BROWSER=ego-lite` 選擇產品，並在 `GEMINATION_BROWSER_PROFILE_DIR` 放入與 Chrome 資料夾不同的新絕對路徑。首次視窗開啟時**跳過 Chrome 資料匯入**，以指定的單一帳號登入後結束專用應用程式。登入與 `serve` 使用相同設定。

預設安裝會自動尋找執行檔。若安裝在外接磁碟或自訂路徑，請在 `GEMINATION_CHROME_BIN` 放入 macOS 應用程式本體 `ego lite.app/Contents/MacOS/ego lite` 或 Windows `Citro Labs\ego lite\Application\ego.exe` 的完整路徑。`ego-browser` 是獨立指令而非應用程式本體，請勿指定。Linux 沒有 ego lite 應用程式。[實際應用程式驗證範圍請見發行說明](docs/release-notes-chromium.md)。

**ABKit** 透過 `GEMINATION_BROWSER=abkit` 為 `provider serve` 和 `provider login` 啟用 [ABKit](https://github.com/stencil-hq/abkit)（通訊協定版本 2 以上）。預設使用 `~/.o2/lib/abkit/ABHost`。`GEMINATION_ABKIT_BIN` 指定執行檔，`GEMINATION_ABKIT_DATA_DIR` 指定專用資料目錄，`GEMINATION_ABKIT_PROFILE` 指定其中的設定檔名稱。macOS 使用者可透過 `provider login --browser abkit` 開啟 ABView 登入，完成後請關閉視窗。[帳號集區](docs/provider-pool.md)中每個帳號必須使用獨立的設定檔。同一帳號的並行請求共用一個 ABHost，各自使用獨立分頁。

### 使用在 Aside 登入的 Gemini Web 帳號

在 Aside 登入 Gemini Web 後，於 `aside host profiles --host local` 確認要使用的設定檔 ID。需要 Go 1.23 以上。若 Aside 或 Go 不在 `PATH` 中，請在 `GEMINATION_ASIDE_BIN` 或 `GEMINATION_GO_BINARY` 指定執行檔的絕對路徑。

```sh
export GEMINATION_ASIDE_PROFILE='<your-aside-profile-id>'
export GEMINATION_GOOGLE_ACCOUNT='you@example.com'
export GEMINATION_PROVIDER_API_KEY="$(bun -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')"
bun run provider build-browser
bun run provider omp
bun run provider serve
```

請將帳號值改為你自己的，並在伺服器與用戶端環境設定相同的 API 金鑰。PowerShell 請以 `$env:變數名 = '值'` 設定。若使用 `--config-dir` 或 Gemination 的 `--profile`，請在建置與執行時給予相同選項。

Gemination 將請求專用分頁設為 1280×900，並透過可見的 Google 帳戶選單核對電子郵件地址。即使頂端按鈕隱藏，也能辨識左下角的帳戶連結。若無法確認帳戶或顯示的電子郵件地址不一致，就不會傳送。在保護模式下，新對話還需顯示對話清單，以確認訊息的去向。

伺服器啟動後，可用 `omp models gemination` 確認模型並以 `omp --model gemination/gemini-web` 選擇。若無額外設定，`gemini-web` 會使用 Aside 的 Gemini Web 中所選模型。支援文字與函式呼叫，`stream: true` 會於網頁回應完成後送出 SSE。若回傳 `browser_failed`，請在 Aside 確認設定檔與登入帳號。若 Gemini 回應未在時限內完成，會回傳 504 `browser_timeout`。瀏覽器工作階段失敗的回應（`browser_failed`、`browser_timeout`、`browser_canceled`、`invalid_browser_tool_reply`，以及處理中的 429 `browser_busy`）會附上 `X-Should-Retry: false`，避免用戶端自動重送，因為提示可能已送出。

Gemination 也支援 Gemini 的新版輸入表單，僅讀取緊接在已送出問題之後且已完成的回覆內文。如果表單已有草稿，Gemination 會保留草稿並傳回 `409 conversation_mismatch`。再次傳送前，請先在 Gemini 確認上一個問題是否已送出。

多行提示會保留換行。若送出前輸入內容發生變化，Gemination 會停止傳送。即使回覆延遲出現，也會等待回覆完成，不會重複傳送。

`response_format` 支援 `text`、`json_object` 與 `json_schema`，在生成完成後驗證 JSON 回覆與函式參數。格式錯誤或不支援的 schema 關鍵字會在傳送前回傳 400。除基本型別、範圍、物件與陣列限制外，亦支援 `anyOf`、`oneOf`、`allOf`、`not`、有限的本地 `$ref`、Go RE2 `pattern` 與 `uniqueItems`；不支援 `format`、遠端或遞迴參照。`strict: true` 要求物件根節點、每個物件的 `additionalProperties: false`，並將所有屬性列入 `required`；選擇性資料請用 nullable。完成輸出不符規則時回傳 502，strict 工具批次不會只交付有效部分。完整規則與遷移請見 [Provider 契約](docs/provider-contract.md)。

**Harness 契約：** 需驗證的 `GET /v1/capabilities` 回報瀏覽器後端的實際能力。呼叫 ID 在提交的完整歷史中必須唯一；每批 assistant 呼叫之後，須連續提交每個 ID 恰好一筆結果。結果順序不限，亦可為空字串；缺漏或重複批次在傳送前回傳 400。

使用 `Idempotency-Key` 時，閘道先加密保存完成回應與呼叫 ID 再交付。同一 key 與本文可在 24 小時內重播；僅忽略 JSON 空白，欄位順序與值必須保留。首次結果不明時保留原始錯誤並附上 `unknown` 標頭；同一 key 的後續重試回傳 409，不再次傳送。此模式停用瀏覽器新對話重送與 SSE keepalive。每個帳號/API 金鑰最多 256 筆、128 MiB；結果不明的記錄不會自動到期。工具執行去重仍由 harness 負責。

更新後的 managed OMP 擴充只對確認此能力的瀏覽器伺服器啟用 key 與重試控制。禁止重試、結果不明及空回應會保留原始診斷與 key，以適配器 `aborted` 錯誤結束，阻止自動重新生成及模型 fallback；這不是使用者取消或成功。既有 `models.yml`、舊擴充及獨立 stock 閘道不會自動遷移。設定與復原請見 [Provider 契約](docs/provider-contract.md)。

**未使用 key 的串流：** 預設下 `stream: true` 會在網頁回應完成後才開始輸出，以完整保留狀態碼與 `Retry-After`、`X-Should-Retry` 標頭。若設定 `GEMINATION_STREAM_KEEPALIVE`（預設關閉；支援 `5ms` 至 `5m` 的 Go 時間格式或 `off`），等候期間會依該間隔送出 SSE 註解（`: ping`）。由於第一次 ping 即會送出 HTTP 200，之後發生的錯誤將改為在串流內以錯誤事件（type `upstream_error`）回報而不帶狀態碼或重試標頭，此時如 OMP 等用戶端可能會重送一次已送往 Gemini 的提示。

若要在服務中固定 `gemini-web` 的預設模式，請將 `GEMINATION_ASIDE_MODE_ID` 設為已登入帳號模式選單項目的 `data-mode-id` 值（16 位十六進位）。明確選擇的 `gemini-web-<名稱>` 優先。閘道只在請求期間選擇該模式，若使用者選擇未變，結束後會還原原始模式。

`gemini-web` 以外的模型是 Gemini Web 畫面模型選擇選單中的項目。在不知道模型清單時送出的請求，驅動程式會在同一分頁開啟選擇選單讀取項目（不切換分頁），因此第一筆請求結束後，`/v1/models` 會為每個項目列出 `gemini-web-<名稱>`。`<名稱>` 是將畫面項目名稱轉為小寫，並以 `-` 連接非英數字元（例如 `Quick` 為 `gemini-web-quick`）。名稱相同的項目或沒有英數字元的項目不會列入。清單只存在於記憶體，閘道重新啟動後會重新填入。不在清單中的 ID 不會送往 Gemini，而是回傳 404 `model_not_found`。選擇 `gemini-web-<名稱>` 時，會在送出前於同一分頁的選單確認模型 ID、顯示名稱與指定的思考等級。若確認到選擇已變更，每次請求最多在選單中重新選擇三次，提示送出次數與間隔限制維持不變。最後確認與送出之間，仍可能從其他分頁手動變更選擇。若無法確認選擇，則不送出並回傳 422 `web_model_mismatch`（type `upstream_error`）與 `X-Should-Retry: false`，並清空清單直到下次請求重新讀取項目。請求結束後會還原原始選擇。在按下送出按鈕前結束的請求，會在變更選單之分頁的該位址（若為續寫則在儲存的對話位址）還原。若已在新對話按下送出按鈕，或無法確認是否已按下，則不點擊任何對話的選單，而是以新分頁再開啟該帳號的對話首頁，只在其首次開啟的頁面中還原後關閉。若該頁面不是對話首頁的正確位址、已導向其他位址、已重新載入，或顯示其他帳號，則不還原；若在還原時限內未開啟新分頁，也不還原。若用戶端取消了請求，或請求期間確認到共用冷卻，則不開啟此分頁，因此請求所選的選擇會保留。若 Google 拒絕請求，則不在任何分頁還原；若還原期間出現 Google 驗證畫面，則不在該畫面下變更選擇。若期間帳號已變更或其他選擇已成，也不還原。為保留還原時間，指定模型的新對話等待答案的時間會少 11 秒。回應中的 `model` 為請求的 ID。

閘道只對從選單讀到對應思考等級的 `gemini-web-<名稱>` 模型標示 `reasoning: true`。請求的 `reasoning_effort` 會對應選單顯示的等級：`low` 對應 `Low` 或 `낮음`，`medium` 對應 `Medium`、`중간` 或 `Standard`，`high` 對應 `High` 或 `높음`。省略值或送出 `none` 會使用目前等級。送出前會選擇並確認指定等級。請求結束後，會與模式在同一處、在帳號與選擇未變時還原原始等級。對 `gemini-web` 或不支援等級的模型指定努力值會回傳 400。其他無法選擇的值（如 `minimal`、`xhigh`）會回傳 400 與支援值清單，OMP 可從該清單選擇最接近的等級重試。[Gemini 思考等級說明](https://support.google.com/gemini/answer/18648722)

Aside 閘道會在所有模型的 `/v1/models` 中帶上 `max_model_len` 與 `max_output_tokens`，OMP 擴充會將這些值用作脈絡與輸出預算。預設分別為 163,840（160 Ki）與 16,384（16 Ki）個權杖。若提示超過 `GEMINATION_MAX_PROMPT_BYTES`（預設 UTF-8 512 KiB），`GEMINATION_CONTEXT_COMPACTION`（預設 `auto`）會在保留系統指示·初始目標·最近的工具／回應回合的前提下，將中間歷程壓縮為結構化記憶（可用 `off` 關閉）。Google 公開的 Gemini Apps 脈絡上限為：未訂閱 AI 方案 32k、AI Plus 128k、AI Pro·Ultra 100 萬權杖。Gemini Web 回傳的輸出長度可能與設定的輸出預算不同。[Gemini Apps 上限](https://support.google.com/gemini/answer/16275805)

在執行 `bun run provider serve` 前，可用 `GEMINATION_CONTEXT_WINDOW` 與 `GEMINATION_MAX_OUTPUT_TOKENS` 調整兩項預算。留空則使用預設值。設定值為 1 到 9,007,199,254,740,991 的整數，輸出預算若超過脈絡預算會縮減為其大小。值不正確時，啟動時會顯示該變數名稱與錯誤。HTTP 請求內文上限為 8 MiB，送往瀏覽器的提示上限為 `GEMINATION_MAX_PROMPT_BYTES`（預設 UTF-8 512 KiB），含格式與工具說明。續寫對話收據（continuation store）會持久化至 `$XDG_STATE_HOME/gemination/continuations`，閘道重新啟動後仍可接續增量傳送。

使用 `GEMINATION_BROWSER_TIMEOUT_MS` 設定每次請求的瀏覽器時限。可填入 30000 到 1800000 的整數，單位為毫秒，預設為 120000。Chromium 預留 5 秒關閉程序，Aside 的驅動程式最多執行 115 秒。更新後請執行 `bun run provider build-browser` 並重新啟動閘道。

開啟模式選單最多使用剩餘請求時間中的 15 秒。如果點選逾時或 Gemini 顯示元素週期表，驅動程式可再次確認帳號和對話網址，然後重試開啟選單一次。此操作不會重新傳送提示詞。可在單一請求驅動程式的標準錯誤輸出中尋找 `PickerTimeout` 查看按鈕狀態。

工具請求不會自動重送。其他請求若已顯示送出的問題、串流回答、思考文字或回應區域的進度指示，驅動程式會繼續等候。若要避免伺服器已接收但畫面尚無進度時重送，請使用 `Idempotency-Key`。

**未使用 key 的重送：** 新對話會在該帳號的對話首頁（`https://gemini.google.com/u/<編號>/app`）開啟一個新分頁。由於 Gemini 有時收到提示卻不開始作答，若送出後已過 40 秒且已超過最小傳送間隔，同時分頁位址沒有對話 ID、沒有回應元素，且距離期限仍有 45 秒以上，則可作為新對話重送一次。開啟新分頁前與關閉第一個分頁前都會再次確認第一個對話。若已產生對話 ID 或回應元素，則從第一個對話讀取答案。若共用冷卻已開始且第一個對話仍停滯，則關閉該對話並以既有期限回傳 429。由於已送出，不會還原所選模式。若重送前剩餘時間不足 30 秒，則以 504 `browser_timeout` 結束。單次驅動程式執行最多向 Gemini 送出 2 次。帳號確認、答案等待、答案讀取只使用所開啟分頁的位址與 DOM。驅動程式結束時會將「送出提示前所開啟的分頁數」以 `navigations=<n>` 寫入 stderr。為還原選擇而開啟的清理分頁不計入。閘道會捨棄驅動程式 stderr，因此直接執行驅動程式時可確認。

當 Gemini 為新對話配發對話 ID 並重繪回合時，無論是一般請求或工具請求，只要原提問離開該頁面、分頁停留在配發後的對話路徑且僅此一回合、顯示內容（含任何請求識別值）完全相符且後方無其他提問，都會在重繪後的回合讀取答案。若在重繪期間短暫找不到回合或回應，會在期限內最多等待 3 秒再重讀，不會重新送出。

**在 Aside 封鎖頁面指令碼的分頁中不會重送。** 含工具的請求會使用畫面快照與其中顯示的操作目標（`ref`），且單次請求最多按下送出按鈕一次。新對話會在按下按鈕的首個畫面，記錄 Gemini 新選擇的「目前對話」連結目的地位址。分頁必須到達該位址，之後偶然開啟的對話位址不會被替代使用。已儲存的對話在送出前即已知位址。

只有在記錄的對話中僅有一個帶有每請求識別值（nonce）的提問，且最後提問的全文與送出內容一致時，才會直接讀取其後的答案。若確認前位址變更，或無法確認折疊提問的全文與答案的程式碼區塊結構，則以 502 `aside_scripts_blocked` 與 `X-Should-Retry: false` 結束。即使發生錯誤，提問可能已送出。無工具的請求不會加入識別值。續寫前會比較上次答案記錄的 SHA-256 與目前答案原文。若答案已變更，則以 409 `conversation_mismatch` 結束且不送出工具結果。

**操作前後確認的限制：** 本機測試中，快照後到按鈕接受第一次輸入為 308–350ms，點擊完成為 399–487ms，編輯器輸入為 10–25ms。實際頁面可能不同。

- **對話切換或重繪：** 若期間於同一分頁切換到其他對話，提問可能送往該對話。立即確認時若位址不同，僅會以失敗結束，無法還原已按下的按鈕。編輯器被替換時，輸入也可能進入新編輯器。
- **其他元素覆蓋按鈕：** 測試中操作前後快照都顯示按鈕，且被覆蓋的按鈕仍接受點擊。僅憑兩次快照無法辨識覆蓋層。作業期間請勿在該分頁切換對話或開啟對話方塊。

若要在 OMP 中讀寫檔案，請在工作資料夾執行 `omp --model gemination/gemini-web --tools read,write`。若已直接在 `models.yml` 等檔案註冊提供者，可用 `--no-tools --tools read,write` 只允許這兩個內建工具。在以新安裝的 OMP 擴充載入提供者的環境中，請省略 `--no-tools`。

工具結果回來後，閘道會與前次呼叫及請求記錄比對。儲存對話的帳號、答案數、最後答案本文都必須一致，才會將新結果送往該對話。若對話已不同，會在送出前中止。若首次請求無法確認模式選單，或呼叫記錄已過期，則以下次請求的完整記錄開始新對話。

**未使用 key 且沿用舊 OMP 適配器的錯誤重試：** 若 Gemini Web 只顯示自身錯誤語句（`I encountered an error doing what you asked. Could you try again?`、`Sorry, something went wrong. Please try your request again.`、`I seem to be encountering an error. Can I try something else for you?` 或 `I'm having a hard time fulfilling your request. Can I help you with something else instead?`）而沒有函式呼叫，則回傳 502 `gemini_error_reply`（type `upstream_error`）。由於工具未執行，用戶端可重送相同請求；閘道不會自行重送。若該語句是較長答案的一部分，或與函式呼叫一同出現，則照常處理。連續錯誤語句回合數由閘道計算，出現正常答案即歸零。第一個錯誤語句之後，下次傳送會等該回合結束後經過 `GEMINATION_ERROR_REPLY_RETRY_DELAY`（預設 `15s`，0 以上）才進行，且不會作為新對話重送。連續第 `GEMINATION_ERROR_REPLY_LIMIT`（預設 `2`，1 以上）個錯誤語句，以及驅動程式已作為新對話重送之回合中的錯誤語句，會附上 `X-Should-Retry: false`。Gemini 拒絕請求時也會用 `I'm having a hard time…` 這一句，因此該語句第一次出現就附上 `X-Should-Retry: false`。達到上限後，在 `GEMINATION_ERROR_REPLY_COOLDOWN`（預設 `15m`，大於 0）期間，所有請求都會不送往 Gemini 而立即回傳 429 `gemini_error_cooldown`（type `rate_limit_error`）、`Retry-After`（剩餘秒數）與 `X-Should-Retry: false`。舊 OMP 預設 HTTP 傳送嘗試預算為 6 次，但上層復原可能啟動另一組嘗試。managed 擴充會另外阻止 keyed 請求自動重新生成。期間使用 Go 格式（`15s`、`15m`），值不正確時閘道不會啟動。此狀態只存在於記憶體，閘道重新啟動即清除。

若 Google 認為此網路的流量異常，而以 `/sorry/` 頁面（驗證碼）取代 Gemini，或在 Gemini 畫面顯示驗證碼，驅動程式會在送出提示前停止，且不碰觸驗證碼。由於此頁面通常依網路（公用 IP）而非帳號觸發，閘道會記錄一個不分帳號·插槽的網路冷卻，時間為 `GEMINATION_GOOGLE_SORRY_COOLDOWN`（預設 `60m`，大於 0），並回傳 429 `google_sorry_cooldown`（type `rate_limit_error`）、`Retry-After` 與 `X-Should-Retry: false`。冷卻期間，此電腦上使用相同狀態目錄的所有閘道都不會以任何帳號開啟 Gemini，並以相同 429 回應，即使切換到其他插槽也一樣。記錄會保存在磁碟（`$XDG_STATE_HOME/gemination/google-cooldown/network`，若不存在則為 `~/.local/state/gemination/google-cooldown/network`），因此閘道重新啟動後仍有效，且不包含帳號位址或設定檔。若無法讀取記錄，則視為冷卻中；即使無法寫入記錄，該閘道仍會在記憶體中遵守冷卻。閘道不會破解或繞過驗證碼，也不會變更 IP、使用代理或切換帳號。冷卻結束前請勿重試。

其他裝置的閘道不會共用冷卻。同一網路中請只使用一台裝置的閘道搭配 Gemini Web。若某台裝置出現 `/sorry/`，同一網路中的其他裝置也請休息到冷卻結束。

**同一帳號並行請求**

使用 `bun run provider serve` 啟動瀏覽器閘道時，每個帳號預設可處理兩個請求。啟動前可將 `GEMINATION_MAX_CONCURRENT_PER_ACCOUNT` 設為 `1`（舊版循序模式）、`2` 或 `3`。升級後請執行 `bun run provider build-browser` 並重新啟動閘道。可透過 `GET /v1/capabilities` 的 `max_concurrent_per_account` 查看生效值。帳號池也受 `maxConcurrentPerEgress` 限制，預設為 `1`。

不同對話可在各自的分頁同時產生回答。模型選擇、提交與還原依序進行。確認送出並還原後，至少等待 `GEMINATION_MIN_SEND_INTERVAL`（預設 `20s`）再提交下一個請求，短回答可能在此之前完成。並行模式關閉瀏覽器自動重送。達到上限、並行續寫同一對話或共用狀態資料夾的另一閘道占用該帳號時，會回傳 `429 browser_busy`。網路冷卻仍然有效。

Gemini Web 會清除程式碼區塊的語言標示，因此閘道會為每次請求建立新的 nonce 並放入提示。只有在行首開啟並關閉的單一最上層程式碼區塊，且僅包含一個 `{"nonce": "<本次請求的 nonce>", "name": "<工具名稱>", "arguments": {...}}` 物件時，才會被視為函式呼叫。名稱必須是請求中宣告的工具，引數必須符合該工具的結構定義（[支援範圍](docs/provider-contract.md#schema-enforcement)）。沒有 nonce 或使用前次請求 nonce 的區塊、沒有 `arguments` 或 `arguments` 不是物件的區塊（含將物件包成 JSON 字串者）、引號（`>`）·清單內的區塊、較長程式碼區塊內的範例（含行首縮排至 3 個空白的區塊）、程式碼區塊外的 JSON，都不會執行而保留為文字。Aside 驅動程式只會將畫面上呈現為程式碼區塊的內容轉為圍籬行。段落中以文字書寫的反引號（```` ``` ````）或波浪號（`~~~`）圍籬行，會加上 `\` 前綴後通過，因此不會成為呼叫。限制：以 4 個空白縮排書寫的程式碼區塊在 Gemini Web 畫面上是否能與圍籬程式碼區塊區分，尚未確認。因此若模型在縮排程式碼區塊中寫入帶有本次 nonce 的呼叫，可能被讀為最上層程式碼區塊而執行。nonce 每次請求都會重新建立且只放入提示，因此這類區塊只能由模型自行寫出，且該呼叫同樣會經過工具名稱與結構定義檢查。nonstrict `auto` 不會執行無效呼叫，並以 `[Gemination did not run tool call ...]` 註明原因；strict 批次只要一個呼叫無效就會全部拒絕。不支援的 schema assertion 會在傳送前回傳 400。大整數引數會不經四捨五入原樣傳遞，`enum`·`const`·範圍與整數檢查會以精確值比較數字。

### 使用預設 Gemini 閘道

在沒有瀏覽器繫結（`GEMINATION_BROWSER`、`GEMINATION_ASIDE_PROFILE`、`GEMINATION_GOOGLE_ACCOUNT`）的情況下執行 `bun run provider serve`，會啟動預設的 `gemini-web2api-go` v4.33.0 閘道。首次執行會下載符合 OS 與 CPU 的二進位檔，並在每次執行前驗證 SHA-256。帳號與資料庫保存在 Gemination 設定資料夾的 `provider/`。若要使用帳號註冊畫面 `http://127.0.0.1:8083/admin`，請在啟動前將 `GEMINATION_PROVIDER_ADMIN_TOKEN` 設為與 API 金鑰不同的值；省略時，每次執行會產生隨機管理權杖。完成註冊後，請從模型清單選擇 ID。[上游發行](https://github.com/zexadev/gemini-web2api-go/releases/tag/v4.33.0) · [MIT 聲明](providers/gemini-web2api-go/LICENSE)

### 用戶端連線（三協定 + 一鍵 `connect` / `launch` / `relay`）

瀏覽器閘道（`gemination provider build-browser && gemination provider serve`）同時提供 **OpenAI（`/v1/chat/completions`、`/v1/responses`）、Anthropic（`/v1/messages`、`/v1/messages/count_tokens`）與 Gemini/Vertex（`/v1beta/models*`、`/v1beta1/projects/.../models/*`）**，不讀取個人瀏覽器金鑰圈／Cookie，拒絕 `?key=` 網址查詢金鑰，也不會將明文金鑰寫入設定檔。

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

`bun run provider omp` 會在作用中的 OMP 代理程式資料夾安裝 `extensions/gemination-provider.js`。OMP 平常啟動時會載入此擴充，若 OMP 執行環境中有 `GEMINATION_PROVIDER_API_KEY`，就會尋找並註冊閘道的模型。若 OMP 模型檔中已有相容的 `providers.gemination` 項目，則原樣使用且不修改檔案。OMP 可能會將 `models.json` 移為 `models.yml`，請確認兩者中實際存在的檔案。若使用其他本機埠，請在 `provider serve` 與 `provider omp` 指定相同的 `--port`。若要變更以擴充註冊的位址，請將受管理的擴充檔案移出 `extensions` 資料夾後重新執行註冊。若以模型檔註冊，請修改該檔案的 `providers.gemination.baseUrl`。既有的 HTTPS 閘道可用 `bun run provider omp https://gateway.example/v1` 註冊。MCP 工具請以下方的 `bun run connect omp` 連接。

---

## Gemini Agent 軌道

在保留現有 Gemini Web 瀏覽器閘道與 `/v1/agents`·`/v1/interactions` 介面的同時，Gemination 亦提供與 OpenAI 相容的 Gemini Agent 軌道。

```sh
export GEMINI_API_KEY=...
export GEMINATION_AGENTS_ALLOW_PAID=1
export GEMINATION_AGENTS_API_KEY="$(openssl rand -hex 24)"
export GEMINATION_AGENT_ID=antigravity-preview-09-2026
bun run src/cli.ts agents serve --port 8084 --local-mcp
```

- `POST /v1/chat/completions` — 支援 `gemini-agents` 或 `gemini-agents:<agent-id>`（相容舊別名 `gemini-agent`）、`Idempotency-Key` 冪等重播與 `: waiting` 心跳保活 SSE
- `POST /v1/responses` · `GET /v1/responses/<id>` · `POST /v1/responses/<id>/cancel` — OpenAI Responses API 文字輸入/`instructions`、心跳保活 SSE、冪等重播、查詢與取消
- `GET /v1/capabilities` · `/v1/models` — Bot Hub 契約驗證與模型清單
- `GEMINATION_AGENT_TOOLS_FILE` — 設定 `google_search`、`url_context`、`code_execution` 與 `mcp_server` 工具
- `GEMINATION_AGENTS_LOCAL_MCP=1` 或 `--local-mcp` — 將 Gemination 的 20 個本機 MCP 工具以 `gemination_local` 提供給遠端代理，自動讀取 `gemination.lock` 即時 HTTPS 通道或 `config.publicUrl`，重複使用 1 小時有效期的 `gma_` OAuth 權杖（`state.json` 僅存雜湊，`revoke` 即時失效），並啟用提示詞注入隔離（不可信輸出定界符與系統護欄）、工作區隔離、Secret Shield 與稽核記錄；`agents serve` 亦支援 `--key-file`、`--config-dir`、`--profile` 與 `<configDir>/agents.key`
- `GEMINATION_BOTHUB_MCP_URL` + `GEMINATION_BOTHUB_PEER_KEY_FILE` — 透過 Bot Hub 遠端 MCP 實現多機器人雙向協作
- **Gemini Agent 2CLI**：`gemi status --agent`、`gemi ask --agent`、`gemi repl --agent`、`gemi ask -m gemini-agents:<id>`（預設連接埠 `8084`）

詳細設定與 Bot Hub 連線請參閱 [docs/agent-track.md](docs/agent-track.md)。

---

## Oh My Pi（omp）子代理整合

一次 `bun run connect omp` 會同時註冊三項（全部帶有 `managed-by: gemination connect omp` 標記，因此 `bun run connect remove omp` 只會刪除自己的檔案）：

| 對象 | 路徑 | 角色 |
| --- | --- | --- |
| MCP 伺服器 | `~/.omp/agent/mcp.json`（`mcpServers.gemination`，`type: "stdio"`） | `mcp__gemination__*` 工具 15 種 ＋ 輪替 3 種 |
| 子代理 | `~/.omp/agent/agents/gemination.md` | 以 `agent: "gemination"` 委派主機工作（僅讀取工具 ＋ MCP，無自身 spawn） |
| 指引分類 | `~/.agents/skills/gemination/SKILL.md` | `skill://gemination`／`/skill:gemination` — 工具契約、委派格式、omp-superkit 組合、模型提示 register |

確認運作：

```sh
bun run connect omp        # 註冊（既有 mcp.json 會備份為 .gemination.bak）
bun run connect status     # 確認 omp：已註冊（最新）
# 在 omp 工作階段中 /mcp reload → 顯示 mcp__gemination__*，task 工具出現 agent: "gemination"
```

- omp 設定位置依 `PI_CODING_AGENT_DIR` → `PI_CONFIG_DIR`／`OMP_PROFILE` 順序決定。技能一律安裝到 `~/.agents/skills/`（omp `agents` provider 掃描的根目錄）。
- 與 superkit 的組合：規劃·工作流程（`/super`、`/super-plan`、`/super-run`、`/super-loop`、`/super-graph`、`/super-research`、`/superstack`）交給 superkit，主機執行交給 gemination。規劃留在主執行緒，只把主機切片交給 `gemination` 子代理。
- 註冊的 bun 路徑是 `PATH` 中的 `bun`（例如 `/opt/homebrew/bin/bun`），因此 brew 升級後仍可維持。

---

## Google Antigravity（agy）整合

一次 `bun run connect agy`（或 `connect antigravity`）即可註冊 stdio MCP。

| 項目 | 值 |
| --- | --- |
| 設定檔 | `~/.gemini/config/mcp_config.json`（`mcpServers.gemination`） |
| 讀取時機 | **應用程式啟動時** — 註冊後需完全結束 Antigravity 再重新啟動，工具才會出現 |
| 確認 | 對話中顯示 gemination 工具 15 種（`local_info`、`read_file`、`undo_file`、`trash_file`、`move_file`、`run_command`、`git_inspect` 等）＋ 輪替 3 種 |

注意事項：

- Antigravity 2.36.0 的語言伺服器實際只讀取上述單一路徑。`~/.gemini/antigravity/mcp_config.json` 在此版本不會被開啟，寫入該處即使註冊也不會出現工具。
- 此檔案與其他 MCP 伺服器（例如 `rea`）共用。註冊只新增·替換 `gemination` 鍵，其餘伺服器與最上層鍵維持不變。既有檔案會備份為 `mcp_config.json.gemination.bak`。
- 解除：`bun run connect remove agy` — 只刪除 `gemination` 鍵並保留其他伺服器。
- Gemini CLI（`connect gemini-cli`）因個人 Google 帳號路徑已廢止，有時只會顯示「migrate to Antigravity」提示。此時請改用 `agy`。

---

## 授權

[MIT License](LICENSE)
