# Gemini Agent track

Gemination keeps its existing Gemini Web browser gateway and the managed-agent
operations on `/v1/agents` and `/v1/interactions`. The agents server also exposes
a separate OpenAI-compatible track for Google managed agents. OMP and the 2CLI
read `/v1/models` and use `gemini-agents` by default for this track, while the
Gemini Web gateway keeps `gemini-web`.

## Run

```sh
export GEMINI_API_KEY=...
export GEMINATION_AGENTS_ALLOW_PAID=1
export GEMINATION_AGENTS_API_KEY="$(openssl rand -hex 24)"
export GEMINATION_AGENT_ID=antigravity-preview-09-2026
bun run src/cli.ts agents serve --port 8084
```

`GEMINATION_AGENT_ID` defaults to `antigravity-preview-09-2026`. The default
model ID is `gemini-agents`; a request can override the agent with
`gemini-agents:<agent-id>`. The former `gemini-agent` model ID remains accepted
as an alias. Existing saved agents can be listed with `gemination agents list`
and created with `gemination agents create`.

The track endpoints require the separate local `GEMINATION_AGENTS_API_KEY` as
`Authorization: Bearer`. The listener accepts only direct loopback requests.

| Endpoint | Purpose |
| --- | --- |
| `GET /v1/capabilities` | `gemination.capabilities` with `backend: "agent"` and idempotency metadata |
| `GET /v1/models` | Lists `gemini-agents` |
| `POST /v1/chat/completions` | Waits for a background interaction, returns Chat Completions JSON or buffered SSE |
| `POST /v1/responses` | OpenAI Responses API: text `input`/`instructions`, returns a completed response or buffered Responses SSE events |

```sh
curl http://127.0.0.1:8084/v1/chat/completions \
  -H "Authorization: Bearer $GEMINATION_AGENTS_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: agent-chat-001" \
  -d '{"model":"gemini-agents","messages":[{"role":"user","content":"오늘 작업을 정리해 줘"}]}'
```

Runs are dispatched once. Reusing an `Idempotency-Key` with the same body
replays the completed response or resumes polling the same interaction. A
different body returns `409 idempotency_key_conflict`; an unconfirmed initial
dispatch never resends and returns `409 idempotency_outcome_unknown` on retry.
The state journal stores only request fingerprints, interaction IDs and completed
responses under `GEMINATION_AGENTS_STATE_DIR` or `${XDG_STATE_HOME:-~/.local/state}/gemination/agents`.
`POST /v1/responses` accepts text `input` (a string or message array with
`input_text`/`output_text` parts) and optional `instructions`/`stream`; it
maps to the same interaction and journal. `previous_response_id` and
`conversation` are rejected with `responses_history_unsupported`; send the
full transcript in `input`.

## Tools and Bot Hub

`GEMINATION_AGENT_TOOLS_FILE` points to a JSON array (or `{ "tools": [...] }`)
of tools accepted by the Interactions API: `google_search`, `url_context`,
`code_execution`, and `mcp_server`.

For Bot Hub peer communication, set:

```sh
export GEMINATION_BOTHUB_MCP_URL=https://<public-bot-hub-host>/mcp
export GEMINATION_BOTHUB_PEER_KEY_FILE=~/.bothub/gemini-agent.key
```

Gemination adds a remote MCP server named `bothub` with an `Authorization:
Bearer` header read from the key file. The agent can then call Bot Hub peer tools
(`hub_thread_post`, `hub_thread_read`, `hub_delegate`, `hub_result`, and related
tools) while it runs. The key is sent only to Google as tool configuration and is
not included in responses or error diagnostics.

Use `bothub.py peers connect ... gemini-agent` and `bothub.py peers link` in both
directions for shared rooms and delegations. The Bot Hub provider route
`gemini-agent` (default port `8084`) calls the same track using its local key.

## Local MCP tools for the remote agent

The managed agent runs on Google's side, so it needs a reachable HTTPS MCP
endpoint to manipulate this computer. Reuse the existing Gemination MCP server
and its tunnel (`gemination serve`, or `up`):

```sh
export GEMINATION_AGENTS_LOCAL_MCP=1
# optional override; defaults to <config publicUrl>/mcp
export GEMINATION_AGENTS_LOCAL_MCP_URL=https://your-public-host/mcp
bun run src/cli.ts agents serve --port 8084 --local-mcp
# or: GEMINATION_AGENTS_LOCAL_MCP=1 bun run src/cli.ts agents mcp-stdio
# or: GEMINATION_AGENTS_LOCAL_MCP=1 bun run src/cli.ts agents run <agent-id> "read README.md"
```

Gemination adds an `mcp_server` tool named `gemination_local` to every run.
For each run it issues a short-lived OAuth access token (`gma_…`) with the
resource set to the configured `/mcp` URL and puts it in the tool's
`Authorization: Bearer` header; only the token hash is stored in
`state.json`. The existing local MCP server then enforces the configured
workspace roots, read-only/write/shell flags, Secret Shield, path jail, audit
log, and the normal `gemination revoke` path. The token expires after one hour
and Studio can also revoke it with all OAuth tokens.

`GEMINATION_AGENTS_LOCAL_MCP=0` disables the local tool even when
`GEMINATION_AGENTS_LOCAL_MCP_URL` is set. If the flag is enabled without a
public URL or an initialized `state.json`, the request fails with
`503 invalid_agent_configuration`. The local tool is configured on the
server side; the OpenAI track still rejects per-request `tools` (use
`GEMINATION_AGENT_TOOLS_FILE` or Bot Hub settings for other remote tools).
`--local-mcp` is accepted by `agents serve`, `agents run`, and
`agents mcp-stdio`.

## 2CLI

The `gemi` frontend reaches the Agent API over loopback (default
`http://127.0.0.1:8084/v1`). Use `--agent` or a `gemini-agents*` model (the
former `gemini-agent*` alias also works):

```sh
export GEMINATION_AGENTS_API_KEY="same-key-as-agents-serve"
gemi status --agent --json
gemi ask --agent --json "Summarize this workspace"
gemi ask -m gemini-agents:my-agent --json "Continue"
gemi repl --agent
```

Agent mode reads `GEMINATION_AGENTS_API_KEY` (or `--api-key`, `--key-file`,
or `<configDir>/agents.key`) and `GEMINATION_AGENTS_BASE_URL`; it uses
`POST /v1/chat/completions` and omits the provider-only `/v1/pool` query and
account/session headers. `--track web|agent` selects the track explicitly.
`gemi` is installed by `gemination install-cli` and shares the `gemination` CLI entry point.
