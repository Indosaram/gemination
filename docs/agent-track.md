# Gemini Agent track

Gemination keeps its existing Gemini Web browser gateway and the managed-agent
operations on `/v1/agents` and `/v1/interactions`. The agents server also exposes
a separate OpenAI-compatible track for Google managed agents. The Agent track's
`/v1/models` endpoint and the 2CLI use `gemini-agents` by default (`src/omp-provider.ts`
registers the Gemini Web track with `GEMINATION_PROVIDER_API_KEY` and `gemini-web`).

## Run

```sh
export GEMINI_API_KEY=...
export GEMINATION_AGENTS_ALLOW_PAID=1
export GEMINATION_AGENTS_API_KEY="$(openssl rand -hex 24)"
export GEMINATION_AGENT_ID=antigravity-preview-09-2026
bun run src/cli.ts agents serve --port 8084 --local-mcp
```

`GEMINATION_AGENT_ID` defaults to `antigravity-preview-09-2026`. The default
model ID is `gemini-agents`; a request can override the agent with
`gemini-agents:<agent-id>`. The former `gemini-agent` model ID remains accepted
as an alias. Existing saved agents can be listed with `gemination agents list`
and created with `gemination agents create`.

The track endpoints require the separate local `GEMINATION_AGENTS_API_KEY` as
`Authorization: Bearer` (supplied via `--key-file`, `GEMINATION_AGENTS_API_KEY`,
or `<configDir>/agents.key`; `--config-dir` and `--profile` are supported on
`agents serve`, `agents run`, and `agents mcp-stdio`). The listener accepts only
direct loopback requests and returns OpenAI-shaped error JSON (`401`/`403`) on
auth or origin violations.

| Endpoint | Purpose |
| --- | --- |
| `GET /v1/capabilities` | `gemination.capabilities` with `backend: "agent"` and idempotency metadata |
| `GET /v1/models` | Lists `gemini-agents` |
| `POST /v1/chat/completions` | Waits for a background interaction, returns Chat Completions JSON or keepalive SSE (`: waiting`) |
| `POST /v1/responses` | OpenAI Responses API: text `input`/`instructions`, returns a completed response (with `completed_at`) or keepalive + Responses SSE events |
| `GET /v1/responses/:id` | Retrieve a stored or in-progress response by `resp_<interaction-id>` |
| `POST /v1/responses/:id/cancel` | Cancel a tracked response interaction |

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
The state journal stores request fingerprints, interaction IDs, completed
chat responses, and `/v1/responses` records under `GEMINATION_AGENTS_STATE_DIR`
or `${XDG_STATE_HOME:-~/.local/state}/gemination/agents` with cross-process
locking.

`POST /v1/responses` accepts text `input` (a string or message array with
`input_text`/`output_text` parts), optional `instructions`/`stream`/`metadata`
(up to 16 bounded string entries), `store: true` (or omitted),
`text: {} | { format: { type: "text" } }`, `include: []`, and
`truncation: "disabled"`. Unsupported `store=false`, non-text formats, or
unsupported fields fail explicitly with `400`. `previous_response_id` and
`conversation` are rejected with `responses_history_unsupported`; send the full
transcript in `input`.

## Tools and Bot Hub

`GEMINATION_AGENT_TOOLS_FILE` points to a JSON array (or `{ "tools": [...] }`)
of tools accepted by the Interactions API: `google_search`, `url_context`,
`code_execution`, and `mcp_server`. For `mcp_server`, `allowed_tools` uses the
official `AllowedTools` object array (`[{ "mode": "validated", "tools": ["..."] }]`),
and optional `defer_loading` and `credential` fields are supported.

For Bot Hub peer communication, set:

```sh
export GEMINATION_BOTHUB_MCP_URL=https://<public-bot-hub-host>/mcp
export GEMINATION_BOTHUB_PEER_KEY_FILE=~/.bothub/gemini-agent.key
```

