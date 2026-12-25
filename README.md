[English](README.en.md) | [日本語](docs/i18n/README.ja.md) | **한국어** | [简体中文](README.zh-CN.md) | [繁體中文](README.zh-TW.md)

# Gemination (제미네이션) — Gemini Web → Local PC MCP 커넥터

<p align="center">
  <a href="https://gemini.google/overview/"><img src="gemini.webp" alt="Google Gemini의 다채로운 별 모양 로고" width="80%"></a>
</p>

Gemination connects Gemini Web and local MCP clients to an authorized workspace, with a Studio UI, OAuth-protected HTTP transport, stdio integration, and an OpenAI-compatible model gateway.

**Gemination(제미네이션)**은 [gemini.google.com](https://gemini.google.com)의 **공식 MCP 커넥터(Custom Connector)**를 통해 웹 채팅창에서 내 로컬 PC(**macOS · Windows · Linux**)의 파일, 검색, Git, 셸 명령, 백그라운드 프로세스를 제어할 수 있게 해주는 로컬 MCP 서버입니다.

- **크로스 플랫폼 네이티브 지원 (macOS · Windows · Linux)**: macOS Finder/`.command`, Windows PowerShell/`winget`/`.bat`/시작프로그램, Linux `zenity`/`kdialog`/`systemd --user`/`start-ui.sh` 를 하나의 코드베이스로 지원합니다.
- **공식 프로토콜 준수**: Stateless **Streamable HTTP** (`/mcp`) + **OAuth 2.1** (RFC 9728 Protected Resource Metadata, RFC 8414 Authorization Server Metadata, RFC 7591 Dynamic Client Registration, PKCE `S256`, RFC 8707 Resource Indicators) 내장
- **터널 방식 선택 UI 내장**: 실행 시 **Tailscale Funnel(본인 도메인 없이 무료 고정 HTTPS)**, **Cloudflare Quick Tunnel(즉시 임시 HTTPS)**, **직접 HTTPS URL(보유 도메인/Named Tunnel)** 중 원하는 방식을 선택할 수 있습니다.
- **Studio UI 4개 언어 지원**: 한국어 · English · 繁體中文 · 简体中文, 상단 표시줄에서 즉시 전환되며 선택은 `localStorage`에 저장됩니다.
- **이중 포트 로컬 보안 경계**: 외부 터널이 연결되는 MCP 포트(`3847`)와 로컬 전용 Studio 관리 UI 포트(`3848`)를 분리하고, 워크스페이스 격리(dangling symlink 차단), 민감 경로 차단(OS별 자격 증명/키체인/브라우저 프로필 포함), 1회성 로컬 소유자 승인 PIN(`scrypt` 해시), Secret Shield, JSONL 감사 로그를 제공합니다.

---

## 중요 안내: 한국 리전에서의 `gemini.google.com` 맞춤 앱(Custom Apps) 제한 및 해결 방법

Google의 현재 정책상 **`gemini.google.com` 웹 채팅의 '맞춤 앱(Custom Apps / 커스텀 커넥터)' 기능은 미국(US) 지역 + 영어 설정 + 만 18세 이상 개인 Google 계정**으로 제한되어 있어, 한국 리전/한국어 계정에서는 메뉴가 나타나지 않거나 비활성화될 수 있습니다.

Gemination은 한국 리전에서 아래 두 가지 연결 방식을 제공합니다.

1. **한국 리전 즉시 연동 — `stdio` MCP + 1클릭 클라이언트 등록 (`bun run connect`)**:
   - 외부 HTTPS 터널(Tailscale/Cloudflare)이나 웹 '맞춤 앱' 설정 없이 로컬 **Gemini CLI (`@google/gemini-cli`)**, **Claude Desktop**, **Cursor**, **Oh My Pi (omp)**, VS Code / Antigravity 등에 바로 연동됩니다.
   - 특히 Google 공식 **Gemini CLI**는 **한국 개인 Google 계정 로그인**으로 15개 로컬 MCP 도구를 리전 제한 없이 즉시 사용할 수 있습니다.
   ```sh
   npm install -g @google/gemini-cli   # (미설치 시)
   bun run connect gemini-cli           # ~/.gemini/settings.json 자동 등록 (Studio UI에서도 1클릭 가능)
   gemini                               # 개인 Google 계정 로그인 후 `/mcp` 입력해 연결 확인
   ```
2. **한국 `gemini.google.com` 일반 웹 채팅용 Context Pack + Developer Mode**:
   - Gemination Studio UI의 **작업 프롬프트 런처**에서 `파일 트리 + Git diff 자동 첨부`를 켜면 Secret Shield가 적용된 컨텍스트가 프롬프트와 함께 클립보드에 복사되어 일반 한국 `gemini.google.com` 채팅창에 바로 붙여넣어 쓸 수 있습니다.
   - 미국/영어 계정 또는 Developer Mode 접근 가능 계정은 [gemini.google.com/devmode](https://gemini.google.com/devmode) + HTTPS 터널(`Tailscale Funnel` / `Cloudflare Quick Tunnel`)로 공식 Streamable HTTP + OAuth 2.1 커넥터 연결도 그대로 사용할 수 있습니다.

---

## 설치 및 빠른 시작 (macOS · Windows · Linux)

필수 요구 사항: [Bun](https://bun.sh) 1.4+ (**macOS · Windows · Linux** 모두 지원)

```sh
git clone https://github.com/remorser58/gemination.git
cd gemination
bun install --frozen-lockfile
```

터널 방식에 따라 **둘 중 하나만** 준비하면 됩니다 (본인 도메인이 없어도 사용 가능):
- **고정 주소를 원할 때 (추천)**: [Tailscale](https://tailscale.com)
  - macOS: `brew install --cask tailscale` 또는 App Store
  - Windows: `winget install Tailscale.Tailscale`
  - Linux: `curl -fsSL https://tailscale.com/install.sh | sh`
- **가입/설정 없이 바로 시험해볼 때**: `cloudflared`
  - macOS: `brew install cloudflared`
  - Windows: `winget install Cloudflare.cloudflared`
  - Linux: 패키지 관리자 또는 `github.com/cloudflare/cloudflared/releases`

### 방법 A · Gemination Studio GUI로 시작 (추천)

OS별 런처 파일을 더블클릭하거나 터미널에서 `bun run gui`를 실행하세요:

- **macOS**: Finder에서 **[Start-Gemination-UI.command](Start-Gemination-UI.command)** 더블클릭 (또는 `./start-ui.sh`)
- **Windows**: 탐색기에서 **[Start-Gemination-UI.bat](Start-Gemination-UI.bat)** 더블클릭
- **Linux**: `./start-ui.sh` 또는 `bun run gui`

```sh
bun run gui
```

- **처음 실행 시 자동 준비**: 런처 스크립트는 Bun 미설치 시 OS에 맞는 설치(`brew`/공식 스크립트/PowerShell `irm bun.sh/install.ps1 | iex`)를 안내·실행하고, 최초 실행 시 `bun install`과 기본 작업 폴더 설정·PIN 발급을 자동으로 처리합니다. (이전에 Tailscale Funnel 또는 고정 URL을 저장해 둔 경우 GUI를 다시 열면 자동으로 재연결됩니다.)
- **전용 브라우저 프로필 로그인**: Studio의 `연결 및 로그인` 화면에서 **전용 브라우저로 Gemini 열기**를 누르면 선택한 Chromium 계열 브라우저에서 로그인할 수 있습니다. 게이트웨이에는 평소 브라우저가 아닌 전용 프로필을 사용하세요.
- **UI 내 터널 원클릭 제어**: Tailscale Funnel / Quick Tunnel(재등록 주의 안내 포함) / 직접 URL을 UI 안에서 바로 선택해 켜고 끌 수 있습니다.
- **워크스페이스 탐색기 & 보안 제어**: OS 네이티브 폴더 선택기(macOS Finder / Windows 탐색기 / Linux zenity·kdialog), 파일/Git diff 조회(Secret Shield 적용), 실시간 도구 감사 로그, 비상 토큰 차단까지 한 화면에서 조작할 수 있습니다.

### 방법 B · 터미널 CLI로 바로 시작

- **macOS**: **[Start-Gemination.command](Start-Gemination.command)** 더블클릭 또는 `./start.sh`
- **Windows**: **[Start-Gemination.bat](Start-Gemination.bat)** 더블클릭 또는 `bun run up`
- **Linux**: `./start.sh` 또는 `bun run up`

```sh
./start.sh    # macOS/Linux · 또는 bun run up (Windows 포함 전 OS 공통)
```

실행하면 먼저 **터널 방식 선택창**이 나타납니다:

```text
  [1] Tailscale Funnel (추천 · 무료 고정 HTTPS · 본인 도메인 불필요)
  [2] Cloudflare Quick Tunnel (임시 HTTPS · 계정/도메인 불필요)
      - 주의: 서버를 껐다 켜면 URL이 매번 바뀌므로,
        재시작할 때마다 gemini.google.com 커넥터를 다시 등록해야 합니다.
  [3] 직접 HTTPS URL 입력 (보유 도메인 / Cloudflare Named Tunnel)
  [4] 로컬 전용 (127.0.0.1 · 외부 터널 없음 / 테스트용)
```

선택 후에는 의존성 확인, 기본 워크스페이스 루트(`~/Projects` 등) 자동 설정, **Approval Code (`XXXX-XXXX-XXXX`)** 발급, HTTPS 터널 시작, 그리고 **`Gemini MCP URL` 클립보드 자동 복사**까지 한 번에 진행됩니다.

---

## 터널 방식 비교 (도메인이 꼭 필요한가요?)

| 선택지 | 본인 도메인 | 계정 필요 | 서버 재시작 시 URL 유지 | 특징 |
| --- | --- | --- | --- | --- |
| **1. Tailscale Funnel (추천)** | **불필요** (`*.ts.net` 무료 발급) | Tailscale 계정 | **유지됨 (고정)** | Gemini에 한 번만 등록하면 재시작 후에도 그대로 사용 |
| **2. Cloudflare Quick Tunnel** | **불필요** (`*.trycloudflare.com`) | **불필요** | **변경됨 (재등록 필요)** | 설치만 하면 5초 만에 테스트 가능, 단 재시작 시 Gemini 커넥터 재등록 필요 |
| **3. 직접 HTTPS URL 입력** | 보유 도메인 또는 자체 서버 | 선택 | **유지됨 (고정)** | Cloudflare Named Tunnel / Caddy / Nginx 등 연결 |

> **중요 (Cloudflare Quick Tunnel 사용 시 주의)**
> Cloudflare Quick Tunnel(`https://<random>.trycloudflare.com`)은 일회성 터널이라 **서버를 껐다 켜면 URL이 매번 바뀝니다.**
> 따라서 서버를 재시작할 때마다 `gemini.google.com`의 커넥터를 다시 등록해야 합니다. 매번 재등록하는 번거로움을 없애려면 **[1] Tailscale Funnel**을 사용하세요.

---

새로 자동 발급된 승인 코드는 한글 두벌식이나 전각으로 입력하거나 하이픈을 생략해도 됩니다. 기존 코드와 사용자 지정 PIN은 이전 입력 규칙을 유지합니다. 계정 전환 모듈이 없으면 Studio에서 복구 방법을 확인하세요. Rust와 Cargo를 설치한 뒤 `bun run core:build`를 실행하면 됩니다.

## Tailscale Funnel 최초 1회 설정 (본인 도메인 불필요 · 미국/영어 계정 또는 Developer Mode용)

`TAILSCALE_BIN`으로 CLI 실행 파일을 지정하고 `TS_SOCKET`으로 기본값과 다른 tailscaled 소켓 경로를 지정할 수 있습니다. 상태 조회와 Funnel이 같은 소켓을 사용합니다.

연결 후 `tailscaled`가 재시작되면 Gemination은 같은 주소와 포트에서 Funnel을 자동으로 다시 엽니다. 재연결 중에는 Studio에 시작 중으로 표시됩니다. 터널을 중지하거나 다른 방식으로 전환하면 재시도를 취소하고 Gemination이 연 연결만 닫습니다.

Tailscale이 이미 설치/로그인되어 있다면 개인 도메인 없이 무료 고정 HTTPS 주소(`https://<내장비>.<tailnet>.ts.net`)를 받을 수 있습니다.

1. 사용 중인 OS(macOS / Windows / Linux)에 Tailscale을 설치 및 로그인합니다.
2. [Tailscale Admin Console → DNS](https://login.tailscale.com/admin/dns)에서 **MagicDNS**와 **HTTPS Certificates**가 활성화되어 있는지 확인합니다.
3. `./start.sh` 또는 Studio GUI에서 **Tailscale Funnel**을 선택합니다.
   - 계정에 Funnel 권한이 아직 꺼져 있다면 활성화 링크(`https://login.tailscale.com/...`)가 안내됩니다. 브라우저에서 한 번만 열어 **Enable Funnel**을 누르면 자동으로 연결이 이어집니다.

---

## `gemini.google.com` 연결 방법

1. [gemini.google.com](https://gemini.google.com)에 로그인합니다. *(Google Workspace/학교 계정은 관리자 정책에 따라 커스텀 커넥터가 비활성화되어 있을 수 있으며, 개인 Google 계정에서 동작합니다.)*
2. 왼쪽 사이드바에서 **Customize (맞춤설정)** → **Connectors (커넥터)** → **+ Custom** 을 클릭합니다.
3. **MCP Server URL**에 터미널 또는 Studio UI에 표시된 `https://.../mcp` 주소를 입력합니다.
4. **Client ID / Client Secret** 입력란은 **비워둡니다** (Dynamic Client Registration으로 자동 등록됨).
5. **Next** → 위험 안내 동의 후 **Connect** → Google 계정 연결 화면에서 **Agree and continue** 를 클릭합니다.
6. `gemination` 로컬 승인 화면이 열리면 발급받은 **Local Owner Approval Code (`XXXX-XXXX-XXXX`)** 를 입력하고 **Approve Connection** 을 클릭합니다.
7. 이후 Gemini 채팅창에서 `@` 커넥터 또는 일반 프롬프트로 로컬 파일 조회/수정 및 명령 실행을 지시할 수 있습니다.

---

## 제공되는 편의 기능

- **실행 시 터널 & 폴더 선택창 (`./start.sh` / `Start-Gemination.command` / `Start-Gemination.bat`)**:
  - `[1] Tailscale Funnel (추천)`, `[2] Cloudflare Quick Tunnel`, `[3] 직접 HTTPS URL`, `[4] 로컬 전용` 중 선택
  - `[s]` 메뉴에서 **OS 네이티브 폴더 선택 팝업** (macOS Finder / Windows 탐색기 / Linux zenity·kdialog)과 **안전 모드(읽기 전용) / 개발 모드** 프리셋 바로 설정
  - `Tailscale` / `cloudflared` 미설치 시 OS 패키지 관리자(`brew` / `winget`) 자동 설치 제안 및 Tailscale Funnel 최초 활성화 링크 브라우저 자동 열기
- **독립 포트의 로컬 전용 Studio UI (`http://127.0.0.1:3848/`)**:
  - 외부 터널·리버스 프록시가 절대 도달할 수 없도록 MCP 포트(`3847`)와 별도의 loopback 전용 포트(`port + 1`, 기본 `3848`)에서 동작 (`Host`, 프록시 헤더, `Sec-Fetch-Site`, CSRF 토큰 이중 검증)
  - MCP URL 원클릭 복사, 1회성 승인 PIN 재발급, 허용 폴더 추가/삭제, 쓰기/셸/시크릿 마스킹 실시간 토글, 최근 도구 감사 로그 조회, **원클릭 토큰 비상 차단(Revoke All)**
  - **연결 상태와 남은 행동**: 미연결 → 승인 대기(PIN 발급됨) → 토큰 발급됨·도구 호출 대기 → 연결됨(클라이언트·시각) 순서로 표시하고, 거절하거나 응답하지 않은 승인은 `승인 거절·취소됨`으로 표시합니다. `남은 행동` 목록이 폴더·쓰기 권한·커넥터·채팅 설정 중 남은 단계로 안내합니다. 연결 기록은 메모리에만 있어 재시작 후에는 다음 도구 호출 성공 때 다시 `연결됨`이 됩니다.
  - **작업 이어 하기**: 프로필별로 마지막 승인 폴더와 Gemini 채팅 주소를 `<설정 폴더>/studio-state.json`에 기억합니다. 런처는 그 채팅을 열고 프롬프트를 복사하며, 클립보드 쓰기가 막히면 선택 가능한 텍스트 상자로 보여 줍니다. 채팅 주소는 저장·교체·삭제하거나 새 채팅으로 바꿀 수 있습니다.
  - **파일 실행 영수증**: `write_file`·`edit_file`은 파일을 바꾸기 전에 작업을 `<기본 설정 폴더>/file-receipts.jsonl`에 대기 중으로 기록하고, 실행한 뒤 영수증(작업 ID, 경로, 전후 SHA-256, 바이트 수, 변경 여부)을 남겨 결과에 함께 돌려줍니다. 대기 기록을 쓰지 못하면 파일을 바꾸지 않습니다. Studio의 최근 파일 패널은 현재 프로필과 승인 폴더에 해당하는 완료된 영수증만 보여 줍니다. 같은 설정 폴더의 프로필들은 파일 변경을 차례로 실행하며, 다른 프로필에서 보낸 재시도도 앞선 작업 기록과 대조합니다. 같은 추가·편집 요청이 반복되면 파일을 다시 바꾸지 않고 `changed: false`와 `duplicateOf`로 앞선 작업을 가리킵니다. 파일을 바꾼 뒤 영수증을 쓰지 못했거나 프로세스가 죽었어도, 같은 요청을 다시 보내면 언제 보내든 파일을 다시 바꾸지 않습니다. 영수증 없이 끝난 마지막 변경의 시작 내용과도 의도한 내용과도 파일이 다르면(변경이 중간에 멈춘 경우 등), 그 파일의 추가·편집을 거부합니다. 파일을 확인해 `write_file`로 덮어쓰면 다시 됩니다. 변경 직후 파일 내용이 의도와 다르면(Gemination 밖의 프로그램이 동시에 바꾼 경우 등) 영수증을 남기지 않고 오류를 돌려줍니다.
- **실행 중 터미널 단축키**:
  - `c` (MCP URL 복사) · `p` (새 PIN 발급) · `d` (Studio UI 열기) · `g` (Gemini Web 열기) · `r` (모든 토큰 즉시 폐기) · `q` / `Ctrl+C` (종료)
- **자동 시크릿 마스킹 (Secret Shield)**:
  - `read_file` / `run_command` / 로컬 미리보기·감사 로그에서 OpenAI/Anthropic/GitHub/AWS/Google/Stripe/Slack 키, `gma_`/`gmr_`/`gsec_` 토큰, Bearer 헤더, JWT, PEM 개인키, 자격증명 포함 URL, `API_KEY=`/`PASSWORD=`/`PIN=` 설정값을 자동 감지해 `[... hidden]` 처리한 뒤 전송·기록합니다 (`--no-secret-shield` 또는 UI에서 해제 가능).
- **안정성 & OS별 백그라운드 상시 실행**:
  - **외부 HTTPS 셀프 체크**: 터널 시작 직후 실제 외부 HTTPS 도달 가능 여부를 자동 점검
  - **잠자기 방지 (OS별 네이티브)**: macOS(`caffeinate`) · Windows(`SetThreadExecutionState`) · Linux(`systemd-inhibit`) 지원 (`--no-caffeinate`로 해제 가능)
  - **중복 실행 방지 락 & 포트 자동 전환**: 동일 프로필 중복 실행 차단, 기본 포트 점유 시 빈 포트로 자동 이동
  - **멀티 프로필 & 로그인 자동 시작**: `--profile <name>`, `bun run config`, `bun run service:install` (macOS LaunchAgent / Linux `systemd --user` / Windows 시작프로그램 `.vbs`) 지원

---

## 제공 MCP 도구 (15종)

| 도구 | 설명 | 권한 |
| --- | --- | --- |
| `local_info` | 호스트 OS/아키텍처, 허용 루트(`roots`/`readonlyRoots`), 기능 플래그, 실행 중 프로세스 수 조회 | 읽기 |
| `list_directory` | 허용된 루트 내 디렉터리 목록 조회 (`recursive`, `maxDepth`, `limit`) | 읽기 |
| `read_file` | UTF-8 텍스트 파일 줄 범위 읽기 (바이너리·초대형 파일 자동 차단) | 읽기 |
| `write_file` | 파일 생성, 덮어쓰기, 이어쓰기 (`--read-only` 시 차단) | 쓰기 |
| `edit_file` | 정확한 텍스트 블록 치환 (`replaceAll` 지원) | 쓰기 |
| `undo_file` | `write_file`·`edit_file`·`trash_file`·`move_file` 변경 전 스냅샷 복원·생성 파일 삭제 취소 및 영수증 조회 | 쓰기 |
| `trash_file` | 셸(`--no-shell`) 없이도 기존 파일을 스냅샷 백업 + 영수증 기록 후 안전 삭제 (`undo_file` 복구 가능) | 쓰기 |
| `move_file` | 셸(`--no-shell`) 없이 허용된 쓰기 루트 내 파일 이동/이름 변경 (이동 전 스냅샷 자동 보관) | 쓰기 |
| `search_files` | `rg` 기반(미설치 시 순수 TS 폴백) 본문/파일명 검색 | 읽기 |
| `run_command` | 허용 루트 내 셸 명령 실행 (타임아웃·출력 바이트 제한) | 실행 |
| `start_process` | 장기 실행 빌드/테스트/서버를 백그라운드 프로세스로 시작 | 실행 |
| `poll_process` | 백그라운드 프로세스 상태 및 증분 stdout/stderr 조회 | 읽기 |
| `stop_process` | 백그라운드 프로세스 종료 (`SIGTERM` / `SIGKILL`) | 실행 |
| `list_processes` | 현재 세션에서 실행한 백그라운드 프로세스 목록 | 읽기 |
| `git_inspect` | `status`, `diff`, `log`, `branch` 읽기 전용 점검 | 읽기 |

계정 로테이션 도구 3종이 추가로 제공됩니다(위 15종의 입출력 계약은 그대로):

| 도구 | 설명 | 권한 |
| --- | --- | --- |
| `accounts_status` | 활성 계정, 계정별 마지막 성공/실패/쿨다운, `waiting_for_quota` 상태 | 읽기 |
| `accounts_wait_ready` | 사용 가능한 계정이 나올 때까지 폴링, 상한 초과 시 `retry_after` 오류 | 읽기 |
| `work_context` | 작업 키 단위 컨텍스트 조회/기록(진행 요약, 열린 파일, 스레드, 계정 인계) | 쓰기 |

---

## 보안 모델 요약

1. **Loopback 바인딩 및 관리 포트 분리**: MCP/OAuth(`3847`)와 Studio 관리 UI(`3848`) 모두 `127.0.0.1`에만 바인딩되며, 터널은 MCP 포트로만 연결되어 관리 API(`/_local/*`)에 외부나 리버스 프록시가 접근할 수 없습니다.
2. **OAuth 2.1 + 1회성 소유자 PIN 동의**: 모든 `/mcp` 호출은 유효한 Bearer 토큰이 필요하며, 브라우저 동의 시 `scrypt` + `timingSafeEqual`로 검증되는 1회성 PIN(승인 즉시 자동 폐기·재회전, 글로벌 5회/5분 실패 잠금)을 요구합니다.
3. **토큰/시크릿 해시 저장**: `~/.config/gemination/state.json` (`0600`)에는 원본 토큰·PIN·시크릿을 저장하지 않고 해시만 기록합니다.
4. **Redirect URI 화이트리스트**: DCR 및 인가 요청 시 Google 공식 OAuth 리다이렉트 호스트(`oauth-redirect.googleusercontent.com`, `oauth-redirect-sandbox.googleusercontent.com`, `oauth-redirect-test.googleusercontent.com`, `vertexaisearch.cloud.google.com`) 및 로컬 테스트 주소(`127.0.0.1`, `localhost`)만 허용하며 프래그먼트(`#`)·userinfo 포함 URI를 거부합니다.
5. **워크스페이스 격리 + Dangling Symlink & 민감 경로 차단**: `lstatSync`·`readlinkSync`·`realpathSync` 기반으로 깨진 심볼릭 링크를 악용한 탈출을 차단하며 `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.kube`, `~/.docker`, `~/.npmrc`, `~/.netrc`, `~/.git-credentials`, `~/.config/{gh,gcloud,gemination}`, `~/Library/Keychains`, Chrome 사용자 데이터 접근을 차단합니다.
6. **최소 권한 플래그 및 주의사항**: `checkCommandSafety`는 우발적 파괴 명령을 막는 안전 가드레일이며 OS 수준 샌드박스가 아닙니다. 신뢰할 수 없는 저장소를 다룰 때는 **안전 모드(`--read-only --no-shell`)** 사용을 권장합니다. `--no-shell` 모드에서는 `rg`/`git` 외부 실행 옵션과 함께 Git이 저장소 정보로 읽을 파일 쓰기도 차단됩니다. `.git` 폴더 안의 파일(`config`·`hooks`·`commondir`·`info/attributes` 등), `.git` 파일, 그리고 쓰고 나면 Git이 저장소로 인식할 폴더(`HEAD`와 `objects`·`refs`, 또는 `HEAD`와 `commondir`이 파일·폴더 종류와 관계없이 있는 bare 저장소 형태) 안의 파일이 대상이며, 이름은 대소문자와 NTFS 스트림 표기를 무시하고 비교합니다. `git_inspect`는 모드와 관계없이 저장소 설정(로컬·작업 트리 범위와 그 설정이 포함한 파일)에 정의된 필터 명령(`filter.<이름>.clean`·`smudge`·`process`)을 실행하지 않고, 이름을 읽을 수 없는 필터가 있으면 검사하지 않습니다. 전역·시스템 설정의 필터(예: Git LFS)는 그대로 적용됩니다.
7. **감사 로그 & 즉시 폐기**: 모든 도구 호출은 `~/.config/gemination/audit.jsonl`에 시크릿 마스킹 후 기록되며, `bun run revoke` 또는 UI로 모든 활성 토큰을 즉시 폐기할 수 있습니다.

---

## CLI 명령어

기본 HTTP와 `stdio`는 기존 MCP 도구 이름을 유지합니다. 신뢰하는 로컬 클라이언트로 여러 작업을 묶어 실행하려면 `bun run stdio --code-mode`를 사용하세요. 이 실행에 한해 `search_tools`로 도구를 조회하고 `execute_code`로 Bun의 TypeScript·JavaScript 또는 설치된 Python 3 코드를 실행할 수 있습니다. **코드는 현재 OS 사용자의 권한으로 실행됩니다.** 쓰기와 셸이 모두 허용되고 읽기 전용 루트가 없는 경우에만 시작합니다. 시간 제한이 지나도 이미 시작한 도구 작업은 계속될 수 있습니다.

```sh
bun run gui                                       # Gemination Studio GUI + 로컬 MCP 1클릭 연동 + Chrome 로그인
bun run connect gemini-cli                        # 한국 리전용 Gemini CLI stdio MCP 자동 등록 (터널 불필요)
bun run connect claude                            # Claude Code (~/.claude.json) stdio MCP 자동 등록
bun run connect codex                             # Codex CLI (~/.codex/config.toml 관리 블록) stdio MCP 자동 등록
bun run connect opencode                          # OpenCode (~/.config/opencode/opencode.json) stdio MCP 자동 등록
bun run connect agy                               # Google Antigravity stdio MCP 자동 등록 (~/.gemini/config/mcp_config.json, 재시작 필요)
bun run connect omp                               # Oh My Pi (omp) stdio MCP 자동 등록 (~/.omp/agent/mcp.json)
bun run connect claude-desktop                    # Claude Desktop stdio MCP 자동 등록
bun run connect cursor                            # Cursor stdio MCP 자동 등록
bun run stdio                                     # MCP stdio 서버 직접 실행 (JSON-RPC over stdin/stdout)
bun run up                                        # 터널 선택창 + 자동 초기화 + Studio UI 안내 + URL 복사
bun run setup                                     # 작업 폴더(Finder 선택)·보안 모드·기본 터널 마법사
bun run start:tailscale                           # 선택창 없이 Tailscale Funnel 바로 실행
bun run start:quick                               # 선택창 없이 Cloudflare Quick Tunnel 바로 실행
bun run serve:local                               # 터널 없이 로컬(127.0.0.1)만 실행
bun run config get                                # 현재 설정 JSON 조회
bun run config read-only on                       # 안전 모드(쓰기 차단) 전환
bun run config add-root ~/MyProject               # 쓰기 허용 폴더 추가
bun run config add-readonly-root ~/ReferenceRepos  # 읽기 전용 참조 폴더 추가 (상위 읽기/하위 쓰기 계층화 가능)
bun run service:install                           # OS 로그인 시 백그라운드 자동 시작 등록 (LaunchAgent / systemd / Startup)
bun run service:status                            # 백그라운드 서비스 및 실행 상태 확인
bun run service:uninstall                         # 백그라운드 자동 시작 해제
bun run src/cli.ts up --profile work              # 별도 프로필(`work`)로 독립 실행
bun run src/cli.ts serve --tunnel none --public-url https://gemination.yourdomain.com
bun run credentials --rotate-pin                  # 승인 PIN 재발급
bun run credentials --rotate-static-client        # 수동/Enterprise용 정적 Client ID/Secret 재발급
bun run revoke                                    # 발급된 모든 OAuth 토큰 폐기
bun run doctor                                    # Bun, Tailscale, cloudflared, caffeinate, rg, git, 포트 점검
bun run typecheck && bun test tests               # 타입체크 및 테스트
bun run core:build                                # Rust rotation-core 사이드카 빌드 (최초 1회, 이후 자동)
                                                  # 업데이트 후 사이드카 프로토콜 오류가 나면 다시 실행하고, GEMINATION_ROTATION_CORE를 쓴다면 새 경로로 바꾼 뒤 재시작
bun run core:test                                 # Rust 코어 단위 테스트
bun run core:bench                                # 계정 선택/쿨다운/컨텍스트 핫패스 벤치마크
```

### 2cli 직접 호출 (`gemi` / `gemination ask|repl|status`)

로컬 프로바이더 게이트웨이(`http://127.0.0.1:8083/v1`)와 Gemini Agent 트랙(`http://127.0.0.1:8084/v1`)을 스크립트나 터미널에서 바로 호출할 수 있습니다([스킬 문서](skills/gemination-cli/SKILL.md)).

```sh
bun run install-cli --json                        # ~/.local/bin/gemi 및 gemination 셸 래퍼 설치
export GEMINATION_PROVIDER_API_KEY="your-key"     # Gemini Web: 또는 --key-file / ~/.config/gemination/provider.key
gemi status --json                                # Gemini Web: /v1/capabilities, /v1/models, /v1/pool 조회
gemi ask --json "현재 작업 요약해줘"              # 단발 질의 (Idempotency-Key 자동 부여)
git diff | gemi ask -f src/cli.ts --json "리뷰"   # stdin + -f 파일 첨부 조합
gemi ask -s my-work -a work --json "이어서 답변"  # 세션/계정 핀 지정 + -o 파일 저장 가능
gemi repl -m gemini-web                           # Gemini Web 대화형 REPL (/model, /account, /session, /new, /status)

export GEMINATION_AGENTS_API_KEY="agent-key"     # Gemini Agent: 또는 --key-file / ~/.config/gemination/agents.key
gemi status --agent --json                        # Gemini Agent: /v1/capabilities, /v1/models 조회
gemi ask --agent --json "작업 폴더를 정리해줘"     # Gemini Agent 단발 질의 (모델은 gemini-agents, 기본 포트 8084)
gemi ask -m gemini-agents:my-agent --json "이어서"  # 모델 접두사로도 Agent 트랙 자동 선택
gemi repl --agent                                # Gemini Agent 대화형 REPL (/new는 이력만 초기화)
```

### 웹 다계정 로테이션

한 Google 계정이 한도·차단에 걸리면 다음 계정으로 넘어갑니다. 계정 1개 = 설정 프로필 1개
(`~/.config/gemination/profiles/<name>`) = 브라우저 프로필 1개이고, 기존에 이미 로그인해 둔
브라우저 프로필을 그대로 계정에 연결할 수 있습니다(쿠키·세션 파일은 읽거나 복사하지 않습니다).

```sh
bun run src/cli.ts profiles discover              # 이미 로그인된 Chrome/Brave/Edge/Safari 프로필 목록 (읽기 전용)
bun run src/cli.ts profiles add work --profile-ref Chrome:Default   # 계정 추가 + 기존 프로필 연결
bun run src/cli.ts profiles list                  # 계정 목록 (active/selected/쿨다운)
bun run src/cli.ts profiles status --json         # 상태: active, selected, 계정별 성공/실패/쿨다운, next_retry_at
bun run src/cli.ts profiles rotate on|off         # 로테이션 켜기/끄기
bun run src/cli.ts profiles success work          # 실제 요청 성공 보고 (그 계정에 머묾)
bun run src/cli.ts profiles failure work --text "usage limit reached"   # 실패 보고 → 신호 자동 분류
bun run src/cli.ts profiles wait                  # 전 계정 쿨다운 시 회복까지 폴링 (상한 기본 10분)
bun run src/cli.ts profiles open work             # 해당 계정 브라우저로 Gemini Web 열기
```

실패 신호는 실제 응답에서만 판단합니다: 한도/쿼터 초과, 429, 로그인 만료, 캡차·차단. 성공한 계정에
머물며, 실패가 아닌 이유로는 전환하지 않습니다. 모든 계정이 쿨다운이면 60초부터 지수 백오프(상한
15분)로 회복을 폴링하고, 대기 상한을 넘으면 `retry_after`와 함께 명확한 오류를 돌려줍니다
(MCP: `accounts_wait_ready`). 같은 설정 폴더의 계정은 `work_context`에서 같은 작업 키를 공유합니다.
CLI에서 `profiles failure <계정> --work-key <작업 키>`로 인계한 뒤 새 프로필의 MCP에서 그 키로 이어갈 수 있습니다.
이전 버전이 각 프로필에 저장한 기록도 공용 기록에 이어집니다.

자세한 아키텍처와 UI 설계는 [docs/architecture.md](docs/architecture.md) 및 [docs/design.md](docs/design.md)를 참고하세요.

---

## OpenAI 호환 모델 게이트웨이

### 로컬 장기 기억과 세션 유지

브라우저 게이트웨이는 원문을 로컬에 암호화해 보관하고, 현재 질문의 근거를 검색해 제한된 모델 문맥에 다시 넣을 수 있습니다. `bun run provider omp`는 기존 OMP 세션에 기억 도구와 네이티브 저장 영수증을 연결하는 동반 확장도 설치합니다. 단독 API에서는 `/v1/sessions/<이름>/chat/completions`에 새 메시지만 보내 같은 대화를 이어갑니다. OMP와 단독 세션은 원본 ID를 명시해 같은 기억을 재사용할 수 있습니다.

기억 처리에는 추가 모델·임베딩 호출이 없습니다. 모든 기록을 동시에 추론하는 물리적 1M 컨텍스트로 광고하지 않으며, OMP 자체의 기존 압축 처리도 별개입니다. [사용법·저장 계약·복구 절차](docs/local-memory.md)와 [실제 OMP 비교 범위](docs/benchmarks/local-memory-20261210.md)를 확인하세요.

### 다계정 API 풀과 계정별 프록시

`provider serve --pool <JSON 파일>`로 최대 32개의 계정을 하나의 API에 묶을 수 있습니다. 계정별 전용 브라우저와 대화 상태를 분리하며, Chromium 계정에는 HTTP·HTTPS·인증 없는 SOCKS5 프록시를 고정할 수 있습니다. 계정 선택 전에 풀 전체의 요청 키를 확인하고, 전송 여부가 불명확한 요청은 다른 계정에서 재실행하지 않습니다.

`provider validate --pool <파일>`로 설정을 먼저 검사하고, `provider login --pool <파일> --account <별칭>`으로 로그인한 뒤 실행하세요. `provider pool-status`는 인증된 상태·대기 사유·다음 조치를 보여줍니다. 기존 Studio의 수동 계정 회전과는 별도 설정입니다. [풀 설정·운영 가이드](docs/provider-pool.md)와 [예제 JSON](docs/provider-pool.example.json)에 동시성, 복구, 프록시 인증, 재시작 및 검증 범위를 정리했습니다. 아래 단일 계정 설명의 네트워크 공통 쿨다운은 기본 네트워크 경로에 적용되며, 명시적 프록시는 정규화된 엔드포인트별로 공유합니다.

Gemination 모델 게이트웨이는 로컬 `http://127.0.0.1:8083/v1`에서 OpenAI 호환 API를 제공합니다. 아래 명령은 Gemination 릴리스 소스를 내려받고 위 설치 절차를 마친 폴더에서 실행하세요.

### Aside 없이 Chrome·Edge·Brave·Chromium으로 실행

macOS·Windows·Linux에서 이미 설치한 브라우저를 씁니다. 브라우저나 WebDriver를 추가로 받지 않습니다. **평소 프로필을 연결하지 말고**, 다음과 같이 Gemination 전용 프로필에서 지정할 Google 계정 **하나만** 직접 로그인하세요. 로그인할 때는 디버깅을 켜지 않습니다.

```sh
export GEMINATION_BROWSER=chrome                 # edge, brave, chromium도 가능
export GEMINATION_GOOGLE_ACCOUNT='you@example.com'
export GEMINATION_PROVIDER_API_KEY="$(bun -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')"
bun run provider build-browser                   # Go 1.23 이상, 이 버전의 게이트웨이로 다시 빌드
bun run provider login                           # 직접 로그인한 뒤 이 전용 브라우저만 완전히 종료
bun run provider serve                           # 기본: 창 방식
```

두 번째 터미널에서 같은 API 키로 `bun run provider omp`를 실행하세요. PowerShell에서는 `export` 대신 `$env:GEMINATION_BROWSER = 'edge'`처럼 설정합니다. 기존 Aside 설정과 함께 쓰지 마세요. Aside 서비스는 그대로 두고 **새 프로세스의 환경에서만** `GEMINATION_ASIDE_PROFILE`을 빼면 됩니다.

| 설정 | CLI | 용도 |
|---|---|---|
| `GEMINATION_BROWSER` | `--browser chrome\|edge\|brave\|chromium\|ego-lite` | 선택한 제품의 표준 설치 경로에서 실행 파일을 찾습니다. `ego-lite`는 macOS·Windows 전용입니다. |
| `GEMINATION_CHROME_BIN` | `--browser-bin <경로>` | 자동 탐색 대신 설치한 실행 파일을 직접 지정합니다. 로그인과 실행에 같은 파일을 쓰세요. |
| `GEMINATION_BROWSER_PROFILE_DIR` | `--browser-profile-dir <절대경로>` | 기본은 Gemination 설정 폴더의 `browser-profile`. 별도 위치를 쓰려면 아직 없는 경로를 지정하세요. Gemination이 본인 전용으로 만듭니다(macOS·Linux는 비어 있는 디렉터리도 받습니다). |
| `GEMINATION_BROWSER_HEADLESS=0` 또는 `1` | `--headed` 또는 `--headless` | 기본은 `0`(창); 로그인은 이 설정과 관계없이 창에서 합니다. |
| `GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION=1` | 없음 | 기본은 꺼짐. 혼자 쓰는 Mac에서만 아래의 위치 확인 두 가지를 건너뜁니다. 켜면 실행할 때마다 경고합니다. |

CLI가 환경 변수보다 우선합니다. 이름 있는 Gemination 프로필은 `bun run src/cli.ts profiles open <이름> --browser chrome`에서 로그인한 뒤 `bun run provider serve --profile <이름> --browser chrome`으로 사용합니다. Studio의 **전용 브라우저로 Gemini 열기**도 같은 브라우저 설정을 사용합니다. 로그인 창을 남겨 두면 전용 프로필을 동시에 열 수 없습니다. [Chrome 136부터 기본 프로필에는 원격 디버깅이 적용되지 않습니다.](https://developer.chrome.com/blog/remote-debugging-port)

별도 전용 디렉터리는 MCP 도구에 승인한 작업 폴더 **밖에** 두세요. 그 안에 두더라도 MCP 파일 도구(읽기·쓰기·수정·되돌리기·목록·검색)와 Studio 파일 보기는 Gemination이 표시한 전용 프로필 안의 파일을 위치와 관계없이 열거나 보여 주지 않습니다. `git_inspect`와 Studio의 Git·컨텍스트 보기도 저장소 안의 전용 프로필을 상태와 변경 내용에서 뺍니다. 폴더를 옮기거나 지운 뒤에도 Git의 인덱스나 마지막 커밋에 남은 프로필(전용 표시 파일이나 Chromium의 `Local State`가 있는 폴더)은 계속 뺍니다. 셸 도구(`run_command`, `start_process`)로 실행한 명령과 OMP 같은 클라이언트의 자체 읽기·셸 도구는 이 보호를 거치지 않습니다. 이런 도구는 전용 프로필을 읽거나, 그 프로필로 브라우저를 열어 로그인한 세션을 조작할 수 있습니다. 게이트웨이는 요청마다 Gemination 체크아웃의 코드(`src`, `node_modules`)를 실행하므로, 그 파일을 바꿀 수 있는 쓰기 도구도 세션에 닿을 수 있습니다. Gemini가 이 세션에 닿지 않게 하려면 `--read-only --no-shell`로 실행하고 자체 파일·셸 도구가 없는 클라이언트를 쓰거나, 게이트웨이(`provider serve`)를 MCP 서버와 다른 OS 계정에서 그 계정만 바꿀 수 있는 체크아웃과 Bun으로 실행하세요. Gemination 체크아웃은 승인한 작업 폴더 밖에 두세요. 기존 Gemination `browser-profile`을 처음 연결할 때는 `provider login`으로 열고 종료하세요. 임의의 기존 프로필이나 다른 실행 파일로 준비한 디렉터리는 게이트웨이가 인수하지 않습니다.

로그인한 세션이 들어갈 폴더라서, 처음 사용할 때 다른 사용자가 열 수 없도록 권한을 바꿉니다(macOS·Linux `chmod 700`, macOS는 상위 폴더에서 물려받은 접근 제어 목록(ACL)도 지움). Windows는 Gemination이 처음부터 본인·Administrators·SYSTEM만 열 수 있게 만든 폴더만 쓰고, 이미 있는 빈 폴더는 받지 않습니다(기존 `browser-profile` 제외). 이 폴더나 상위 폴더가 다른 사용자 소유이면 거부하고, Windows에서는 폴더 안 모든 하위 항목의 소유자도 확인하며 어느 깊이에든 링크(정션 등)가 있으면 거부합니다. Windows에서 이 확인이 30초를 넘으면 실행을 멈추고 새 디렉터리를 쓰라고 알립니다. macOS·Linux에서 root 소유 상위 폴더는 허용합니다. Windows에서는 Administrators·SYSTEM·TrustedInstaller 소유 상위 폴더를 허용합니다. 나중에 다른 사용자가 열 수 있게 바뀌면(macOS ACL 허용 항목 포함) 실행을 멈춥니다. 게이트웨이는 요청마다 브라우저를 열기 전에 같은 확인을 다시 합니다. 요청 중에 거부되면 아무것도 보내지 않고 `503 browser_profile_refused`로 답하며, 게이트웨이를 다시 시작하면 거부 이유가 표시됩니다. 그동안 누가 바꿨을 수 있으니 권한을 되돌려 다시 쓰지 말고 새 디렉터리를 만들어 한 번 로그인하세요.

전용 프로필의 위치도 확인합니다. 상위 폴더 중 하나라도 다른 사용자가 항목을 추가·삭제·이름 변경할 수 있으면 거부합니다. macOS·Linux에서는 `/tmp`처럼 고정 비트가 있는 폴더를 빼고, 다른 사용자나 그룹이 쓸 수 있는 상위 폴더를 거부합니다. 그룹을 다른 계정과 함께 쓰는지, Linux의 POSIX ACL이 쓰기를 허용하는지는 권한 비트로 구별할 수 없기 때문입니다. 데스크톱 Linux처럼 umask가 002이면 직접 만든 폴더도 그룹이 쓸 수 있어 거부되니, `chmod g-w`로 바꾸거나 없는 폴더는 Gemination이 만들게 하세요. macOS는 ACL 허용 항목도 확인합니다. Windows는 상위 폴더의 접근 제어 목록을 확인합니다. 볼륨 루트에서는 모든 로그인 사용자의 폴더 추가 권한이 기본값이라 허용합니다. 없는 상위 폴더는 Gemination이 만듭니다. Windows에서는 프로필과 같은 권한으로 만듭니다. macOS에서는 위 폴더부터 하나씩 물려받은 ACL을 지우며, 그 사이 링크나 다른 사용자의 폴더로 바뀐 폴더를 거부합니다. macOS에서 [‘이 볼륨에서 소유권 무시’](https://support.apple.com/ko-kr/guide/mac-help/mchlp1204/mac)를 켠 외장 디스크는 Mac의 모든 사용자가 그 디스크의 파일을 열 수 있어서 거부합니다. 디스크 설정을 확인할 수 없을 때도 거부합니다. 소유권을 무시하던 동안 그 디스크에 만든 프로필과 상위 폴더는 나중에 소유권을 켜도 다른 사용자가 열 수 있을 수 있습니다. 소유권을 켠 뒤에는 그동안 만든 폴더를 지우고, 소유권을 켠 뒤 새로 만든 폴더 아래에 새 디렉터리를 만들어 한 번 로그인하세요.

Windows에서는 Windows가 실제로 여는 폴더를 기준으로 확인합니다. `subst`로 만든 드라이브 문자나 정션(junction)을 거치는 경로는 그 실제 폴더와 상위 폴더를 확인하고, 브라우저에도 그 실제 경로를 넘깁니다. 그래서 볼륨 루트 예외는 실제 볼륨 루트에만 적용됩니다. 네트워크 폴더(UNC 경로, 네트워크 드라이브 문자)는 그 폴더를 가진 컴퓨터가 권한을 정하므로 거부하고, 없는 드라이브도 거부합니다. 확인하는 상위 폴더 중 Windows가 재분석 지점(reparse point)으로 표시한 폴더(링크·정션, 볼륨을 연결한 폴더(마운트 지점), OneDrive 같은 클라우드 동기화 폴더 등)도 거부합니다. 폴더에 연결한 볼륨에는 드라이브 문자를 붙여 그 드라이브의 폴더를 지정하세요. 일부 RAM 디스크·가상 디스크처럼 Windows가 경로를 알려 주지 않는 볼륨도 이유를 알리고 거부합니다.

혼자 쓰는 Mac에서 그런 디스크를 꼭 써야 한다면 `GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION=1`로 이 두 확인(볼륨의 소유권, 상위 폴더를 바꿀 수 있는 사람)을 건너뛸 수 있습니다. 이 설정을 켜면 다른 로그인 사용자나 그 계정으로 실행되는 프로그램이 로그인한 Google 세션이 든 프로필을 읽거나 바꿔치기할 수 없다는 보장을 포기합니다. 다른 사람이 쓰는 계정이 있는 Mac에서는 켜지 마세요. 켜면 실행할 때마다 경고를 남기고, `1` 외의 값은 거부합니다. macOS가 아닌 시스템에서는 확인을 건너뛰지 않습니다.

게이트웨이는 요청 동안에만 전용 브라우저를 CDP(Chrome DevTools Protocol) 파이프로 조작합니다. 디버깅 TCP 포트는 열지 않고, 로그인 쿠키나 자격 증명 파일을 가져오지 않습니다. `/u/0/app`은 시작 주소일 뿐입니다. 계정 표시·대화·모드·작성 내용은 실제 전송 문서에서 확인하며, 응답 확인과 모드 복원은 아래 Aside 경로와 같은 페이지 프로그램이 담당합니다.

**헤드리스는 Google이 허용할 때만 동작합니다.** 창에서 로그인한 뒤 `bun run provider serve --headless`로 시도할 수 있습니다. `/sorry/`·CAPTCHA는 `429 google_sorry_cooldown`으로 중단합니다. 로그인·추가 인증 화면은 `403 browser_login_required`로 중단합니다. 재시도하지 말고, 쿨다운 중에는 기다린 뒤 전용 창에서 상태를 확인하세요. UA 위장, 보안 문자 풀이, 다른 계정 전환, 창 방식으로의 자동 재전송은 없습니다. 창에서 정상 동작해도 헤드리스 로그인이 보장되지는 않습니다.

**ego lite (macOS·Windows):** [공식 앱](https://github.com/citrolabs/ego-lite#quick-start)을 설치하고 다음 두 설정을 위 예제의 `provider login` **전에** 지정하세요. `GEMINATION_BROWSER=ego-lite`로 제품을 고르고, `GEMINATION_BROWSER_PROFILE_DIR`에는 Chrome용 폴더와 다른 새 절대 경로를 넣습니다. 처음 창이 열리면 **Chrome 데이터 가져오기를 건너뛴 뒤** 지정 계정 하나로 로그인하고 전용 앱을 종료하세요. 로그인과 `serve`에는 같은 설정을 씁니다.

기본 설치라면 실행 파일을 자동으로 찾습니다. 외장 디스크나 사용자 지정 경로에 설치했다면 `GEMINATION_CHROME_BIN`에 macOS 앱 본체 `ego lite.app/Contents/MacOS/ego lite` 또는 Windows의 `Citro Labs\ego lite\Application\ego.exe` 전체 경로를 넣으세요. `ego-browser`는 앱 본체가 아니라 별도 명령이므로 지정하지 마세요. Linux용 ego lite 앱은 없습니다. [릴리스 노트에서 실제 앱 검증 범위](docs/release-notes-chromium.md)를 확인할 수 있습니다.

**ABKit:** omp·Tern이 `~/.o2/lib/abkit`에 설치하는 WebKit 호스트 [ABKit](https://github.com/stencil-hq/abkit)(프로토콜 revision 2 이상, `curl -fsSL https://stencil.so/abkit.sh | sh`)를 `GEMINATION_BROWSER=abkit`으로 씁니다. `provider serve`·`provider login` 전용이며, Studio와 계정 창은 Chromium 계열만 엽니다. `--browser-bin`(`GEMINATION_ABKIT_BIN`)은 `ABHost` 경로, `--browser-profile-dir`(`GEMINATION_ABKIT_DATA_DIR`)은 데이터 폴더(기본: 설정 폴더의 `abkit-data`), `GEMINATION_ABKIT_PROFILE`은 그 안의 프로필 이름(기본 `gemination`)입니다. 데이터 폴더는 전용 프로필과 같은 권한 확인을 거칩니다. 프록시·헤드리스·Chromium 프로필 설정은 받지 않습니다. macOS에서 `provider login --browser abkit`은 ABKit의 ABView 창에 Google 로그인 화면을 이메일이 채워진 채로 띄웁니다. 패스키는 쓸 수 없으니 비밀번호나 휴대폰 확인으로 로그인하고 창을 닫으세요. 풀에서는 계정마다 같은 데이터 폴더 안의 다른 프로필을 씁니다([풀 가이드](docs/provider-pool.md)).

### Aside에서 로그인한 Gemini Web 계정 사용

Aside에서 Gemini Web에 로그인한 뒤 `aside host profiles --host local`에서 사용할 프로필 ID를 확인하세요. Go 1.23 이상이 필요합니다. Aside나 Go가 `PATH`에 없으면 `GEMINATION_ASIDE_BIN` 또는 `GEMINATION_GO_BINARY`에 실행 파일의 절대 경로를 지정하세요.

```sh
export GEMINATION_ASIDE_PROFILE='<your-aside-profile-id>'
export GEMINATION_GOOGLE_ACCOUNT='you@example.com'
export GEMINATION_PROVIDER_API_KEY="$(bun -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')"
bun run provider build-browser
bun run provider omp
bun run provider serve
```

계정 값은 본인의 것으로 바꾸고, API 키는 서버와 클라이언트 실행 환경에 같은 값을 설정하세요. PowerShell에서는 `$env:변수명 = '값'`으로 설정합니다. `--config-dir` 또는 Gemination의 `--profile`을 사용한다면 빌드와 실행에 같은 옵션을 주세요.

Gemination은 요청용 탭을 1280×900으로 열고 화면에 보이는 Google 계정 메뉴에서 이메일을 확인합니다. 상단 버튼이 숨겨져 있어도 왼쪽 아래 계정 링크를 인식합니다. 계정을 확인할 수 없거나 표시된 이메일이 서로 다르면 전송하지 않습니다. 보호 모드에서 새 대화를 시작할 때는 메시지가 전송될 위치를 확인할 수 있도록 대화 목록도 보여야 합니다.

서버가 뜨면 `omp models gemination`에서 모델을 확인하고 `omp --model gemination/gemini-web`으로 선택하세요. 별도 설정이 없으면 `gemini-web`은 Aside의 Gemini Web에서 선택한 모델을 사용합니다. 텍스트와 함수 호출을 지원하며, `stream: true`는 웹 응답이 완료된 뒤 SSE를 보냅니다. `browser_failed`가 반환되면 Aside에서 프로필과 로그인 계정을 확인하세요. Gemini 응답이 시간 안에 끝나지 않으면 504 `browser_timeout`을 반환합니다. 브라우저 세션이 실패한 응답(`browser_failed`, `browser_timeout`, `browser_canceled`, `invalid_browser_tool_reply`, 처리 중일 때의 429 `browser_busy`)에는 `X-Should-Retry: false`를 붙입니다. 프롬프트가 이미 전송됐을 수 있으므로 클라이언트가 자동으로 다시 보내지 않게 하려는 것입니다.

Gemini의 새 입력 폼에서도 전송 버튼을 확인한 뒤, 보낸 질문 바로 다음에 있는 완료된 답변의 본문만 읽습니다. 새 폼에 이전 초안이 남아 있으면 덮어쓰지 않고 `409 conversation_mismatch`로 멈춥니다. 먼저 Gemini에서 이전 질문이 전송됐는지 확인하세요.

여러 줄을 보낼 때는 줄바꿈을 보존합니다. 전송 직전에 입력 내용이 바뀌면 보내지 않습니다. 답변이 늦게 나타나도 같은 질문을 다시 보내지 않고 완료를 기다립니다.

`response_format`은 `text`, `json_object`, `json_schema`를 받으며 완료된 JSON 답과 함수 인자를 검증합니다. 잘못된 스키마와 지원하지 않는 키워드는 전송 전에 400으로 거절합니다. 기본 타입·범위·객체·배열 제약에 더해 `anyOf`, `oneOf`, `allOf`, `not`, 제한된 로컬 `$ref`, Go RE2 `pattern`, `uniqueItems`를 지원합니다. `format`, 외부/재귀 참조 등은 지원하지 않습니다. `strict: true`는 객체 루트와 모든 객체의 `additionalProperties: false`, 전체 속성을 포함하는 `required`를 요구합니다. 선택적인 값은 nullable로 표현하세요. 검증에 실패한 완료 출력은 502로 끝나며, strict 함수 묶음은 일부만 전달하지 않습니다. 세부 규칙과 마이그레이션은 [Provider 계약](docs/provider-contract.md)을 확인하세요.

**하네스 연결 계약:** 인증된 `GET /v1/capabilities`가 브라우저 백엔드의 실제 지원 범위를 반환합니다. 함수 호출 ID는 제공한 전체 이력에서 고유해야 합니다. assistant의 호출 묶음 다음에는 각 ID의 결과를 하나씩 빠짐없이 연속해서 보내세요. 결과 순서는 자유롭고 빈 문자열도 허용합니다. 불완전한 묶음과 중복 ID는 전송 전에 400으로 거절합니다.

`Idempotency-Key`를 보내면 완료 응답과 호출 ID를 암호화해 저장한 뒤 전달하고, 같은 키·같은 본문의 재시도는 24시간 동안 저장된 응답을 재생합니다. JSON 공백만 무시하므로 필드 순서와 값은 유지하세요. 최초 전송의 결과가 불명확하면 원래 오류와 `unknown` 헤더를 반환하고, 같은 키의 후속 재시도는 409로 중단합니다. keyed 요청에서는 브라우저의 새 채팅 재전송과 SSE keepalive가 꺼집니다. 계정·API 키별 상한은 256개 기록/128 MiB이며, 불명확한 기록은 자동 삭제하지 않습니다. 도구 자체의 중복 실행 방지는 하네스가 담당합니다.

최신 managed OMP 확장은 이 capability를 확인한 브라우저 서버에만 요청 키와 재시도 제어를 적용합니다. 재시도 금지·불명확·빈 응답은 원래 오류와 키를 보존한 어댑터 `aborted` 오류로 종료해 자동 재생성과 모델 fallback을 막습니다. 이는 사용자 취소나 성공이 아닙니다. 기존 `models.yml` 등록, 구버전 확장 및 별도 stock 게이트웨이는 자동 변경하지 않습니다. 적용·복구 절차는 [Provider 계약](docs/provider-contract.md)을 따르세요.

**키가 없는 요청의 스트리밍:** `stream: true`는 기본으로 웹 응답이 끝난 뒤 응답을 시작하므로, 이 문서의 상태 코드와 `Retry-After`, `X-Should-Retry` 헤더가 그대로 전달됩니다. `GEMINATION_STREAM_KEEPALIVE`(기본 꺼짐, `5ms`부터 `5m`까지의 Go 기간 또는 `off`)를 설정하면 답을 기다리는 동안 그 간격으로 SSE 주석(`: ping`)을 보냅니다. 첫 주석이 200 응답을 시작하므로, 그 뒤에 난 오류는 상태 코드와 이 헤더들 없이 스트림 안의 오류 이벤트(type `upstream_error`)로 전달됩니다. 이때 OMP 같은 클라이언트는 프롬프트가 이미 전송됐을 수 있는 요청을 한 번 다시 보낼 수 있습니다.

서비스에서 `gemini-web`의 기본 모드를 고정하려면 `GEMINATION_ASIDE_MODE_ID`에 로그인한 계정의 모드 메뉴 항목에 있는 `data-mode-id` 값(16자리 16진수)을 설정하세요. 명시적으로 고른 `gemini-web-<이름>`이 우선합니다. 게이트웨이는 요청 중에만 그 모드를 선택하고, 사용자 선택이 그대로이면 끝난 뒤 원래 모드로 복구합니다.

`gemini-web` 외의 모델은 Gemini Web 화면의 모델 선택 메뉴에 있는 항목입니다. 모델 목록을 모를 때 보내는 요청에서 드라이버가 같은 탭의 선택 메뉴를 열어 항목을 읽으므로(탭 이동 없음), 첫 요청이 끝난 뒤 `/v1/models`에 항목마다 `gemini-web-<이름>`이 나옵니다. `<이름>`은 화면의 항목 이름을 소문자로 바꾸고 영문자·숫자가 아닌 글자를 `-`로 이은 것입니다(예를 들어 `Quick`은 `gemini-web-quick`). 이름이 같아지는 항목이나 영문자·숫자가 없는 항목은 목록에 넣지 않습니다. 목록은 메모리에만 있어 게이트웨이를 다시 시작하면 다시 채워집니다. 목록에 없는 ID는 Gemini로 보내지 않고 404 `model_not_found`를 반환합니다. `gemini-web-<이름>`을 고르면 전송 직전에 같은 탭의 메뉴에서 모델 ID와 표시 이름, 지정한 생각 수준을 확인합니다. 선택이 바뀐 상태를 확인하면 요청당 최대 세 번 메뉴에서 다시 선택합니다. 이때 프롬프트 전송 횟수와 간격 제한은 그대로 적용됩니다. 마지막 확인과 전송 사이에도 다른 탭에서 수동으로 선택을 바꿀 수 있습니다. 선택을 확인하지 못하면 보내지 않고 422 `web_model_mismatch`(type `upstream_error`)와 `X-Should-Retry: false`를 반환하고, 다음 요청이 항목을 다시 읽을 때까지 목록을 비웁니다. 요청이 끝나면 원래 선택을 되돌립니다. 전송 버튼을 누르기 전에 끝난 요청은 메뉴를 바꾼 탭의 그 주소에서, 이어 쓰기는 저장된 채팅 주소에서 되돌립니다. 새 채팅에서 전송 버튼을 눌렀거나 눌렸는지 확인하지 못했으면 어느 채팅의 메뉴도 누르지 않고, 그 계정의 채팅 첫 화면을 새 탭으로 하나 더 열어 그 탭이 처음 연 문서에서만 되돌린 뒤 닫습니다. 그 문서가 채팅 첫 화면의 정확한 주소가 아니거나 다른 주소로 이동했거나 다시 로드됐거나 다른 계정을 보이면 되돌리지 않고, 되돌릴 시간 안에 새 탭이 열리지 않아도 되돌리지 않습니다. 클라이언트가 요청을 취소했거나 요청 중에 공유 쿨다운을 확인했으면 이 탭을 열지 않으므로, 요청이 고른 선택이 그대로 남습니다. Google이 요청을 거부하면 어느 탭에서도 되돌리지 않고, 되돌리는 중에 Google 확인 화면이 나타나면 그 화면 아래에서 선택을 바꾸지 않습니다. 그동안 계정이 바뀌었거나 다른 선택이 됐을 때도 되돌리지 않습니다. 되돌릴 시간을 남기기 위해 모델을 지정한 새 채팅은 답을 기다리는 시간이 11초 짧습니다. 응답의 `model`은 요청한 ID입니다.

게이트웨이는 메뉴에서 대응하는 생각 수준을 읽은 `gemini-web-<이름>` 모델에만 `reasoning: true`를 표시합니다. 요청의 `reasoning_effort`는 메뉴에 표시된 수준 중 `low`는 `Low` 또는 `낮음`, `medium`은 `Medium`, `중간` 또는 `Standard`, `high`는 `High` 또는 `높음`에 대응합니다. 값을 생략하거나 `none`을 보내면 현재 수준을 사용합니다. 전송 전에 지정한 수준을 선택하고 확인합니다. 요청이 끝나면 모드와 같은 곳에서, 계정과 선택이 그대로일 때 원래 수준을 복원합니다. `gemini-web` 또는 지원하는 수준이 없는 모델에 노력을 지정하면 400을 반환합니다. 그 외에 `minimal`, `xhigh` 등 선택할 수 없는 값에는 400과 지원 값 목록을 반환합니다. OMP는 이 목록에서 가까운 수준을 골라 재시도할 수 있습니다. [Gemini의 생각 수준 안내](https://support.google.com/gemini/answer/18648722)

Aside 게이트웨이는 모든 모델의 `max_model_len`과 `max_output_tokens`를 `/v1/models`에 담고 OMP 확장은 이 값을 컨텍스트와 출력 예산으로 사용합니다. 기본값은 각각 163,840(160 Ki)와 16,384(16 Ki) 토큰입니다. 프롬프트가 `GEMINATION_MAX_PROMPT_BYTES`(기본 UTF-8 512 KiB)를 넘기면 `GEMINATION_CONTEXT_COMPACTION`(기본 `auto`)이 시스템 지침·초기 목표·최근 도구/응답 턴을 유지하면서 중간 이력을 구조화된 메모리로 압축합니다(`off`로 비활성화 가능). Google이 공개한 Gemini Apps 컨텍스트 한도는 AI 요금제 미가입 32k, AI Plus 128k, AI Pro·Ultra 100만 토큰입니다. Gemini Web에서 반환할 출력 길이는 설정한 출력 예산과 다를 수 있습니다. [Gemini Apps 한도](https://support.google.com/gemini/answer/16275805)

`bun run provider serve` 실행 전에 `GEMINATION_CONTEXT_WINDOW`와 `GEMINATION_MAX_OUTPUT_TOKENS`로 두 예산을 조정할 수 있습니다. 비워 두면 기본값을 사용합니다. 설정값은 1부터 9,007,199,254,740,991까지의 정수이며, 출력 예산은 컨텍스트 예산을 넘으면 그 크기로 줄입니다. 잘못된 값이면 시작할 때 해당 변수 이름과 함께 오류를 표시합니다. HTTP 요청 본문 상한은 8 MiB이며, 브라우저로 보내는 프롬프트 상한은 형식과 도구 설명을 합쳐 `GEMINATION_MAX_PROMPT_BYTES`(기본 UTF-8 512 KiB)입니다. 이어쓰기 대화 수신증(continuation store)은 `$XDG_STATE_HOME/gemination/continuations`에 디스크 영속화되어 게이트웨이 재시작 뒤에도 델타 전송을 이어갑니다.

`GEMINATION_BROWSER_TIMEOUT_MS`로 요청별 브라우저 제한 시간을 설정합니다. 밀리초 단위 정수 30000~1800000을 받으며 기본값은 120000입니다. Chromium은 종료 시간 5초를 제외한 나머지를 사용하고 Aside는 최대 115초입니다. 업데이트 후 `bun run provider build-browser`로 다시 빌드하고 게이트웨이를 재시작하세요.

모델 선택 메뉴가 늦게 열리면 남은 요청 시간 안에서 최대 15초 동안 메뉴 열기를 시도합니다. 버튼 클릭이 시간 초과되거나 Gemini 주기율표가 나타나면 계정과 대화 주소를 다시 확인하고 메뉴 열기만 한 번 더 시도할 수 있습니다. 이 과정에서 프롬프트를 다시 보내지 않습니다. 일반 드라이버의 표준 오류에서 `PickerTimeout`으로 버튼 상태를 확인할 수 있습니다.

도구 호출을 포함한 요청은 자동 재전송하지 않습니다. 일반 요청도 제출한 질문, 생성 중인 답변이나 생각 텍스트, 응답 영역의 진행 표시가 보이면 첫 채팅에서 기다립니다. 서버가 수락하고도 화면에 아무 표시가 없을 때의 중복을 피하려면 `Idempotency-Key`를 지정하세요.

**키가 없는 요청의 재전송:** 새 대화는 그 계정의 채팅 첫 화면(`https://gemini.google.com/u/<번호>/app`)으로 새 탭 하나를 엽니다. Gemini가 프롬프트를 받고도 답을 시작하지 않는 일이 있어, 보낸 지 40초와 최소 전송 간격이 모두 지난 뒤 탭 주소에 채팅 ID가 없고 응답 요소도 없으며 마감까지 45초 이상 남으면 새 채팅으로 한 번 다시 보낼 수 있습니다. 새 탭을 열기 직전과 첫 탭을 닫기 직전에 첫 채팅을 다시 확인합니다. 채팅 ID나 응답 요소가 생겼으면 첫 채팅에서 답을 읽습니다. 공유 쿨다운이 시작된 경우 첫 채팅이 여전히 멈춰 있으면 그 채팅을 닫고 기존 기한으로 429를 반환합니다. 이미 보낸 뒤라 선택한 모드는 되돌리지 않습니다. 다시 보내기 직전에 30초 이상 남지 않았으면 504 `browser_timeout`으로 끝냅니다. 한 번의 드라이버 실행이 Gemini에 보내는 것은 최대 2번입니다. 계정 확인, 답 대기, 답 읽기는 연 탭의 주소와 DOM만 씁니다. 드라이버는 끝날 때 프롬프트를 보내기까지 연 탭 수를 stderr에 `navigations=<n>`으로 씁니다. 선택을 되돌리려고 여는 정리 탭은 이 수에 들어가지 않습니다. 정해진 실패 사유가 아닌 오류로 끝나 `browser_session_failed`를 쓸 때는 그 앞 줄에 `failure={"step":…,"name":…,"message":…}`를 씁니다. 멈춘 단계(예: `verify_account`, `wait_for_editor`, `fill_prompt`)와 원래 오류의 이름, 문구 앞 500자이고, 문구에는 페이지 내용이 들어갈 수 있습니다. `conversation_mismatch`로 끝날 때도 그 앞 줄에 `failure={"step":…,"name":"Error","message":"conversation_mismatch","check":…}`를 씁니다. `check`는 어긋난 비교의 이름(예: `turn_replaced`, `turn_text_differs`, `chat_moved_away`, `history_hash`)이고 페이지 내용은 담지 않습니다. 게이트웨이는 드라이버 stderr를 버리므로 드라이버를 직접 실행할 때 확인할 수 있습니다.

답은 전송이 올린 사용자 턴 바로 뒤의 응답에서만 읽습니다. 그 턴이 전송한 프롬프트를 그대로 보이고, 뒤에 다른 질문이 없어야 합니다. Gemini는 새 채팅에 ID를 배정할 때 대화를 다시 그립니다. 처음 턴이 문서에서 사라졌고, 전송 뒤 처음 이동한 같은 채팅 경로에 그 요청의 턴만 있으며, 다시 그려진 턴이 프롬프트를 그대로 보이고(도구 요청이면 요청별 식별값 포함), 뒤에 다른 질문이 없다면 일반 요청과 도구 요청 모두 다시 그려진 턴에서 답을 읽습니다. 다시 그리는 도중이라 턴이나 응답이 비어 있으면, 둘이 다시 나타나기를 답 마감 안에서 최대 3초 기다린 뒤 다시 읽습니다. 다시 보내지는 않습니다.

**Aside가 페이지 스크립트를 차단한 탭에서는 재전송하지 않습니다.** 도구가 있는 요청은 화면 스냅샷과 거기에 표시된 조작 대상(`ref`)을 사용합니다. 한 요청에서 전송 버튼을 최대 한 번 누릅니다. 새 채팅은 버튼을 누른 첫 화면에서 Gemini가 새로 선택한 ‘현재 대화’ 링크의 목적지를 기록합니다. 탭이 바로 그 주소에 도달해야 하며, 나중에 우연히 열린 채팅 주소를 대신 쓰지 않습니다. 저장된 채팅은 전송 전부터 주소를 알고 있습니다.

기록한 채팅에서 요청별 식별값(nonce)을 담은 질문이 하나뿐이고, 마지막 질문의 전문이 전송한 내용과 일치할 때만 바로 뒤의 답을 읽습니다. 주소가 확인 전에 바뀌거나, 접힌 질문의 전문이나 답의 코드 블록 구조를 확인할 수 없으면 502 `aside_scripts_blocked`와 `X-Should-Retry: false`로 끝냅니다. 오류가 나도 질문은 이미 전송됐을 수 있습니다. 도구 없는 요청에는 식별값을 추가하지 않습니다. 이어쓰기 전에는 직전 답에서 기록한 SHA-256과 현재 답 원문을 비교합니다. 답이 바뀌었으면 409 `conversation_mismatch`로 끝내고 도구 결과를 보내지 않습니다.

**조작 직전·직후 확인의 한계:** 로컬 시험에서 스냅샷 후 버튼이 첫 입력을 받기까지 308–350ms, 클릭이 끝나기까지 399–487ms였고, 편집기 입력은 10–25ms였습니다. 실제 페이지에서는 이 시간이 달라질 수 있습니다.

- **채팅 이동 또는 다시 그리기:** 이 사이에 같은 탭에서 다른 채팅으로 옮기면 그 채팅에 질문이 갈 수 있습니다. 직후 확인에서 주소가 다르면 실패로 끝낼 뿐, 이미 누른 버튼을 되돌리지는 못합니다. 편집기가 교체될 때도 새 편집기에 입력될 수 있습니다.
- **다른 요소가 버튼을 덮은 경우:** 시험에서 직전·직후 스냅샷은 모두 버튼을 표시했고, 덮인 버튼이 클릭을 받았습니다. 두 스냅샷만으로 덮개를 판별할 수 없습니다. 작업 중에는 해당 탭에서 채팅을 바꾸거나 대화상자를 열지 마세요.

OMP에서 파일을 읽고 쓰려면 작업 폴더에서 `omp --model gemination/gemini-web --tools read,write`로 실행하세요. `models.yml` 등에 프로바이더를 직접 등록한 경우에는 `--no-tools --tools read,write`로 두 내장 도구만 허용할 수 있습니다. 새로 설치한 OMP 확장으로 프로바이더를 불러오는 환경에서는 `--no-tools`를 생략해야 합니다.

도구 결과가 돌아오면 게이트웨이는 직전 호출과 요청 기록을 대조합니다. 저장된 대화의 계정, 답변 수, 마지막 답변 본문까지 일치해야 그 대화에 새 결과를 보냅니다. 대화가 달라졌으면 전송 전에 중단합니다. 첫 요청에서 모드 메뉴를 확인할 수 없거나 호출 기록이 만료된 경우에는 다음 요청의 전체 기록으로 새 대화를 시작합니다.

**키가 없는 요청과 기존 OMP 어댑터의 오류 재시도:** Gemini Web이 답 대신 자체 오류 문장(`I encountered an error doing what you asked. Could you try again?`, `Sorry, something went wrong. Please try your request again.`, `I seem to be encountering an error. Can I try something else for you?`, `I'm having a hard time fulfilling your request. Can I help you with something else instead?` 중 하나)만 보이고 함수 호출이 없으면 502 `gemini_error_reply`(type `upstream_error`)를 반환합니다. 도구는 실행되지 않았으므로 클라이언트가 같은 요청을 다시 보내면 됩니다. 게이트웨이는 스스로 다시 보내지 않습니다. 문장이 더 긴 답의 일부이거나 함수 호출과 함께 오면 평소처럼 처리합니다. 연속된 오류 문장 턴 수는 게이트웨이가 셉니다. 정상 답이 오면 0으로 돌아갑니다. 첫 오류 문장 뒤 다음 전송은 그 턴이 끝난 뒤 `GEMINATION_ERROR_REPLY_RETRY_DELAY`(기본 `15s`, 0 이상)가 지날 때까지 기다리고, 새 채팅으로 다시 보내지 않습니다. 연속 `GEMINATION_ERROR_REPLY_LIMIT`(기본 `2`, 1 이상)번째 오류 문장과, 드라이버가 이미 새 채팅으로 다시 보낸 턴의 오류 문장에는 `X-Should-Retry: false`를 붙입니다. `I'm having a hard time…` 문장은 Gemini가 요청을 거절할 때도 쓰므로 첫 턴부터 `X-Should-Retry: false`를 붙입니다. 한도에 닿으면 그때부터 `GEMINATION_ERROR_REPLY_COOLDOWN`(기본 `15m`, 0보다 큼) 동안 모든 요청에 Gemini로 보내지 않고 바로 429 `gemini_error_cooldown`(type `rate_limit_error`)과 `Retry-After`(남은 초), `X-Should-Retry: false`를 돌려줍니다. 기존 OMP의 기본 HTTP 전송 시도 예산은 6회지만 상위 복구 계층이 새 시도 묶음을 시작할 수 있습니다. managed 확장은 keyed 요청의 자동 재생성을 별도로 차단합니다. 기간은 Go 형식(`15s`, `15m`)으로 쓰고, 값이 잘못되면 게이트웨이가 시작하지 않습니다. 이 상태는 메모리에만 있어 게이트웨이를 다시 시작하면 지워집니다.

Google이 이 네트워크의 트래픽을 비정상으로 보고 Gemini 대신 `/sorry/` 페이지(보안 문자 확인)를 띄우거나 Gemini 화면에 보안 문자 확인을 표시하면, 드라이버는 프롬프트를 보내기 전에 멈추고 보안 문자에는 손대지 않습니다. 이 페이지는 보통 계정이 아니라 네트워크(공인 IP) 단위로 걸리므로, 게이트웨이는 계정·슬롯을 가리지 않는 네트워크 쿨다운 하나를 `GEMINATION_GOOGLE_SORRY_COOLDOWN`(기본 `60m`, 0보다 큼) 동안 기록하고 429 `google_sorry_cooldown`(type `rate_limit_error`)과 `Retry-After`, `X-Should-Retry: false`를 돌려줍니다. 쿨다운 동안에는 같은 상태 디렉터리를 쓰는 이 컴퓨터의 모든 게이트웨이가 어떤 계정으로도 Gemini를 열지 않고 같은 429로 답합니다. 다른 슬롯으로 바꿔 보내도 마찬가지입니다. 기록은 디스크(`$XDG_STATE_HOME/gemination/google-cooldown/network`, 없으면 `~/.local/state/gemination/google-cooldown/network`)에 남으므로 게이트웨이를 다시 시작해도 유지되고, 계정 주소나 프로필은 담지 않습니다. 기록을 읽을 수 없으면 쿨다운이 걸린 것으로 보고, 기록을 쓰지 못해도 그 게이트웨이는 메모리에서 쿨다운을 지킵니다. 게이트웨이는 보안 문자를 풀거나 우회하지 않고, IP 변경·프록시·계정 바꾸기도 하지 않습니다. 쿨다운이 끝나기 전에 다시 시도하지 마세요.

다른 기기의 게이트웨이와는 쿨다운을 나누지 않습니다. 같은 네트워크에서는 한 기기의 게이트웨이 하나만 Gemini Web을 쓰세요. 한 기기에서 `/sorry/`가 보이면 같은 네트워크의 다른 기기도 쿨다운이 끝날 때까지 쉬게 하세요.

**같은 계정으로 병렬 요청 보내기**

브라우저에서 `bun run provider serve`를 실행하면 같은 계정으로 기본 2개 요청을 처리합니다. `GEMINATION_MAX_CONCURRENT_PER_ACCOUNT`를 시작 전에 `1`(기존 단일 처리), `2`, `3` 중 하나로 지정할 수 있습니다. 업데이트 후 `bun run provider build-browser`로 다시 빌드하고 게이트웨이를 재시작하세요. `GET /v1/capabilities`의 `max_concurrent_per_account`에서 적용값을 확인할 수 있습니다. 풀에서는 `maxConcurrentPerEgress`도 적용되며 기본값은 `1`입니다.

서로 다른 대화는 별도 탭에서 답변을 동시에 생성할 수 있습니다. 모델 선택과 전송, 설정 복원은 순서대로 처리합니다. 첫 요청의 전송 확인과 복원이 끝나면 `GEMINATION_MIN_SEND_INTERVAL`(기본 `20s`)을 지켜 다음 요청을 보냅니다. 짧은 응답은 생성 시간이 겹치지 않을 수 있습니다. 병렬 모드에서는 브라우저가 자동 재전송하지 않습니다. 한도 초과, 같은 대화 이어 쓰기 충돌, 같은 계정을 다른 게이트웨이에서 사용 중인 경우 `429 browser_busy`를 반환합니다. 네트워크 쿨다운은 그대로 유지됩니다.

Gemini Web은 코드 블록의 언어 표시를 지우므로 게이트웨이는 요청마다 새 nonce를 만들어 프롬프트에 넣습니다. 함수 호출로 인정하는 것은 줄 맨 앞에서 열고 닫는 최상위 코드 블록 하나가 `{"nonce": "<이번 요청의 nonce>", "name": "<도구 이름>", "arguments": {...}}` 객체 하나만 담은 경우뿐입니다. 이름이 요청에 선언된 도구여야 하고 인자가 그 도구의 스키마([지원 범위](docs/provider-contract.md#schema-enforcement))에 맞아야 합니다. nonce가 없거나 이전 요청의 nonce인 블록, `arguments`가 없거나 객체가 아닌 블록(객체를 JSON 문자열로 감싼 경우 포함), 인용(`>`)·목록 안의 블록, 더 긴 코드 블록(줄 앞을 공백 3칸까지 들여 쓴 블록 포함) 안에 든 예시, 코드 블록 밖의 JSON은 실행하지 않고 텍스트로 남깁니다. Aside 드라이버는 화면에 코드 블록으로 렌더된 내용만 펜스 줄로 옮깁니다. 문단에 글자로 쓴 백틱(```` ``` ````)이나 물결표(`~~~`) 펜스 줄은 앞에 `\`를 붙여 넘기므로 호출이 되지 않습니다. 한계: Gemini Web 화면에서 4칸 들여쓰기로 쓴 코드 블록이 펜스 코드 블록과 구별되는지는 확인되지 않았습니다. 그래서 모델이 들여쓴 코드 블록에 이번 요청의 nonce가 든 호출을 쓰면 최상위 코드 블록으로 읽혀 실행될 수 있습니다. nonce는 요청마다 새로 만들어 프롬프트에만 넣으므로 이런 블록은 모델이 직접 써야만 생기며, 이 호출도 도구 이름·스키마 검사를 똑같이 거칩니다. nonstrict `auto`에서 이름이나 인자가 맞지 않는 호출은 실행하지 않고 이유를 `[Gemination did not run tool call ...]`로 적습니다. strict 묶음은 하나라도 잘못되면 전체를 거절합니다. 지원하지 않는 assertion은 전송 전에 400으로 거절합니다. 큰 정수 인자는 반올림 없이 그대로 전달하고, `enum`·`const`·범위와 정수 검사는 숫자를 정확한 값으로 비교합니다.

### 기본 Gemini 게이트웨이 사용

브라우저 바인딩(`GEMINATION_BROWSER`, `GEMINATION_ASIDE_PROFILE`, `GEMINATION_GOOGLE_ACCOUNT`) 없이 `bun run provider serve`를 실행하면 기본 `gemini-web2api-go` v4.33.0 게이트웨이를 시작합니다. 첫 실행에 OS와 CPU에 맞는 바이너리를 받고 실행 전마다 SHA-256을 검증합니다. 계정과 데이터베이스는 Gemination 설정 폴더의 `provider/`에 보관합니다. 계정 등록 화면 `http://127.0.0.1:8083/admin`을 쓰려면 실행 전에 `GEMINATION_PROVIDER_ADMIN_TOKEN`에 API 키와 다른 값을 설정하세요. 생략하면 실행마다 임의의 관리 토큰을 생성합니다. 등록을 마치면 모델 목록에 나온 ID를 선택하세요. [Upstream 릴리스](https://github.com/zexadev/gemini-web2api-go/releases/tag/v4.33.0) · [MIT 고지](providers/gemini-web2api-go/LICENSE)

### 클라이언트 연결 (3중 프로토콜 + 원커맨드 `connect` / `launch` / `relay`)

브라우저 게이트웨이(`gemination provider build-browser && gemination provider serve`)는 단일 엔드포인트에서 **OpenAI(`/v1/chat/completions`, `/v1/responses`), Anthropic(`/v1/messages`, `/v1/messages/count_tokens`), Gemini/Vertex(`/v1beta/models/*`, `/v1beta1/projects/.../models/*`)** 를 동시에 제공합니다(OS 키체인·개인 브라우저 쿠키 복호화 미사용, Gemini `?key=` 쿼리 인증 차단, 설정 파일에 평문 API 키 미기록).

```sh
# 1. 상태/설정 스니펫 확인 또는 관리 블록 기록 (평문 키 미기록)
bun run provider connect                          # 연결 안내 및 모델 목록 확인
bun run provider connect codex --write            # ~/.codex/config.toml 관리 블록 등록 (env_key 참조)
bun run provider connect opencode --write         # ~/.config/opencode/opencode.json 등록 ({env:GEMINATION_PROVIDER_API_KEY})

# 2. 기존 로그인 설정을 오염시키지 않는 격리 실행 (launch)
GEMINATION_PROVIDER_API_KEY=... bun run provider launch claude --model gemini-web
GEMINATION_PROVIDER_API_KEY=... bun run provider launch codex
GEMINATION_PROVIDER_API_KEY=... bun run provider launch opencode
GEMINATION_PROVIDER_API_KEY=... bun run provider launch agy

# 3. Antigravity / Claude Code 쿼터 절약 비동기 Gemini Web 릴레이 플러그인 설치
bun run provider relay install --target all       # Antigravity gemination-relay + Claude haiku 릴레이 설치
```

```sh
curl --fail --silent --show-error \
  -H "Authorization: Bearer $GEMINATION_PROVIDER_API_KEY" \
  http://127.0.0.1:8083/v1/models
```

`bun run provider omp`는 활성 OMP 에이전트 폴더에 `extensions/gemination-provider.js`를 설치합니다. OMP는 평소 시작할 때 이 확장을 불러오고, OMP 실행 환경에 `GEMINATION_PROVIDER_API_KEY`가 있으면 게이트웨이의 모델을 찾아 등록합니다. 호환되는 `providers.gemination` 항목이 OMP 모델 파일에 이미 있으면 그대로 사용하고 파일을 고치지 않습니다. OMP는 `models.json`을 `models.yml`로 옮길 수 있으니 둘 중 실제로 있는 파일을 확인하세요. 다른 로컬 포트를 사용하면 `provider serve`와 `provider omp`에 같은 `--port`를 지정하세요. 확장으로 등록한 주소를 바꾸려면 관리되는 확장 파일을 `extensions` 폴더 밖으로 옮긴 뒤 등록을 다시 실행하세요. 모델 파일로 등록한 경우에는 그 파일의 `providers.gemination.baseUrl`을 고치세요. 기존 HTTPS 게이트웨이는 `bun run provider omp https://gateway.example/v1`로 등록할 수 있습니다. MCP 도구는 아래의 `bun run connect omp`로 연결합니다.

---

## Gemini Agent 트랙

기존 Gemini Web 브라우저 게이트웨이와 `/v1/agents`·`/v1/interactions` 관리형 에이전트 API를 유지하면서, Google 관리형 Gemini Agent를 OpenAI 호환 트랙으로도 실행할 수 있습니다.

```sh
export GEMINI_API_KEY=...
export GEMINATION_AGENTS_ALLOW_PAID=1
export GEMINATION_AGENTS_API_KEY="$(openssl rand -hex 24)"
export GEMINATION_AGENT_ID=antigravity-preview-09-2026
bun run src/cli.ts agents serve --port 8084 --local-mcp
```

- `POST /v1/chat/completions` — `model: gemini-agents` 또는 `gemini-agents:<agent-id>` (이전 `gemini-agent`는 별칭으로 허용), `Idempotency-Key` 재생·중복 방지, `: waiting` keepalive SSE 스트림
- `POST /v1/responses` · `GET /v1/responses/<id>` · `POST /v1/responses/<id>/cancel` — OpenAI Responses API 텍스트 입력(`input`), `instructions`, `: waiting` keepalive + SSE 이벤트(`response.output_text.delta` 등), `Idempotency-Key` 재생, 응답 조회·취소. 이전 응답 이어쓰기는 전체 대화를 `input`에 담는 방식만 지원
- `GET /v1/capabilities`·`/v1/models` — Bot Hub 계약 검증과 모델 목록
- `GEMINATION_AGENT_TOOLS_FILE` — `google_search`, `url_context`, `code_execution`, `mcp_server` 도구 설정
- `GEMINATION_AGENTS_LOCAL_MCP=1` 또는 `--local-mcp` — 현재 Gemination의 로컬 MCP 도구 20종(파일·검색·Git·셸·프로세스·실행 취소·라이프사이클 등)을 `gemination_local` `mcp_server`로 에이전트에 제공. `gemination serve`로 공개 터널(`tailscale`·`quick`는 `gemination.lock` 자동 감지, `custom`은 `publicUrl` 사용)이 열려 있어야 하며, 1시간 수명의 `gma_` OAuth 토큰을 재사용하고 상태 파일에는 해시만 저장합니다(`revoke` 시 즉시 무효화·재발급). 기존 workspace jail·Secret Shield·프롬프트 인젝션 경계(신뢰 불가 도구 출력 래핑 + 시스템 가드레일)·감사 로그·`revoke`가 그대로 적용됩니다. `GEMINATION_AGENTS_LOCAL_MCP=0`으로 끌 수 있고 `GEMINATION_AGENTS_LOCAL_MCP_URL`로 URL을 덮어쓸 수 있습니다. `agents run`·`agents mcp-stdio`도 같은 설정과 `--local-mcp`를 지원하며, `agents serve`는 `--key-file`·`--config-dir`·`--profile` 및 `<configDir>/agents.key`를 지원합니다.
- `GEMINATION_BOTHUB_MCP_URL` + `GEMINATION_BOTHUB_PEER_KEY_FILE` — Bot Hub 원격 MCP 도구로 봇간 스레드·위임 양방향 통신
- **Gemini Agent 2CLI**: `gemi status --agent`, `gemi ask --agent`, `gemi repl --agent`, `gemi ask -m gemini-agents:<id>` (기본 포트 8084, `GEMINATION_AGENTS_API_KEY` 또는 `agents.key`). OMP 웹 게이트웨이와 CLI의 기본 모델 이름은 Gemini Web `gemini-web`, Gemini Agent `gemini-agents`입니다.

자세한 설정과 Bot Hub 연결은 [Gemini Agent 트랙](docs/agent-track.md)을 참고하세요.

---

## Oh My Pi (omp) 서브에이전트 연동

`bun run connect omp` 한 번으로 세 가지가 함께 등록됩니다 (전부 `managed-by: gemination connect omp` 마커가 붙어 있어 `bun run connect remove omp`가 자기 파일만 지웁니다):

| 대상 | 경로 | 역할 |
| --- | --- | --- |
| MCP 서버 | `~/.omp/agent/mcp.json` (`mcpServers.gemination`, `type: "stdio"`) | `mcp__gemination__*` 도구 15종 + 로테이션 3종 |
| 서브에이전트 | `~/.omp/agent/agents/gemination.md` | `agent: "gemination"`으로 호스트 작업 위임 (읽기 도구 + MCP만, 자체 spawn 없음) |
| 지침 카테고리 | `~/.agents/skills/gemination/SKILL.md` | `skill://gemination` / `/skill:gemination` — 도구 계약, 위임 형식, omp-superkit 조합, 모델 프롬프트 register |

동작 확인:

```sh
bun run connect omp        # 등록 (기존 mcp.json은 .gemination.bak로 백업)
bun run connect status     # omp: 등록됨 (최신) 확인
# omp 세션에서 /mcp reload → mcp__gemination__* 노출, task 도구에 agent: "gemination"
```

- omp 설정 위치는 `PI_CODING_AGENT_DIR` → `PI_CONFIG_DIR`/`OMP_PROFILE` 순서로 따릅니다. 스킬은 항상 `~/.agents/skills/`(omp `agents` provider가 스캔하는 루트)에 설치됩니다.
- superkit과의 조합: 계획·워크플로(`/super`, `/super-plan`, `/super-run`, `/super-loop`, `/super-graph`, `/super-research`, `/superstack`)는 superkit이, 호스트 실행은 gemination이 맡습니다. 계획은 메인 스레드에 두고 호스트 슬라이스만 `gemination` 서브에이전트로 보냅니다.
- 등록되는 bun 경로는 PATH의 `bun`(예: `/opt/homebrew/bin/bun`)이라 brew 업그레이드 후에도 유지됩니다.

---

## Google Antigravity (agy) 연동

`bun run connect agy` (또는 `connect antigravity`) 한 번으로 stdio MCP가 등록됩니다.

| 항목 | 값 |
| --- | --- |
| 설정 파일 | `~/.gemini/config/mcp_config.json` (`mcpServers.gemination`) |
| 읽는 시점 | **앱 시작 시** — 등록 후 Antigravity를 완전히 종료했다가 다시 실행해야 도구가 나타납니다 |
| 확인 | 채팅에서 gemination 도구 15종(`local_info`, `read_file`, `undo_file`, `trash_file`, `move_file`, `run_command`, `git_inspect` 등) + 로테이션 3종 노출 |

주의할 점:

- Antigravity 2.36.0의 언어 서버가 실제로 읽는 파일은 위 경로 하나입니다. `~/.gemini/antigravity/mcp_config.json`은 이 버전에서 열리지 않으므로 그쪽에 쓰면 등록해도 도구가 뜨지 않습니다.
- 이 파일은 다른 MCP 서버(예: `rea`)와 공유됩니다. 등록은 `gemination` 키만 추가·교체하고 나머지 서버와 최상위 키는 그대로 둡니다. 기존 파일은 `mcp_config.json.gemination.bak`로 백업됩니다.
- 해제: `bun run connect remove agy` — `gemination` 키만 지우고 다른 서버는 유지합니다.
- Gemini CLI(`connect gemini-cli`)는 개인 Google 계정 경로가 폐지되어 "migrate to Antigravity" 안내만 나오는 경우가 있습니다. 그때는 `agy`를 쓰세요.

---

## 프로젝트 이름과 관련 저장소

**제미네이션**은 Gemination의 한국어 이름입니다. **젬웹쫀쿠**, **쥅쫀쿠**, **쥅동화**도 같은 프로젝트를 가리킵니다. 설치·명령·설정에서 사용하는 이름은 `gemination`입니다.

- [Duetomation · Duet2api(듓동화)](https://github.com/remorser58/Duetomation): Claude Duet 연결 프로젝트입니다.
- [Musemation · Muse2api(뮺동화)](https://github.com/remorser58/Musemation): Meta Muse 연결 프로젝트입니다.
- [Dotomation(닷동화)](https://github.com/remorser58/dotomation): Dots 에이전트의 작업 배정·진행 기록·작업 루프를 관리합니다.

## 라이선스

[MIT License](LICENSE)

---

README 다른 언어: [한국어](README.md) · [English](README.en.md) · [繁體中文](README.zh-TW.md) · [简体中文](README.zh-CN.md)
