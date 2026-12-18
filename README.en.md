**English** | [日本語](docs/i18n/README.ja.md) | [한국어](README.md) | [简体中文](README.zh-CN.md) | [繁體中文](README.zh-TW.md)

# Gemination — Gemini Web → Local PC MCP connector

The browser gateway also supports [local persistent memory and managed sessions](docs/local-memory.md): encrypted raw transcripts, native OMP memory tools and receipts, and delta-only session completions. Memory can be reused explicitly across OMP and standalone sessions without an embedding service or extra model calls. See the [measured OMP comparison](docs/benchmarks/local-memory-20261210.md) for retrieval scope, resource use, ingestion costs, and the limits of equivalence to a physical 1M context window.

`gemination` is a local MCP server that lets you control files, search, Git, shell commands, and background processes on your local PC (**macOS · Windows · Linux**) from a web chat window through the **official MCP connector (Custom Connector)** of [gemini.google.com](https://gemini.google.com).

- **Cross-platform native support (macOS · Windows · Linux)**: macOS Finder/`.command`, Windows PowerShell/`winget`/`.bat`/Startup, and Linux `zenity`/`kdialog`/`systemd --user`/`start-ui.sh` all from a single codebase.
- **Complies with the official protocol**: built-in stateless **Streamable HTTP** (`/mcp`) + **OAuth 2.1** (RFC 9728 Protected Resource Metadata, RFC 8414 Authorization Server Metadata, RFC 7591 Dynamic Client Registration, PKCE `S256`, RFC 8707 Resource Indicators).
- **Built-in tunnel selection UI**: at startup you choose **Tailscale Funnel (free fixed HTTPS with no domain of your own)**, **Cloudflare Quick Tunnel (instant temporary HTTPS)**, or **your own HTTPS URL (owned domain / Named Tunnel)**.
- **Dual-port local security boundary**: the MCP port that a public tunnel reaches (`3847`) is separated from the local-only Studio admin UI port (`3848`), with workspace isolation (dangling symlink blocking), sensitive path blocking (OS credential stores, keychains and browser profiles included), a one-time local owner approval PIN (`scrypt` hash), Secret Shield, and a JSONL audit log.
- **Studio UI in four languages**: Korean, English, Traditional Chinese and Simplified Chinese, switchable from the top bar and remembered in `localStorage`.

---

## Important: the `gemini.google.com` Custom Apps restriction in the Korean region, and the workaround

Under current Google policy, **the "Custom Apps / custom connector" feature of `gemini.google.com` web chat is limited to US-region accounts set to English that are personal Google accounts of adults 18 or older**, so in the Korean region or on a Korean-language account the menu may not appear or may be disabled.

Gemination offers two connection paths for the Korean region.

1. **Instant integration in the Korean region — `stdio` MCP + one-click client registration (`bun run connect`)**:
   - Connects straight to the local **Gemini CLI (`@google/gemini-cli`)**, **Claude Desktop**, **Cursor**, **Oh My Pi (omp)**, VS Code / Antigravity and similar, with no public HTTPS tunnel (Tailscale/Cloudflare) and no web "Custom Apps" setup.
   - Google's official **Gemini CLI** in particular can use all 15 local MCP tools immediately with a **Korean personal Google account sign-in**, with no regional restriction.
   ```sh
   npm install -g @google/gemini-cli   # (if not installed)
   bun run connect gemini-cli           # auto-register in ~/.gemini/settings.json (one click in the Studio UI too)
   gemini                               # sign in with a personal Google account, then enter /mcp to verify the connection
   ```
2. **Context Pack + Developer Mode for ordinary Korean `gemini.google.com` web chat**:
   - If you enable **auto-attach file tree + Git diff** in the Gemination Studio UI's **task prompt launcher**, Secret-Shielded context is copied to the clipboard together with the prompt, ready to paste into an ordinary Korean `gemini.google.com` chat window.
   - On a US/English account or an account with Developer Mode access, the official Streamable HTTP + OAuth 2.1 connector over an HTTPS tunnel (`Tailscale Funnel` / `Cloudflare Quick Tunnel`) works as well, via [gemini.google.com/devmode](https://gemini.google.com/devmode).

---

## Install and quick start (macOS · Windows · Linux)

Requirement: [Bun](https://bun.sh) 1.4+ (**macOS · Windows and Linux** are all supported).

```sh
git clone https://github.com/remorser58/gemination.git
cd gemination
bun install --frozen-lockfile
```

Depending on the tunnel you want, prepare **only one** of the following (both work without a domain of your own):
- **When you want a fixed address (recommended)**: [Tailscale](https://tailscale.com)
  - macOS: `brew install --cask tailscale` or the App Store
  - Windows: `winget install Tailscale.Tailscale`
  - Linux: `curl -fsSL https://tailscale.com/install.sh | sh`
- **When you just want to try it with no signup or setup**: `cloudflared`
  - macOS: `brew install cloudflared`
  - Windows: `winget install Cloudflare.cloudflared`
  - Linux: your package manager, or `github.com/cloudflare/cloudflared/releases`

### Option A · Start with the Gemination Studio GUI (recommended)

Double-click the launcher for your OS, or run `bun run gui` in a terminal:

- **macOS**: double-click **[Start-Gemination-UI.command](Start-Gemination-UI.command)** in Finder (or `./start-ui.sh`)
- **Windows**: double-click **[Start-Gemination-UI.bat](Start-Gemination-UI.bat)** in Explorer
- **Linux**: `./start-ui.sh` or `bun run gui`

```sh
bun run gui
```

- **Automatic preparation on first run**: the launcher script guides you through installing Bun if it is missing (using `brew` / the official script / PowerShell `irm bun.sh/install.ps1 | iex`), and on the very first run it handles `bun install`, the default working folder, and PIN issuance automatically. (If you previously saved a Tailscale Funnel or fixed URL, reopening the GUI reconnects automatically.)
- **Sign-in with the dedicated browser profile**: in the Studio's `Connect & sign in` screen, press **Open Gemini in the dedicated browser** to sign in with the Chromium-family browser you chose. Use the dedicated profile rather than your everyday browser for the gateway.
- **One-click tunnel control in the UI**: choose Tailscale Funnel / Quick Tunnel (with the re-registration warning) / a direct URL and turn it on or off inside the UI.
- **Workspace explorer and security controls**: an OS-native folder picker (macOS Finder / Windows Explorer / Linux zenity·kdialog), file and Git diff inspection (with Secret Shield), a live tool audit log, and an emergency token revoke button, all on one screen.

### Option B · Start straight from the terminal CLI

- **macOS**: double-click **[Start-Gemination.command](Start-Gemination.command)** or run `./start.sh`
- **Windows**: double-click **[Start-Gemination.bat](Start-Gemination.bat)** or run `bun run up`
- **Linux**: `./start.sh` or `bun run up`

```sh
./start.sh    # macOS/Linux · or bun run up (all OSes including Windows)
```

A **tunnel selection prompt** appears first:

```text
  [1] Tailscale Funnel (recommended · free fixed HTTPS · no domain needed)
  [2] Cloudflare Quick Tunnel (temporary HTTPS · no account or domain needed)
      - Note: the URL changes every time the server restarts, so you must
        re-register the gemini.google.com connector on each restart.
  [3] Enter your own HTTPS URL (owned domain / Cloudflare Named Tunnel)
  [4] Local only (127.0.0.1 · no public tunnel / for testing)
```

After you choose, it walks through dependency checks, automatic default workspace root (`~/Projects` etc.), issuing an **Approval Code (`XXXX-XXXX-XXXX`)**, starting the HTTPS tunnel, and **copying the `Gemini MCP URL` to the clipboard** in one pass.

---

## Tunnel comparison (do you really need a domain?)

| Option | Own domain | Account needed | URL survives a restart | Notes |
| --- | --- | --- | --- | --- |
| **1. Tailscale Funnel (recommended)** | **Not needed** (free `*.ts.net`) | Tailscale account | **Kept (fixed)** | Register with Gemini once and it still works after restarts |
| **2. Cloudflare Quick Tunnel** | **Not needed** (`*.trycloudflare.com`) | **Not needed** | **Changes (re-register)** | Testable within 5 seconds of installing, but you must re-register the Gemini connector after each restart |
| **3. Enter your own HTTPS URL** | Owned domain or your own server | Optional | **Kept (fixed)** | Connects a Cloudflare Named Tunnel / Caddy / Nginx or similar |

> **Important (when using Cloudflare Quick Tunnel)**
> A Cloudflare Quick Tunnel (`https://<random>.trycloudflare.com`) is a one-off tunnel, so **the URL changes every time the server restarts.**
> You therefore have to re-register the connector in `gemini.google.com` after each restart. To avoid that, use **[1] Tailscale Funnel**.

---

Newly generated approval codes accept Korean two-set input, full-width characters and omitted dashes. Existing codes and custom PINs keep their previous input rules. If Studio reports a missing rotation core, install Rust and Cargo and run `bun run core:build`.

## One-time Tailscale Funnel setup (no domain needed · for US/English accounts or Developer Mode)

Set `TAILSCALE_BIN` to the CLI executable and `TS_SOCKET` to a custom tailscaled socket path. Both status checks and Funnel use that socket.

If `tailscaled` restarts after connection, Gemination automatically reopens its Funnel on the same address and port. Studio shows the tunnel as starting during recovery. Stopping the tunnel or switching modes cancels retries and closes only the connection Gemination started.

If Tailscale is already installed and signed in, you can get a free fixed HTTPS address (`https://<device>.<tailnet>.ts.net`) without a personal domain.

1. Install and sign in to Tailscale on your OS (macOS / Windows / Linux).
2. In the [Tailscale Admin Console → DNS](https://login.tailscale.com/admin/dns), confirm that **MagicDNS** and **HTTPS Certificates** are enabled.
3. Choose **Tailscale Funnel** in `./start.sh` or the Studio GUI.
   - If Funnel is not yet allowed on your account, an activation link (`https://login.tailscale.com/...`) is shown. Open it once in the browser and press **Enable Funnel**; the connection then continues automatically.

---

## How to connect `gemini.google.com`

1. Sign in to [gemini.google.com](https://gemini.google.com). *(Google Workspace/school accounts may have custom connectors disabled by admin policy; it works with personal Google accounts.)*
2. In the left sidebar, click **Customize** → **Connectors** → **+ Custom**.
3. In **MCP Server URL**, enter the `https://.../mcp` address shown in the terminal or Studio UI.
4. Leave the **Client ID / Client Secret** fields **empty** (Dynamic Client Registration registers them automatically).
5. **Next** → accept the risk notice → **Connect** → on the Google account linking screen click **Agree and continue**.
6. When the local `gemination` approval screen opens, enter the issued **Local Owner Approval Code (`XXXX-XXXX-XXXX`)** and click **Approve Connection**.
7. From then on you can ask the Gemini chat to inspect or modify local files and run commands, via the `@` connector or a normal prompt.

---

## Convenience features

- **Tunnel & folder selection prompt at startup (`./start.sh` / `Start-Gemination.command` / `Start-Gemination.bat`)**:
  - Choose among `[1] Tailscale Funnel (recommended)`, `[2] Cloudflare Quick Tunnel`, `[3] your own HTTPS URL`, `[4] local only`
  - The `[s]` menu sets an **OS-native folder selection popup** (macOS Finder / Windows Explorer / Linux zenity·kdialog) plus a **safe mode (read-only) / development mode** preset in one step
  - If `Tailscale` / `cloudflared` is missing it offers to install it through the OS package manager (`brew` / `winget`), and opens the first-time Tailscale Funnel activation link in the browser
- **Local-only Studio UI on its own port (`http://127.0.0.1:3848/`)**:
  - Runs on a loopback-only port (`port + 1`, default `3848`) separate from the MCP port (`3847`) so an external tunnel or reverse proxy can never reach it (double-checked via `Host`, proxy headers, `Sec-Fetch-Site`, and a CSRF token)
  - One-click MCP URL copy, re-issuing the one-time approval PIN, adding/removing allowed folders, live toggles for write/shell/secret masking, viewing the recent tool audit log, and **one-click emergency token revoke (Revoke All)**
  - **Connection state and remaining actions**: shown in the order disconnected → awaiting approval (PIN issued) → token issued, awaiting tool call → connected (client · time), while a refused or unanswered approval shows as `approval denied · cancelled`. The `remaining actions` list guides you through whichever of folders, write permission, connector, and chat settings is still missing. Connection history lives only in memory, so after a restart it becomes `connected` again on the next successful tool call.
  - **Continue where you left off**: for each profile it remembers the last approved folder and Gemini chat address in `<config folder>/studio-state.json`. The launcher opens that chat and copies the prompt, and if writing to the clipboard is blocked it shows the text in a selectable box instead. The chat address can be saved, replaced, deleted, or changed to a new chat.
  - **File operation receipts**: `write_file`/`edit_file` record the operation as pending in `<config folder>/file-receipts.jsonl` before touching the file, then leave a receipt (operation ID, path, before/after SHA-256, byte count, whether it changed) that is returned with the result. If the pending record cannot be written, the file is not modified. The Studio's recent files panel shows only completed receipts for the current profile and approved folders. Profiles in the same config folder run file changes in order, and a retry from another profile is compared with the earlier record. A repeated identical add/edit request does not touch the file again and reports `changed: false` with `duplicateOf` pointing at the earlier operation. If the receipt could not be written after the file changed, or the process died, resending the same request never modifies the file again. If the file differs from both the starting content and the intended content of the last change that ended without a receipt (for example a change that stopped halfway), further add/edit requests for that file are refused; inspect the file and overwrite it with `write_file` to continue. If the file content right after the change does not match the intent (for example another program changed it at the same time), an error is returned without a receipt.
- **Terminal shortcuts while running**:
  - `c` (copy MCP URL) · `p` (issue a new PIN) · `d` (open the Studio UI) · `g` (open Gemini Web) · `r` (immediately revoke all tokens) · `q` / `Ctrl+C` (quit)
- **Automatic secret masking (Secret Shield)**:
  - In `read_file` / `run_command` / local previews and the audit log, it detects OpenAI/Anthropic/GitHub/AWS/Google/Stripe/Slack keys, `gma_`/`gmr_`/`gsec_` tokens, Bearer headers, JWTs, PEM private keys, URLs containing credentials, and `API_KEY=`/`PASSWORD=`/`PIN=` settings, replaces them with `[... hidden]`, and only then sends or records them (disable with `--no-secret-shield` or in the UI).
- **Stability & per-OS always-on background running**:
  - **External HTTPS self-check**: right after the tunnel starts it automatically verifies that the public HTTPS address is actually reachable
  - **Sleep prevention (native per OS)**: macOS (`caffeinate`) · Windows (`SetThreadExecutionState`) · Linux (`systemd-inhibit`) (disable with `--no-caffeinate`)
  - **Duplicate-run lock & automatic port switching**: blocks a second instance of the same profile, and moves to a free port when the default is taken
  - **Multi-profile & start at login**: `--profile <name>`, `bun run config`, `bun run service:install` (macOS LaunchAgent / Linux `systemd --user` / Windows Startup `.vbs`)

---

## Provided MCP tools (15)

| Tool | Description | Permission |
| --- | --- | --- |
| `local_info` | Host OS/architecture, allowed roots (`roots`/`readonlyRoots`), feature flags, running process count | Read |
| `list_directory` | List a directory inside an allowed root (`recursive`, `maxDepth`, `limit`) | Read |
| `read_file` | Read a line range of a UTF-8 text file (binary and oversized files are blocked automatically) | Read |
| `write_file` | Create, overwrite, or append to a file (blocked under `--read-only`) | Write |
| `edit_file` | Replace an exact text block (`replaceAll` supported) | Write |
| `undo_file` | Restore the pre-change snapshot of `write_file`·`edit_file`·`trash_file`·`move_file`, cancel the deletion of a created file, and look up receipts | Write |
| `trash_file` | Safely delete an existing file with a snapshot backup and receipt, even without a shell (`--no-shell`); recoverable with `undo_file` | Write |
| `move_file` | Move or rename a file inside an allowed write root without a shell (`--no-shell`), snapshotting it first | Write |
| `search_files` | `rg`-based (pure-TS fallback when missing) content and filename search | Read |
| `run_command` | Run a shell command inside an allowed root (timeout and output byte limits) | Execute |
| `start_process` | Start a long-running build/test/server as a background process | Execute |
| `poll_process` | Read the state and incremental stdout/stderr of a background process | Read |
| `stop_process` | Stop a background process (`SIGTERM` / `SIGKILL`) | Execute |
| `list_processes` | List the background processes started in this session | Read |
| `git_inspect` | Read-only `status`, `diff`, `log`, `branch` inspection | Read |

Three account rotation tools are provided in addition (the input/output contract of the 15 above is unchanged):

| Tool | Description | Permission |
| --- | --- | --- |
| `accounts_status` | Active account, per-account last success/failure/cooldown, `waiting_for_quota` state | Read |
| `accounts_wait_ready` | Poll until an available account appears, with a `retry_after` error above the cap | Read |
| `work_context` | Read/write work-key–scoped context (progress summary, open files, threads, account handover) | Write |

---

## Security model summary

1. **Loopback binding and admin port separation**: both MCP/OAuth (`3847`) and the Studio admin UI (`3848`) bind only to `127.0.0.1`, and the tunnel reaches only the MCP port, so no external party or reverse proxy can reach the admin API (`/_local/*`).
2. **OAuth 2.1 + one-time owner PIN consent**: every `/mcp` call needs a valid Bearer token, and browser consent requires a one-time PIN verified with `scrypt` + `timingSafeEqual` (automatically discarded and rotated on approval, with a global 5 failures / 5 minutes lock).
3. **Token/secret hash storage**: `~/.config/gemination/state.json` (`0600`) never stores raw tokens, PINs or secrets — only hashes.
4. **Redirect URI allowlist**: DCR and authorization requests allow only Google's official OAuth redirect hosts (`oauth-redirect.googleusercontent.com`, `oauth-redirect-sandbox.googleusercontent.com`, `oauth-redirect-test.googleusercontent.com`, `vertexaisearch.cloud.google.com`) and local test addresses (`127.0.0.1`, `localhost`); URIs containing fragments (`#`) or userinfo are refused.
5. **Workspace isolation + dangling symlink & sensitive path blocking**: blocks escapes through broken symlinks based on `lstatSync`·`readlinkSync`·`realpathSync`, and blocks `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.kube`, `~/.docker`, `~/.npmrc`, `~/.netrc`, `~/.git-credentials`, `~/.config/{gh,gcloud,gemination}`, `~/Library/Keychains` and access to the Chrome user data directory.
6. **Least-privilege flags and caveats**: `checkCommandSafety` is a guardrail against accidental destructive commands, not an OS-level sandbox. When working with untrusted repositories, use **safe mode (`--read-only --no-shell`)**. In `--no-shell` mode, external execution options other than `rg`/`git` are blocked, along with writes to files Git reads as repository information. This covers files inside the `.git` folder (`config`·`hooks`·`commondir`·`info/attributes` etc.), `.git` files, and files inside a folder Git would recognise as a repository after the write (`HEAD` plus `objects`·`refs`, or `HEAD` plus `commondir`, in whichever file/directory form); names are compared ignoring case and NTFS stream notation. `git_inspect` never runs filter commands (`filter.<name>.clean`·`smudge`·`process`) defined in repository settings (local/worktree scope and the files those settings include), and refuses to inspect when a filter name cannot be read. Filters from global/system settings (for example Git LFS) still apply.
7. **Audit log & immediate revocation**: every tool call is recorded in `~/.config/gemination/audit.jsonl` after secret masking, and `bun run revoke` or the UI can immediately revoke all active tokens.

---

## CLI commands

HTTP and ordinary stdio keep the existing MCP tools. For a trusted local client, `bun run stdio --code-mode` exposes `search_tools` and `execute_code` for that launch only. Batch operations using TypeScript or JavaScript in Bun, or Python 3 if installed. **Code runs with your OS user's privileges.** This mode requires a writable workspace with shell access and no read-only roots. A script timeout can leave already started tool operations running.

```sh
bun run gui                                       # Gemination Studio GUI + one-click local MCP integration + Chrome sign-in
bun run connect gemini-cli                        # auto-register Gemini CLI stdio MCP for the Korean region (no tunnel)
bun run connect agy                               # auto-register Google Antigravity stdio MCP (~/.gemini/config/mcp_config.json, restart needed)
bun run connect omp                               # auto-register Oh My Pi (omp) stdio MCP (~/.omp/agent/mcp.json)
bun run connect claude-desktop                    # auto-register Claude Desktop stdio MCP
bun run connect cursor                            # auto-register Cursor stdio MCP
bun run stdio                                     # run the MCP stdio server directly (JSON-RPC over stdin/stdout)
bun run up                                        # tunnel selection prompt + auto init + Studio UI notice + URL copy
bun run setup                                     # working folder (Finder picker)·security mode·default tunnel wizard
bun run start:tailscale                           # start Tailscale Funnel directly, without the prompt
bun run start:quick                               # start Cloudflare Quick Tunnel directly, without the prompt
bun run serve:local                               # run locally (127.0.0.1) only, no tunnel
bun run config get                                # show the current settings JSON
bun run config read-only on                       # switch to safe mode (writes blocked)
bun run config add-root ~/MyProject               # add a writable folder
bun run config add-readonly-root ~/ReferenceRepos  # add a read-only reference folder (parent read / child write layering supported)
bun run service:install                           # register background auto-start at OS login (LaunchAgent / systemd / Startup)
bun run service:status                            # check the background service and run state
bun run service:uninstall                         # remove background auto-start
bun run src/cli.ts up --profile work              # run independently with a separate profile (`work`)
bun run src/cli.ts serve --tunnel none --public-url https://gemination.yourdomain.com
bun run credentials --rotate-pin                  # re-issue the approval PIN
bun run credentials --rotate-static-client        # re-issue the static Client ID/Secret for manual/Enterprise use
bun run revoke                                    # revoke every issued OAuth token
bun run doctor                                    # check Bun, Tailscale, cloudflared, caffeinate, rg, git, and ports
bun run typecheck && bun test tests               # typecheck and tests
bun run core:build                                # build the Rust rotation-core sidecar (first run only, then automatic)
                                                  # re-run after an update if the sidecar protocol errors; if you use GEMINATION_ROTATION_CORE, point it at the new path and restart
bun run core:test                                 # Rust core unit tests
bun run core:bench                                # account selection/cooldown/context hot-path benchmark
```

### 2cli direct invocation (`gemi` / `gemination ask|repl|status`)

Call the local provider gateway (`http://127.0.0.1:8083/v1`) or the Gemini Agent track (`http://127.0.0.1:8084/v1`) directly from scripts or a terminal ([skill guide](skills/gemination-cli/SKILL.md)).

```sh
bun run install-cli --json                        # Install ~/.local/bin/gemi and gemination shims
export GEMINATION_PROVIDER_API_KEY="your-key"     # Gemini Web: or --key-file / ~/.config/gemination/provider.key
gemi status --json                                # Gemini Web: query /v1/capabilities, /v1/models, /v1/pool
gemi ask --json "Summarize current work"          # One-shot prompt (auto Idempotency-Key)
git diff | gemi ask -f src/cli.ts --json "Review" # Combine stdin + -f file attachment
gemi ask -s my-work -a work --json "Continue"     # Pin session/account and save with -o
gemi repl -m gemini-web                           # Gemini Web REPL (/model, /account, /session, /new, /status)

export GEMINATION_AGENTS_API_KEY="agent-key"      # Gemini Agent: or --key-file / ~/.config/gemination/agents.key
gemi status --agent --json                        # Gemini Agent: query /v1/capabilities, /v1/models
gemi ask --agent --json "Summarize workspace"     # One-shot Gemini Agent call (model gemini-agents, port 8084)
gemi ask -m gemini-agents:my-agent --json "Next"  # Model prefix also selects the Agent track
gemi repl --agent                                 # Gemini Agent REPL (/new clears local history)
```

### Web multi-account rotation

When one Google account hits a limit or a block, it moves on to the next one. One account = one config profile
(`~/.config/gemination/profiles/<name>`) = one browser profile, and you can attach a browser profile you are already
signed in to a new account (cookies and session files are never read or copied).

```sh
bun run src/cli.ts profiles discover              # list already-signed-in Chrome/Brave/Edge/Safari profiles (read-only)
bun run src/cli.ts profiles add work --profile-ref Chrome:Default   # add an account + attach an existing profile
bun run src/cli.ts profiles list                  # account list (active/selected/cooldown)
bun run src/cli.ts profiles status --json         # state: active, selected, per-account success/failure/cooldown, next_retry_at
bun run src/cli.ts profiles rotate on|off         # turn rotation on/off
bun run src/cli.ts profiles success work          # report an actual request success (stays on that account)
bun run src/cli.ts profiles failure work --text "usage limit reached"   # report a failure → signal is classified automatically
bun run src/cli.ts profiles wait                  # poll until recovery when every account is cooling down (default cap 10 minutes)
bun run src/cli.ts profiles open work             # open Gemini Web in that account's browser
```

Failure signals are judged only from actual responses: quota/usage exceeded, 429, expired login, CAPTCHA/block. It stays on a
successful account and never switches for a non-failure reason. If every account is cooling down it polls for recovery with
exponential backoff starting at 60 seconds (capped at 15 minutes), and when the wait cap is exceeded it returns a clear error
with `retry_after` (MCP: `accounts_wait_ready`). Accounts in the same config folder share the same work key in `work_context`.
After handing over in the CLI with `profiles failure <account> --work-key <work key>`, you can continue with that key from the
new profile's MCP. Records that older versions stored per profile also continue into the shared record.

For the detailed architecture and UI design, see [docs/architecture.md](docs/architecture.md) and [docs/design.md](docs/design.md).
Translations of this README: [한국어](README.md) · [繁體中文](README.zh-TW.md) · [简体中文](README.zh-CN.md).

---

## OpenAI-compatible model gateway

### Account pools and bound proxies

`provider serve --pool <JSON file>` exposes up to 32 isolated Google accounts through one API. Each Chromium member can bind an HTTP, HTTPS or unauthenticated SOCKS5 proxy. Pool-wide request replay is checked before account selection; an uncertain dispatch is never regenerated on another member.

Use `provider validate --pool <file>`, sign in with `provider login --pool <file> --account <alias>`, then serve. `provider pool-status` reports authenticated, redacted availability and recovery guidance. This configuration is separate from Studio's manual account registry. See the [pool operations guide](docs/provider-pool.md) and [example JSON](docs/provider-pool.example.json) for concurrency, credentials, restart and verification boundaries. The shared network cooldown described below remains the default-route bucket; explicit proxies share a bucket by normalized endpoint.

The Gemination model gateway serves an OpenAI-compatible API on local `http://127.0.0.1:8083/v1`. Run the commands below in the folder where you downloaded the Gemination release source and completed the install steps above.

### Run with Chrome/Edge/Brave/Chromium without Aside

It uses a browser you already installed on macOS·Windows·Linux. Neither an extra browser nor a WebDriver is downloaded. **Do not attach your everyday profile**; instead sign in with **exactly one** designated Google account in a Gemination-dedicated profile, as below. Do not enable debugging while signing in.

```sh
export GEMINATION_BROWSER=chrome                 # edge, brave, chromium also work
export GEMINATION_GOOGLE_ACCOUNT='you@example.com'
export GEMINATION_PROVIDER_API_KEY="$(bun -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')"
bun run provider build-browser                   # rebuild with this version of the gateway (Go 1.23+)
bun run provider login                           # sign in yourself, then quit this dedicated browser completely
bun run provider serve                           # default: windowed mode
```

In a second terminal, run `bun run provider omp` with the same API key. In PowerShell set `$env:GEMINATION_BROWSER = 'edge'` instead of using `export`. Do not use it together with an existing Aside setup. You can leave the Aside service as it is and just remove `GEMINATION_ASIDE_PROFILE` **from the new process's environment**.

| Setting | CLI | Purpose |
|---|---|---|
| `GEMINATION_BROWSER` | `--browser chrome\|edge\|brave\|chromium\|ego-lite` | Finds the executable in the chosen product's standard install path. `ego-lite` is macOS·Windows only. |
| `GEMINATION_CHROME_BIN` | `--browser-bin <path>` | Point directly at the installed executable instead of relying on auto-discovery. Use the same file for sign-in and for running. |
| `GEMINATION_BROWSER_PROFILE_DIR` | `--browser-profile-dir <absolute path>` | Defaults to `browser-profile` inside the Gemination config folder. To use another location, give a path that does not exist yet; Gemination creates it as owner-only (macOS·Linux also accept an empty directory). |
| `GEMINATION_BROWSER_HEADLESS=0` or `1` | `--headed` or `--headless` | Default is `0` (windowed); sign-in always happens in a window regardless of this setting. |
| `GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION=1` | none | Off by default. Skips the two location checks below, for a Mac only you use. It warns on every run when enabled. |

The CLI takes precedence over environment variables. Named Gemination profiles are signed in with `bun run src/cli.ts profiles open <name> --browser chrome` and then used with `bun run provider serve --profile <name> --browser chrome`. The Studio's **Open Gemini in the dedicated browser** uses the same browser setting. Leaving the sign-in window open means the dedicated profile cannot be opened at the same time. [From Chrome 136, remote debugging is not applied to the default profile.](https://developer.chrome.com/blog/remote-debugging-port)

Put a separate dedicated directory **outside** the working folder approved for the MCP tools. Even when it is inside, the MCP file tools (read·write·edit·undo·list·search) and the Studio file view never open or show files inside the dedicated profile Gemination marked, wherever it is. `git_inspect` and the Studio Git·context views also drop a dedicated profile inside the repository from status and changes. A profile left in Git's index or last commit after the folder was moved or deleted (a folder with the dedicated marker file or Chromium's `Local State`) is still dropped. Commands run through the shell tools (`run_command`, `start_process`) and a client's own read·shell tools such as OMP's are not covered by this protection; such tools can read the dedicated profile or drive a browser with that profile to act on the signed-in session. The gateway executes code from the Gemination checkout (`src`, `node_modules`) on each request, so a write tool that can modify those files can also reach the session. To keep Gemini away from that session, run with `--read-only --no-shell` and use a client without its own file·shell tools, or run the gateway (`provider serve`) under a different OS account, with a checkout and Bun that only that account can modify. Put the Gemination checkout outside the approved working folder. When attaching an existing Gemination `browser-profile` for the first time, open it with `provider login` and then quit. The gateway will not take over a directory prepared with an arbitrary existing profile or a different executable.

Because a signed-in session goes into this folder, its permissions are tightened on first use so other users cannot open it (macOS·Linux `chmod 700`; macOS also clears access control lists (ACLs) inherited from parent folders). On Windows it uses only a folder Gemination itself created as owner·Administrators·SYSTEM from the start and does not accept an existing empty folder (except the existing `browser-profile`). If this folder or a parent folder is owned by another user it refuses, and on Windows it also checks the owner of every item inside the folder and refuses if there is a link (junction or similar) at any depth. On Windows, if this check takes more than 30 seconds it stops and asks you to use a new directory. On macOS·Linux, a root-owned parent folder is allowed. On Windows, parent folders owned by Administrators·SYSTEM·TrustedInstaller are allowed. If it later becomes openable by another user (including a macOS ACL allow entry), it stops running. The gateway repeats the same check before opening the browser on every request. If it is refused during a request, it answers with `503 browser_profile_refused` without sending anything, and the refusal reason is shown when the gateway restarts. Someone may have changed it in the meantime, so do not restore the permissions and keep using it — create a new directory and sign in once.

The dedicated profile's location is checked too. If any parent folder is one where another user could add, delete or rename items, it refuses. On macOS·Linux it refuses parent folders that another user or group can write to, except sticky-bit folders like `/tmp`, because whether a group is shared with another account, and whether a Linux POSIX ACL allows writes, cannot be distinguished from permission bits. macOS also checks ACL allow entries. Windows checks the parent folders' access control lists. At a volume root it allows the default folder-add permission of all signed-in users. Missing parent folders are created by Gemination: on Windows with the same permissions as the profile, on macOS without inherited ACLs. An external disk with ['Ignore ownership on this volume'](https://support.apple.com/en-us/guide/mac-help/mchlp1204/mac) turned on is refused on macOS, because every user on the Mac can open files on it. It also refuses when the disk settings cannot be checked. Profiles and parent folders created on that disk while ownership was ignored may remain openable by other users even after ownership is turned back on, so create a new directory and sign in once after enabling ownership.

On a Mac only you use, if you really must use such a disk, `GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION=1` skips these two checks (volume ownership, and who can modify the parent folders). Enabling it gives up the guarantee that another signed-in user, or a program running as that account, cannot read or swap out the profile holding your signed-in Google session. Do not enable it on a Mac that has accounts other people use. When enabled it logs a warning on every run, and any value other than `1` is rejected. On systems other than macOS the checks are not skipped.

The gateway drives the dedicated browser only during a request, over a CDP (Chrome DevTools Protocol) pipe. It does not open a debugging TCP port, and it does not import sign-in cookies or credential files. `/u/0/app` is only the starting address. The account display, conversation, mode and composition are verified from the actually sent document, and the response check and mode restore use the same page program as the Aside path below.

**Headless only works when Google allows it.** After signing in in a window you can try `bun run provider serve --headless`. `/sorry/`·CAPTCHA stops with `429 google_sorry_cooldown`. A sign-in or extra verification screen stops with `403 browser_login_required`. Do not retry; during the cooldown, wait and then check the state in the dedicated window. There is no user-agent spoofing, CAPTCHA solving, account switching, or automatic resend in windowed mode. Working fine in a window does not guarantee a headless sign-in.

**ego lite (macOS·Windows):** install the [official app](https://github.com/citrolabs/ego-lite#quick-start) and set the following two settings **before** `provider login` in the example above. Choose the product with `GEMINATION_BROWSER=ego-lite`, and put a new absolute path in `GEMINATION_BROWSER_PROFILE_DIR` that differs from the Chrome folder. When the first window opens, **skip the Chrome data import**, sign in with one designated account, and quit the dedicated app. Sign-in and `serve` use the same settings.

For a default install the executable is found automatically. If you installed it on an external disk or a custom path, put the full path of the macOS app binary `ego lite.app/Contents/MacOS/ego lite` or the Windows `Citro Labs\ego lite\Application\ego.exe` in `GEMINATION_CHROME_BIN`. Do not specify `ego-browser`, which is a separate command rather than the app binary. There is no ego lite app for Linux. See [the release notes for the actual app verification scope](docs/release-notes-chromium.md).

**ABKit:** `GEMINATION_BROWSER=abkit` uses [ABKit](https://github.com/stencil-hq/abkit), the WebKit host omp and Tern install at `~/.o2/lib/abkit` (protocol revision 2 or later; `curl -fsSL https://stencil.so/abkit.sh | sh`). It applies to `provider serve` and `provider login` only; Studio and account windows open Chromium-family browsers. `--browser-bin` (`GEMINATION_ABKIT_BIN`) names its `ABHost`, `--browser-profile-dir` (`GEMINATION_ABKIT_DATA_DIR`) its data dir (default: `abkit-data` in the config folder), and `GEMINATION_ABKIT_PROFILE` the profile in it (default `gemination`). The data dir passes the same privacy checks as a dedicated profile. Proxy, headless and Chromium profile settings are refused. On macOS, `provider login --browser abkit` shows Google's sign-in page, with the address filled in, in ABKit's ABView window. Passkeys are unavailable there, so sign in with a password or phone confirmation and close the window. In a pool, each account uses its own profile in one shared data dir ([pool guide](docs/provider-pool.md)).

### Use a Gemini Web account signed in through Aside

Sign in to Gemini Web in Aside, then find the profile ID to use in `aside host profiles --host local`. Go 1.23 or later is required. If Aside or Go is not on `PATH`, set the absolute path of the executable in `GEMINATION_ASIDE_BIN` or `GEMINATION_GO_BINARY`.

```sh
export GEMINATION_ASIDE_PROFILE='<your-aside-profile-id>'
export GEMINATION_GOOGLE_ACCOUNT='you@example.com'
export GEMINATION_PROVIDER_API_KEY="$(bun -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')"
bun run provider build-browser
bun run provider omp
bun run provider serve
```

Replace the account value with your own, and set the same value of the API key in both the server and the client environment. In PowerShell set it with `$env:NAME = 'value'`. If you use `--config-dir` or Gemination's `--profile`, give the same option to the build and the run.

Gemination opens request tabs at 1280×900 and checks the email in the visible Google account menu. It recognizes the account link at the bottom left even when the top button is hidden. If it cannot verify the account or the visible addresses disagree, it stops before sending. In protected mode, a new chat also needs a visible conversation list to confirm where the message will go.

Once the server is up, check the model with `omp models gemination` and select it with `omp --model gemination/gemini-web`. Without extra configuration, `gemini-web` uses the model selected in Aside's Gemini Web. It supports text and function calling, and `stream: true` sends SSE after the web response finishes. If `browser_failed` is returned, check the profile and signed-in account in Aside. If a Gemini response does not finish in time it returns 504 `browser_timeout`. Browser-session failures (`browser_failed`, `browser_timeout`, `browser_canceled`, `invalid_browser_tool_reply`, and 429 `browser_busy` while processing) carry `X-Should-Retry: false`, so the client does not resend automatically, because the prompt may already have been sent.

Gemination also supports Gemini’s form layout. It reads only the completed answer immediately following the submitted question. If the form already contains a draft, Gemination preserves it and stops with `409 conversation_mismatch`. Check Gemini for the previous question before sending again.

Line breaks are preserved in multiline prompts. If the draft changes before submission, Gemination stops without sending. It waits for a late answer to finish without sending the prompt again.

`response_format` accepts `text`, `json_object`, and `json_schema`; completed JSON replies and function arguments are validated. Malformed schemas and unsupported keywords return 400 before dispatch. Alongside basic type, range, object, and array constraints, supported assertions include `anyOf`, `oneOf`, `allOf`, `not`, bounded local `$ref`, Go RE2 `pattern`, and `uniqueItems`. `format` and remote/recursive references are unsupported. `strict: true` requires an object root, `additionalProperties: false` on every object, and all properties in `required`; use nullable values for optional data. Invalid completed output returns 502, and an invalid strict tool batch never delivers only its valid siblings. See the [provider contract](docs/provider-contract.md) for exact rules and migration.

**Harness contract:** authenticated `GET /v1/capabilities` describes the browser backend's actual support. Call IDs must be unique across the supplied history. Every assistant call batch must be followed by exactly one result per ID in a contiguous, complete batch. Result order is free and empty text is valid. Incomplete batches and duplicate IDs return 400 before dispatch.

With `Idempotency-Key`, the gateway encrypts and commits the completed response and call IDs before delivery. The same key and body replay that response for 24 hours; only JSON whitespace is ignored, so preserve member order and values. The first uncertain dispatch preserves its original error with the `unknown` header; a subsequent retry of the same key returns 409 without sending again. Keyed requests disable browser new-chat resend and SSE keepalive. Each account/API-key namespace is bounded to 256 records/128 MiB; unresolved records never expire automatically. The harness remains responsible for deduplicating tool execution.

The updated managed OMP extension enables request keys and retry control only after discovering this browser capability. No-retry, uncertain, and empty replies end as an adapter `aborted` error, preserving original diagnostics and the key while preventing automatic regeneration and model fallback. This is not a user cancellation or successful completion. Existing `models.yml` registrations, older extensions, and the separate stock gateway are not migrated automatically. See the [provider contract](docs/provider-contract.md) for setup and recovery.

**Streaming without a key:** `stream: true` starts the response after the web turn completes by default, preserving documented HTTP status codes and `Retry-After` / `X-Should-Retry` headers. Setting `GEMINATION_STREAM_KEEPALIVE` (default off; a Go duration from `5ms` through `5m`, or `off`) emits SSE comments (`: ping`) at that interval while waiting. Because the first ping sends HTTP 200, any subsequent failure is delivered inside the stream as an error event (`type: "upstream_error"`) without HTTP status codes or retry headers, so clients such as OMP may resend a prompt that may already have reached Gemini.

To pin `gemini-web`'s default mode in the service, set `GEMINATION_ASIDE_MODE_ID` to the `data-mode-id` value (16-hex-digit) of the mode menu entry on the signed-in account. An explicitly chosen `gemini-web-<name>` takes precedence. The gateway selects that mode only during a request and restores the original mode afterwards if the user's choice is unchanged.

Models other than `gemini-web` are the entries in the model selection menu of the Gemini Web screen. When you send a request without knowing the model list, the driver opens the selection menu in the same tab and reads the entries (no tab navigation), so after the first request finishes, `/v1/models` lists `gemini-web-<name>` for each entry. `<name>` is the on-screen entry name lowercased with every non-alphanumeric character replaced by `-` (for example `Quick` becomes `gemini-web-quick`). Entries that collapse to the same name, or have no letters or digits, are left out. The list lives only in memory and is refilled when the gateway restarts. An ID not in the list is not sent to Gemini; a 404 `model_not_found` is returned. Choosing `gemini-web-<name>` verifies the model ID, display name and requested thinking level in the same tab's menu right before sending. If it detects a changed selection it reselects from the menu up to three times per request, with the same prompt-send count and interval limits. The selection can still be changed manually from another tab between the last check and the send. If the selection cannot be verified it does not send and returns 422 `web_model_mismatch` (type `upstream_error`) with `X-Should-Retry: false`, clearing the list until the next request re-reads the entries. When the request finishes it restores the original selection. A request that finished before pressing the send button restores it on the address of the tab whose menu it changed, or for a continuation on the stored chat address. If the send button was pressed on a new chat, or whether it was pressed could not be verified, it does not touch any chat's menu and instead opens one more new tab at that account's chat home and restores only in the document that tab first opened, then closes it. It does not restore if that document is not the exact chat home address, if it navigated elsewhere or reloaded or shows a different account, and it does not restore if the new tab does not open within the restore window. If the client cancelled the request, or the shared cooldown was detected during the request, this tab is not opened, so the request's selection stays. If Google refuses the request it does not restore in any tab, and if a Google verification screen appears during the restore it does not change the selection under that screen. It also does not restore if the account changed or another selection was made in the meantime. A new chat that names a model waits 11 seconds less for the answer, to leave time for the restore. The response's `model` is the requested ID.

The gateway marks `reasoning: true` only for `gemini-web-<name>` models whose corresponding thinking level was read from the menu. A request's `reasoning_effort` maps to `Low`/`낮음` for `low`, `Medium`/`중간`/`Standard` for `medium`, and `High`/`높음` for `high` among the levels shown in the menu. Omitting the value or sending `none` uses the current level. It selects and verifies the requested level before sending. When the request finishes it restores the original level in the same place as the mode, if the account and selection are unchanged. Specifying an effort for `gemini-web` or a model without supported levels returns 400. Other unselectable values such as `minimal` or `xhigh` return 400 with the list of supported values; OMP can pick the nearest level from that list and retry. [Gemini's thinking level guide](https://support.google.com/gemini/answer/18648722)

The Aside gateway carries every model's `max_model_len` and `max_output_tokens` in `/v1/models`, and the OMP extension uses those values as the context and output budget. The defaults are 163,840 (160 Ki) and 16,384 (16 Ki) tokens respectively. If a prompt exceeds `GEMINATION_MAX_PROMPT_BYTES` (default UTF-8 512 KiB), `GEMINATION_CONTEXT_COMPACTION` (default `auto`) compacts the middle history into structured memory while keeping the system instructions, the initial goal, and recent tool/response turns (`off` disables it). Google's published Gemini Apps context limits are 32k without an AI subscription, 128k with AI Plus, and 1M tokens with AI Pro·Ultra. The output length Gemini Web returns can differ from the configured output budget. [Gemini Apps limits](https://support.google.com/gemini/answer/16275805)

Before running `bun run provider serve` you can adjust both budgets with `GEMINATION_CONTEXT_WINDOW` and `GEMINATION_MAX_OUTPUT_TOKENS`. Leaving them empty uses the defaults. The values are integers from 1 to 9,007,199,254,740,991, and the output budget is reduced to the context budget when it would exceed it. An invalid value shows an error with the variable name at startup. The HTTP request body cap is 8 MiB, and the prompt cap sent to the browser is `GEMINATION_MAX_PROMPT_BYTES` (default UTF-8 512 KiB) including format and tool descriptions. The continuation store is persisted to disk under `$XDG_STATE_HOME/gemination/continuations`, so delta sending continues after a gateway restart.

Set `GEMINATION_BROWSER_TIMEOUT_MS` to an integer from 30000 to 1800000 milliseconds per request. The default is 120000. Chromium reserves five seconds for shutdown. Aside also caps the driver at 115 seconds. After updating, run `bun run provider build-browser` and restart the gateway.

The mode menu has up to 15 seconds within the remaining request time. If a click times out or Gemini shows its Periodic Table, the driver can recheck the account and chat address and retry opening the menu once. This does not resend the prompt. Look for `PickerTimeout` on the single-request driver’s standard error for button state.

Tool requests never use the automatic resend. For other requests the driver keeps waiting if the submitted question, streamed answer, thinking text or a progress indicator in the response area is visible. Use `Idempotency-Key` to prevent a resend even when the server accepts a prompt without showing any progress.

**Resending without a key:** A new conversation opens one new tab at that account's chat home (`https://gemini.google.com/u/<number>/app`). Because Gemini sometimes receives a prompt but does not start answering, if 40 seconds have passed since sending and the minimum send interval has elapsed while the tab address has no chat ID, no response element, and more than 45 seconds remain before the deadline, it may resend once as a new chat. It re-checks the first chat right before opening the new tab and right before closing the first tab. If a chat ID or a response element appeared, it reads the answer from the first chat. If the shared cooldown started and the first chat is still stuck, it closes that chat and returns 429 with the existing deadline. Since it was already sent, the selected mode is not restored. If less than 30 seconds remain right before the resend it ends with 504 `browser_timeout`. A single driver run sends to Gemini at most twice. Account verification, answer waiting and answer reading use only the address and DOM of the tab it opened. At the end the driver writes the number of tabs opened up to sending the prompt to stderr as `navigations=<n>`. A cleanup tab opened to restore a selection does not count. The gateway discards driver stderr, so check it when running the driver directly.

When Gemini assigns a chat ID to a new conversation and re-renders the turn, both plain and tool requests verify and read the reply from that re-rendered turn once the original turn leaves the document, the tab stays on the assigned chat path with only that turn present, the displayed prompt (including any request nonce) matches, and no later question follows. If the turn or response disappears momentarily between renders, it waits up to 3 seconds within the reply deadline and reads again without resending.

**It does not resend in a tab where Aside blocked the page script.** Requests with tools use a screen snapshot and the interaction targets (`ref`) shown in it, and it presses the send button at most once per request. For a new chat, it records the destination of the 'current conversation' link that Gemini newly selected on the first screen where the button was pressed. The tab must reach exactly that address, and a chat address opened later by accident is never used instead. For a saved chat the address is known before sending.

It reads the answer right after it only when the recorded chat has exactly one question carrying a per-request identifier (nonce) and the full text of the last question matches what was sent. If the address changes before verification, or the full text of a collapsed question or the code block structure of the answer cannot be verified, it ends with 502 `aside_scripts_blocked` and `X-Should-Retry: false`. The question may already have been sent even when an error occurs. Requests without tools get no identifier. Before a continuation it compares the SHA-256 recorded from the previous answer with the current answer text. If the answer changed it ends with 409 `conversation_mismatch` and does not send the tool result.

**Limits of the pre/post-action check:** in local tests the time from snapshot until the button accepted the first input was 308–350ms and until the click finished 399–487ms, while editor input was 10–25ms. These times may differ on the real page.

- **Chat navigation or re-render:** if another chat is opened in the same tab in between, the question may go to that chat. If the address differs in the immediate check it only ends in failure; it cannot undo a button already pressed. Input may also land in a new editor when the editor is replaced.
- **When another element covers the button:** in tests both the pre- and post-snapshot showed the button, and the covered button received the click. The two snapshots alone cannot detect a cover. Do not change chats or open dialogs in that tab while the work is running.

To read and write files from OMP, run `omp --model gemination/gemini-web --tools read,write` in the working folder. If you registered the provider directly in `models.yml` or similar, you can allow only those two built-in tools with `--no-tools --tools read,write`. In an environment that loads the provider through the newly installed OMP extension, omit `--no-tools`.

When a tool result comes back, the gateway compares it with the previous call and the request record. The saved conversation's account, answer count and last answer body must all match before it sends the new result to that conversation. If the conversation changed it stops before sending. If the mode menu could not be verified on the first request, or the call record expired, it starts a new conversation from the full record of the next request.

**Error retries without a key and with the legacy OMP adapter:** If Gemini Web shows only its own error sentence (`I encountered an error doing what you asked. Could you try again?`, `Sorry, something went wrong. Please try your request again.`, `I seem to be encountering an error. Can I try something else for you?` or `I'm having a hard time fulfilling your request. Can I help you with something else instead?`) with no function call, it returns 502 `gemini_error_reply` (type `upstream_error`). No tool was run, so the client can resend the same request. The gateway does not resend on its own. If the sentence is part of a longer answer or comes together with a function call, it is handled normally. The gateway counts the number of consecutive error-sentence turns; it returns to 0 on a normal answer. After the first error sentence the next send waits until `GEMINATION_ERROR_REPLY_RETRY_DELAY` (default `15s`, 0 or more) has passed after that turn ends, and it does not resend as a new chat. The consecutive `GEMINATION_ERROR_REPLY_LIMIT`th error sentence (default `2`, 1 or more), and an error sentence in a turn the driver already resent as a new chat, carry `X-Should-Retry: false`. Gemini also uses the `I'm having a hard time…` sentence to decline a request, so that sentence carries `X-Should-Retry: false` from its first turn. Once the limit is reached, for `GEMINATION_ERROR_REPLY_COOLDOWN` (default `15m`, greater than 0) every request is answered immediately with 429 `gemini_error_cooldown` (type `rate_limit_error`), `Retry-After` (remaining seconds) and `X-Should-Retry: false`, without sending to Gemini. Legacy OMP defaults to six HTTP transport attempts, but higher-level recovery may start another attempt group. The managed extension separately stops automatic regeneration of keyed requests. Durations use the Go format (`15s`, `15m`), and an invalid value prevents the gateway from starting. This state lives only in memory and is cleared when the gateway restarts.

If Google considers this network's traffic abnormal and shows the `/sorry/` page (CAPTCHA) instead of Gemini, or shows a CAPTCHA in the Gemini screen, the driver stops before sending the prompt and does not touch the CAPTCHA. Because this page is usually triggered per network (public IP) rather than per account, the gateway records one network cooldown that ignores account·slot, for `GEMINATION_GOOGLE_SORRY_COOLDOWN` (default `60m`, greater than 0), and returns 429 `google_sorry_cooldown` (type `rate_limit_error`), `Retry-After` and `X-Should-Retry: false`. During the cooldown every gateway on this computer that uses the same state directory answers with the same 429 without opening Gemini under any account, and switching to another slot makes no difference. The record is kept on disk (`$XDG_STATE_HOME/gemination/google-cooldown/network`, or `~/.local/state/gemination/google-cooldown/network`), so it survives a gateway restart, and it contains no account address or profile. If the record cannot be read it treats the cooldown as active, and a gateway that cannot write it still honours the cooldown in memory. The gateway does not solve or bypass the CAPTCHA and does not change IP, use a proxy, or switch accounts. Do not retry before the cooldown ends.

The cooldown is not shared with gateways on other devices. Use only one device's gateway with Gemini Web on the same network. If `/sorry/` appears on one device, let the other devices on the same network rest too until the cooldown ends.

**Parallel requests on one account**

The bundled browser launcher (`bun run provider serve`) defaults to two requests per account. Set `GEMINATION_MAX_CONCURRENT_PER_ACCOUNT` to `1` (legacy), `2` or `3` before startup. After upgrading, run `bun run provider build-browser` and restart the gateway. Check `max_concurrent_per_account` in `GET /v1/capabilities`. Pools also enforce `maxConcurrentPerEgress`, which defaults to `1`.

Independent chats can generate replies in separate tabs at the same time. The gateway serializes model selection, submission and restoration, then waits at least `GEMINATION_MIN_SEND_INTERVAL` (default `20s`) after confirmation before the next submission. Short generations may finish before the next send. Multi-slot mode disables automatic browser resends. Exceeding the cap, advancing the same native chat concurrently or using that account in another gateway sharing the state directory returns `429 browser_busy`. Network cooldowns still apply.

Because Gemini Web strips the language label of code blocks, the gateway creates a new nonce for each request and puts it in the prompt. A function call is recognised only when a single top-level code block opened and closed at the start of a line contains exactly one object `{"nonce": "<this request's nonce>", "name": "<tool name>", "arguments": {...}}`. The name must be a tool declared in the request, and the arguments must match that tool's schema (see the [supported subset](docs/provider-contract.md#schema-enforcement)). Blocks without a nonce or with a previous request's nonce, blocks with no `arguments` or with `arguments` that is not an object (including an object wrapped in a JSON string), blocks inside quotes (`>`) or lists, examples inside a longer code block (including blocks indented up to 3 spaces), and JSON outside a code block are not executed and remain as text. The Aside driver converts only content rendered as a code block on screen into fence lines. Backtick (```` ``` ````) or tilde (`~~~`) fence lines written as literal text in a paragraph are passed through with a `\` prefix, so they do not become calls. Limitation: whether a code block written with 4-space indentation on the Gemini Web screen is distinguishable from a fenced code block has not been verified. So if a model writes a call carrying this request's nonce in an indented code block, it may be read as a top-level code block and executed. The nonce is created fresh for each request and placed only in the prompt, so such a block can only appear if the model writes it itself, and that call still goes through the same tool name and schema checks. In nonstrict `auto`, invalid calls stay inert with a `[Gemination did not run tool call ...]` note. A strict batch is rejected in full if any call is invalid. Unsupported schema assertions return 400 before dispatch. Large integer arguments are passed through without rounding, and `enum`·`const`·range and integer checks compare numbers by exact value.

### Use the default Gemini gateway

Running `bun run provider serve` without a browser binding (`GEMINATION_BROWSER`, `GEMINATION_ASIDE_PROFILE`, `GEMINATION_GOOGLE_ACCOUNT`) starts the default `gemini-web2api-go` v4.33.0 gateway. On the first run it downloads the binary for your OS and CPU and verifies its SHA-256 before every run. Accounts and the database are kept in the Gemination config folder's `provider/`. To use the account registration screen at `http://127.0.0.1:8083/admin`, set `GEMINATION_PROVIDER_ADMIN_TOKEN` to a value different from the API key before starting; if omitted, a random admin token is generated on each run. Once registration is done, select an ID from the model list. [Upstream release](https://github.com/zexadev/gemini-web2api-go/releases/tag/v4.33.0) · [MIT notice](providers/gemini-web2api-go/LICENSE)

### Client connection (Tri-Protocol + 1-Command `connect` / `launch` / `relay`)

The browser gateway (`gemination provider build-browser && gemination provider serve`) serves **OpenAI (`/v1/chat/completions`, `/v1/responses`), Anthropic (`/v1/messages`, `/v1/messages/count_tokens`), and Gemini/Vertex (`/v1beta/models*`, `/v1beta1/projects/.../models/*`)** without touching personal browser Keychains/Cookies, without allowing `?key=` URL query authentication, and without writing plaintext API keys to client configs.

```sh
# Preview or write managed client entries (no plaintext API keys written)
bun run provider connect
bun run provider connect codex --write
bun run provider connect opencode --write

# Launch clients cleanly without mutating global credentials
GEMINATION_PROVIDER_API_KEY=... bun run provider launch claude --model gemini-web
GEMINATION_PROVIDER_API_KEY=... bun run provider launch codex
GEMINATION_PROVIDER_API_KEY=... bun run provider launch opencode
GEMINATION_PROVIDER_API_KEY=... bun run provider launch agy

# Install quota-saving async Gemini Web MCP + subagent relay (Antigravity & Claude Code)
bun run provider relay install --target all
```

```sh
curl --fail --silent --show-error \
  -H "Authorization: Bearer $GEMINATION_PROVIDER_API_KEY" \
  http://127.0.0.1:8083/v1/models
```

`bun run provider omp` installs `extensions/gemination-provider.js` into the active OMP agent folder. OMP loads this extension at its normal startup, and if `GEMINATION_PROVIDER_API_KEY` is present in OMP's runtime environment it finds and registers the gateway's models. If a compatible `providers.gemination` entry already exists in the OMP model file it uses it as-is and does not modify the file. OMP may move `models.json` to `models.yml`, so check whichever of the two actually exists. If you use another local port, pass the same `--port` to `provider serve` and `provider omp`. To change the address registered via the extension, move the managed extension file out of the `extensions` folder and run the registration again. If you registered via the model file, edit that file's `providers.gemination.baseUrl`. An existing HTTPS gateway can be registered with `bun run provider omp https://gateway.example/v1`. Connect the MCP tools with `bun run connect omp` below.

---

## Gemini Agent track

Alongside the Gemini Web browser gateway and `/v1/agents` / `/v1/interactions`, Gemination exposes an OpenAI-compatible track for Google managed agents.

```sh
export GEMINI_API_KEY=...
export GEMINATION_AGENTS_ALLOW_PAID=1
export GEMINATION_AGENTS_API_KEY="$(openssl rand -hex 24)"
export GEMINATION_AGENT_ID=antigravity-preview-09-2026
bun run src/cli.ts agents serve --port 8084 --local-mcp
```

- `POST /v1/chat/completions` — `model: gemini-agents` or `gemini-agents:<agent-id>` (`gemini-agent` alias accepted), `Idempotency-Key` replay/dedup, `: waiting` keepalive SSE stream
- `POST /v1/responses` · `GET /v1/responses/<id>` · `POST /v1/responses/<id>/cancel` — OpenAI Responses API text `input`/`instructions`, keepalive + SSE events, idempotent replay, retrieval, and cancellation
- `GET /v1/capabilities` · `/v1/models` — Bot Hub contract check and model list
- `GEMINATION_AGENT_TOOLS_FILE` — configure `google_search`, `url_context`, `code_execution`, and `mcp_server` tools
- `GEMINATION_AGENTS_LOCAL_MCP=1` or `--local-mcp` — exposes Gemination's 20 local MCP tools as `gemination_local` using the live tunnel URL from `gemination.lock` or `config.publicUrl`, reusing a 1-hour `gma_` OAuth token (hashes only in `state.json`, invalidated by `revoke`), with prompt-injection boundaries, workspace jail, Secret Shield, and audit logs. `agents serve` also supports `--key-file`, `--config-dir`, `--profile`, and `<configDir>/agents.key`.
- `GEMINATION_BOTHUB_MCP_URL` + `GEMINATION_BOTHUB_PEER_KEY_FILE` — bidirectional Bot Hub peer thread and delegation tools
- **Gemini Agent 2CLI**: `gemi status --agent`, `gemi ask --agent`, `gemi repl --agent`, `gemi ask -m gemini-agents:<id>` (default port `8084`, `GEMINATION_AGENTS_API_KEY` or `agents.key`)

See [docs/agent-track.md](docs/agent-track.md) for full details and Bot Hub setup.

---

## Oh My Pi (omp) subagent integration

One `bun run connect omp` registers three things together (all carry the `managed-by: gemination connect omp` marker, so `bun run connect remove omp` removes only its own files):

| Target | Path | Role |
| --- | --- | --- |
| MCP server | `~/.omp/agent/mcp.json` (`mcpServers.gemination`, `type: "stdio"`) | `mcp__gemination__*` 15 tools + 3 rotation tools |
| Subagent | `~/.omp/agent/agents/gemination.md` | Delegates host work with `agent: "gemination"` (read tools + MCP only, no own spawn) |
| Instruction category | `~/.agents/skills/gemination/SKILL.md` | `skill://gemination` / `/skill:gemination` — tool contract, delegation format, omp-superkit combinations, model prompt register |

Verifying it works:

```sh
bun run connect omp        # register (an existing mcp.json is backed up to .gemination.bak)
bun run connect status     # confirm omp: registered (up to date)
# in an omp session, /mcp reload → mcp__gemination__* appear, and the task tool offers agent: "gemination"
```

- The omp config location follows `PI_CODING_AGENT_DIR` → `PI_CONFIG_DIR`/`OMP_PROFILE` in that order. Skills always install into `~/.agents/skills/` (the root the omp `agents` provider scans).
- Combining with superkit: planning and workflow (`/super`, `/super-plan`, `/super-run`, `/super-loop`, `/super-graph`, `/super-research`, `/superstack`) are superkit's job, while host execution is gemination's. Keep the plan on the main thread and send only the host slice to the `gemination` subagent.
- The registered bun path is the `bun` on `PATH` (for example `/opt/homebrew/bin/bun`), so it survives a brew upgrade.

---

## Google Antigravity (agy) integration

One `bun run connect agy` (or `connect antigravity`) registers the stdio MCP.

| Item | Value |
| --- | --- |
| Config file | `~/.gemini/config/mcp_config.json` (`mcpServers.gemination`) |
| When it is read | **At app start** — after registering, quit Antigravity completely and start it again for the tools to appear |
| Verification | The chat exposes the 15 gemination tools (`local_info`, `read_file`, `undo_file`, `trash_file`, `move_file`, `run_command`, `git_inspect` etc.) + 3 rotation tools |

Caveats:

- In Antigravity 2.36.0 the language server reads exactly the one path above. `~/.gemini/antigravity/mcp_config.json` is not opened in this version, so writing there registers nothing and the tools will not appear.
- This file is shared with other MCP servers (for example `rea`). Registration only adds or replaces the `gemination` key and leaves the other servers and top-level keys alone. The existing file is backed up to `mcp_config.json.gemination.bak`.
- Removal: `bun run connect remove agy` — deletes only the `gemination` key and keeps the other servers.
- Gemini CLI (`connect gemini-cli`) sometimes only shows a "migrate to Antigravity" notice because the personal Google account path was retired. Use `agy` in that case.

---

## License

[MIT License](LICENSE)