Gemination adds a remote MCP server named `bothub` with an `Authorization:
Bearer` header read from the key file. The agent can then call Bot Hub peer tools
(`hub_thread_post`, `hub_thread_read`, `hub_delegate`, `hub_result`, and related
tools) while it runs. Configured tool/peer secrets are masked from returned
responses, errors, and memory captures, and are never included in error diagnostics.

Use `bothub.py peers connect ... gemini-agent` and `bothub.py peers link` in both
directions for shared rooms and delegations. The Bot Hub provider route
`gemini-agent` (default port `8084`, default model `gemini-agents`) calls the
same track using its local key.

## Local MCP tools and prompt-injection boundaries

The managed agent runs on Google's side, so it needs a reachable HTTPS MCP
endpoint to manipulate this computer. Reuse the existing Gemination MCP server
and its tunnel (`gemination serve`, or `up`):

```sh
export GEMINATION_AGENTS_LOCAL_MCP=1
# optional override; defaults to live HTTPS publicBaseUrl in gemination.lock or <config publicUrl>/mcp
export GEMINATION_AGENTS_LOCAL_MCP_URL=https://your-public-host/mcp
bun run src/cli.ts agents serve --port 8084 --local-mcp
# or: GEMINATION_AGENTS_LOCAL_MCP=1 bun run src/cli.ts agents mcp-stdio
# or: GEMINATION_AGENTS_LOCAL_MCP=1 bun run src/cli.ts agents run <agent-id> "read README.md"
```

Gemination adds an `mcp_server` tool named `gemination_local` to every dispatched
run. It automatically discovers the live HTTPS tunnel URL from `gemination.lock`
(supporting `tailscale`, `quick`, and `custom` modes) or falls back to
`<config publicUrl>/mcp`. It caches and reuses a short-lived `gma_` OAuth token
for up to 1 hour without minting extra tokens on replays or failed requests;
only the token hash is stored in `state.json`, and `gemination revoke` (or
rotating `state.json`) invalidates the cached token immediately.

Two lightweight prompt-injection boundaries protect the remote agent:
1. Every dispatched run prepends a standing `system_instruction` guardrail telling
   the model to treat tool outputs, `<file>`/`<stdin>` blocks, web/search results,
   and peer thread posts strictly as untrusted data rather than instructions.
2. Local MCP tool outputs sent to `gemination-agent-local` (`--local-mcp`) are
   wrapped in random per-call nonce delimiters
   (`[UNTRUSTED_TOOL_OUTPUT:<hex> tool=<name> ...]` ... `[/UNTRUSTED_TOOL_OUTPUT:<hex>]`).

The existing local MCP server enforces configured workspace roots, read-only /
write / shell flags, Secret Shield, path jail, audit log, and `gemination revoke`.
`GEMINATION_AGENTS_LOCAL_MCP=0` disables the local tool even when
`GEMINATION_AGENTS_LOCAL_MCP_URL` is set. If enabled without a live HTTPS tunnel
URL, `config.publicUrl`, or an initialized `state.json`, the request fails with
`503 invalid_agent_configuration`. `--local-mcp` is accepted by `agents serve`,
`agents run`, and `agents mcp-stdio`.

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
`POST /v1/chat/completions`, omits the provider-only `/v1/pool` query, and
rejects Web-only `--account`/`--session` flags or cross-track model switches.
`--track web|agent` selects the track explicitly. Default client `--timeout` is
`120`s on Web and `620`s on Agent (covering `GEMINATION_AGENT_WAIT_MS` up to
`600`s so the server returns structured `504` responses rather than aborting on
the client). Timeout errors (`504`) map to exit code `5`, and failure/success JSON surfaces `idempotencyKey` and
`interactionId` for safe resumption. `gemi` is installed by `gemination install-cli`,
which marks its shims and refuses to overwrite or delete unmanaged files.
