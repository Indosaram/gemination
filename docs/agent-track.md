# Gemini Agent track

Gemination keeps its existing Gemini Web browser gateway and the managed-agent
operations on `/v1/agents` and `/v1/interactions`. The agents server also exposes
a separate OpenAI-compatible track for Google managed agents.

## Run

```sh
export GEMINI_API_KEY=...
export GEMINATION_AGENTS_ALLOW_PAID=1
export GEMINATION_AGENTS_API_KEY="$(openssl rand -hex 24)"
export GEMINATION_AGENT_ID=antigravity-preview-09-2026
bun run src/cli.ts agents serve --port 8084
```

`GEMINATION_AGENT_ID` defaults to `antigravity-preview-09-2026`. A request can
override it with `gemini-agent:<agent-id>`. Existing saved agents can be listed
with `gemination agents list` and created with `gemination agents create`.

The track endpoints require the separate local `GEMINATION_AGENTS_API_KEY` as
`Authorization: Bearer`. The listener accepts only direct loopback requests.

| Endpoint | Purpose |
| --- | --- |
| `GET /v1/capabilities` | `gemination.capabilities` with `backend: "agent"` and idempotency metadata |
| `GET /v1/models` | Lists `gemini-agent` |
| `POST /v1/chat/completions` | Waits for a background interaction, returns Chat Completions JSON or buffered SSE |

```sh
curl http://127.0.0.1:8084/v1/chat/completions \
  -H "Authorization: Bearer $GEMINATION_AGENTS_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: agent-chat-001" \
  -d '{"model":"gemini-agent","messages":[{"role":"user","content":"오늘 작업을 정리해 줘"}]}'
```

Runs are dispatched once. Reusing an `Idempotency-Key` with the same body
replays the completed response or resumes polling the same interaction. A
different body returns `409 idempotency_key_conflict`; an unconfirmed initial
dispatch never resends and returns `409 idempotency_outcome_unknown` on retry.
The state journal stores only request fingerprints, interaction IDs and completed
responses under `GEMINATION_AGENTS_STATE_DIR` or `${XDG_STATE_HOME:-~/.local/state}/gemination/agents`.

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
