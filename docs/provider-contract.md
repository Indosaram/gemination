# Browser provider contract

This contract applies to Gemination's **Aside/Chromium browser gateway**, served by
`providers/gemini-web2api-go/browser`. It lets a client keep its normal
Chat Completions tool loop while the gateway translates requests to Gemini Web.
The client owns tool execution and approval.

Optional [account pools and proxy bindings](provider-pool.md) use this same
contract. Pool capabilities retain `backend: "browser"` and add pooling
metadata; they do not select another OMP adapter or change tool execution.

Optional [local memory and managed sessions](local-memory.md) add durable raw
transcripts, bounded retrieval, a native OMP memory companion, and delta-only
`POST /v1/sessions/{session}/chat/completions`. The ordinary completion route
retains this document's client-owned full-history contract. Memory does not
increase the model's physical context window. Managed sessions require an
idempotency key and retain completed-turn markers beyond the 24-hour HTTP replay
window so an expired managed key cannot silently dispatch again.

The separately downloaded `gemini-web2api-go` stock gateway is another backend.
Its protocol surface, retry policy, and upstream tool parser are not changed by
this contract. Discover capabilities instead of inferring them from `/v1/models`.

## Discover before connecting

Use the same bearer key as `/v1/chat/completions`:

```sh
curl --fail-with-body \
  -H "Authorization: Bearer $GEMINATION_PROVIDER_API_KEY" \
  http://127.0.0.1:8083/v1/capabilities
```

The response identifies `object: "gemination.capabilities"`,
`backend: "browser"`, and `contract_version: 1`. It describes supported protocols,
schema assertions, stream delivery, ignored controls, continuation namespaces,
request replay, and limits. This read does not launch a browser or contact Google.

| Capability | Browser contract |
| --- | --- |
| Endpoint | `POST /v1/chat/completions`, `POST /v1/responses`, `POST /v1/messages` (+ `count_tokens`), `POST /v1beta/models/*:{generateContent,streamGenerateContent,countTokens}` (+ Vertex `/v1beta1/projects/...`); text input and output |
| Tools | Function tools; `auto`, `none`, `required`/`any`, named choice; multiple calls |
| Tool execution | Client/harness, after argument validation |
| Tool implementation | Prompt emulation with a request nonce; not native constrained decoding |
| Structured output | `text`, `json_object`, validated `json_schema` on non-tool replies |
| Streaming | Buffered SSE (and JSON array for Gemini `streamGenerateContent` without `?alt=sse`) after the completed reply is validated |
| Usage | Estimated; not provider-reported or billable token accounting |
| System/developer roles | Represented in the web prompt, not a native role channel |
| Generation hints | `temperature`, `top_p`, token-limit hints, `stop`, `seed` and the other controls listed in capabilities are accepted but do not control web generation |
| Thinking level | Only levels available in the selected web model's menu |
| Multi-protocol auth | OpenAI routes require `Authorization: Bearer`; Anthropic accepts `x-api-key` or `Bearer`; Gemini/Vertex accepts `x-goog-api-key` or `Bearer` (URL `?key=` query auth is strictly rejected with 401) |

A 404 capability response means the client must use its existing compatibility
configuration; it does not establish browser replay support. An advertised browser
contract with an unsupported version must not be treated as version 1.

## A complete tool turn

1. Send the conversation and tool definitions.
2. Receive the assistant message with `tool_calls` and `finish_reason: "tool_calls"`.
3. Execute the approved calls in the harness.
4. Append the assistant message unchanged and exactly one `role: "tool"` result
   for each call ID.
5. Send the extended conversation for the next model decision.

Call IDs must be unique across **all history supplied in the request**, even if an
older call already has a result. A tool batch must be complete and contiguous:
there cannot be a user/assistant message between outstanding calls and their
results. Results may arrive in any order, and `content: ""` is a valid result.
Missing, duplicate, unknown, and interleaved results return 400 **before context
compaction, receipt consumption or browser dispatch**.

A valid history fragment is:

```json
[
  {
    "role": "assistant",
    "content": null,
    "tool_calls": [
      {
        "id": "call_read_1",
        "type": "function",
        "function": {
          "name": "read_file",
          "arguments": "{\"path\":\"README.md\"}"
        }
      }
    ]
  },
  {
    "role": "tool",
    "tool_call_id": "call_read_1",
    "content": "File contents returned by the harness"
  }
]
```

Do not ask the gateway to execute the call: its output is a proposal for the
harness's existing tools, permissions and approvals. If a response is replayed,
use the same call ID to recover a saved tool result instead of executing the
side effect again. A durable harness ledger keyed by logical run and call ID
is separate from the gateway's HTTP request journal.

### Schema enforcement

Schemas are checked before a browser send. Unsupported assertions are rejected
rather than accepted and silently ignored. The same compiler/validator is used
for function parameters and `response_format.json_schema`.

| Group | Supported assertions |
| --- | --- |
| Shape and equality | `type`, type arrays, `enum`, `const` |
| Objects | `properties`, `required`, `additionalProperties`, `minProperties`, `maxProperties` |
| Arrays | `items`, `minItems`, `maxItems`, `uniqueItems` |
| Numbers | `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum` |
| Strings | `minLength`, `maxLength`, bounded Go RE2 `pattern` |
| Composition | `anyOf`, `oneOf`, `allOf`, `not` |
| References | Acyclic local object-key JSON pointers through `$ref`, `$defs` and `definitions` |

The capability response separately lists accepted annotations. `$schema` accepts
only the advertised dialect identifiers; this is still a documented subset,
not full conformance to those drafts. `format`, `patternProperties`,
`unevaluatedProperties`, remote/recursive references, array-index reference
targets, and assertions beside `$ref` are unsupported. Put extra constraints
in `allOf`. RE2 does not implement lookaround or backreferences.

Schemas have byte, depth, node and branch limits; validation has shared depth,
step and pattern-work budgets. Duplicate JSON members are rejected. Numbers keep
decimal precision; exponents outside the evaluator's supported range fail
validation, including under `not` or a successful alternative branch.

For `strict: true`:

- The schema root must be an object.
- Every object schema must set `additionalProperties: false`.
- `required` must contain every declared property.
- Use `{"type":["string","null"]}`, for example, for a value that may be absent
  semantically while the key remains present.
- One invalid current-request tool envelope rejects the entire returned batch,
  including valid siblings. No partial executable batch is emitted.

For nonstrict compatibility, an optional property set to `null` can be omitted
only when its schema rejects null and the complete resulting arguments validate.
With `parallel_tool_calls: false`, only the first valid nonstrict call is returned.
Strict mode applies neither repair: arguments stay unchanged and a multiple-call
serial batch is rejected in full.

For nonstrict `auto`, invalid call envelopes remain inert text with diagnostics.
`required` and named choice still require a valid matching call. Completed output
that violates a required tool or structured-output contract returns 502.
Validation cannot make the web model produce valid arguments; it prevents invalid
arguments from becoming executable tool calls.

## Request replay with Idempotency-Key

Request replay is opt-in for general clients. The managed OMP browser adapter
described below supplies a key automatically.

Use one opaque key for **one intended generation** and persist it with the exact
serialized request. A retry uses that same key and body. A deliberate new
generation, including the next model turn after tool results, uses a new key.
Do not derive a key only from conversation text: a user can intentionally request
the same content twice.

A key must match `[A-Za-z0-9][A-Za-z0-9._:-]{0,127}` and appear exactly once.
The fingerprint includes HTTP method, path and JSON bytes with insignificant
whitespace removed. **Member order, case, escapes and numeric spelling remain
significant.** This avoids collisions between requests decoded using
case-insensitive API field names. Exact duplicate JSON members are rejected.
In pool mode the validated `X-Gemination-Account` pin is included too; changing
the account pin under the same key is a conflict.

| Request state | Result |
| --- | --- |
| New, valid request | Persist a pending marker, invoke the driver, commit the complete response, then deliver it |
| Same key/body, committed response | Replay stored HTTP status, application headers and body, including original call IDs |
| Same key, different body | 409 `idempotency_key_conflict`; no browser send |
| A keyed request holds the relevant lock | 409 `idempotency_in_progress`; no concurrent dispatch of that request |
| Previous dispatch has no committed result | 409 `idempotency_outcome_unknown`; never resend automatically |
| Invalid request or proven pre-dispatch failure | No generation recorded; the same key can be retried after correction |
| Journal unavailable, full, corrupt or commit failed | 503; fail closed without releasing uncommitted tool calls |

Single-account mode with one slot serializes keyed requests. Multiple slots
and pools use bounded request stripes and short store transactions so unrelated
requests can overlap. Changing the account cap preserves existing replay keys.
A stripe collision with no record for this key is a
pre-dispatch 503 `journal_busy` with `Retry-After` and
`X-Should-Retry: true`. An existing pending/unknown request is never made
retryable by that path.

The first uncertain driver failure preserves its original error and adds
`X-Gemination-Idempotency: unknown`. A subsequent retry finds the marker and
returns 409. Successful initial delivery carries `recorded`; replay carries
`replayed`. Terminal journal errors and committed failed generations carry
`X-Should-Retry: false`.

The driver disables its new-chat resend for keyed requests. Keyed SSE also disables
keepalive, even when `GEMINATION_STREAM_KEEPALIVE` is set: headers and body wait
for the committed result. A known invalid tool/JSON reply therefore remains a
normal HTTP error rather than an HTTP-200 stream error. Configure client/proxy
timeouts to allow the browser generation to finish.

### Storage and recovery boundaries

Records live under `$XDG_STATE_HOME/gemination/requests/<namespace>`, with the same
state-directory fallback as the browser gateway. Namespace and encryption keys
are derived from the configured API key and browser account lock identity in
single-account mode. Pool mode uses the stable configured pool ID and API key,
independent of membership order, account removal or proxy changes.
Records use AES-GCM with a random nonce and filename binding; filenames do not
contain the request key. The journal stores a request fingerprint and response,
not the original prompt.

| Bound | Value |
| --- | --- |
| Completed response retention | 24 hours from completion |
| Uncertain dispatch retention | No automatic expiry |
| Records per journal namespace | 256 |
| Single-account namespace storage | 128 MiB, reserving room for a maximum-size new record |
| Pool namespace storage | 512 MiB, reserving a maximum-size record for every pending request |
| Delivered response body | At most 8 MiB for a keyed request |
| Encrypted record | At most 12 MiB |

Pool journal lookup precedes account/model selection. Complete replay remains
available after removing its original member. Pending records preserve the
selected alias when known for recovery. Pool native receipts are still scoped
to the individual account/browser/egress binding, and migrating a new turn
uses full public history. Every pool request disables internal browser resend
and early keepalive, including requests without a durable key.

Expired completed records are removed as requests access the journal. A key can
cause a new generation after its completed retention window ends. Uncertain
markers are never evicted to make room; capacity exhaustion intentionally stops
new dispatches. Size the request volume against these bounds.

Atomic replacement and file synchronization support **process-restart recovery**.
They do not promise durability across arbitrary machine power loss on every OS or
filesystem. Preserve the state directory and API key when restarting. Changing
the API key, account identity or state directory creates another namespace and
cannot recover an older request through the new namespace.

For an uncertain outcome, stop the harness, preserve the original key/body and
inspect the corresponding web turn and the harness's tool ledger. Recover a
committed response by retrying the same key and body within its retention window.
If it remains unknown, make an explicit decision about a new generation only
after reconciling what happened. A new key or deleting the journal is not a
recovery operation: it can repeat work. This version has no automatic browser
reconciliation or force-retry endpoint. Do not delete unknown records merely to
bypass capacity or a failed request.

This is response replay and conservative dispatch suppression. It is not an
exactly-once guarantee for the browser's send button, the entire agent run, or
client-side tool effects.

## Continuations and client isolation

When normalization or serial-call selection changes the public response, no
native continuation receipt is issued. The next request replays the public
history so Gemini sees the calls and arguments that the harness actually received.

The gateway reuses a saved web conversation only when the request transcript,
account, model/tool configuration, and browser receipt match. It verifies the
last recorded web answer before appending tool results. A changed configuration
or missing/expired receipt takes the existing full-history path.

Set distinct `user` or `prompt_cache_key` values for independent harness
conversations that might otherwise have identical history. These fields scope
continuation reuse; they are **not authentication or tenant security boundaries**.
Schema property names, tool argument names and other nested keys remain
case-sensitive when computing continuation identity.

## Managed OMP integration

Use the existing `bun run provider omp` registration, then start/reload OMP with
the same `GEMINATION_PROVIDER_API_KEY` as the gateway. The generated
`extensions/gemination-provider.js` discovers capabilities before installing the
browser transport.

Registration also adds `extensions/gemination-memory.js`. On a loopback gateway
advertising local-memory v1, it uses the public session/extension API for native
source capture, receipts, bounded recall and read/search/remember/sync tools.
It does not alter the provider's retry transport. Compatible existing model-file
registrations can use the companion without migrating their provider route.

The transport uses OMP's public provider `stream` hook, built-in Chat Completions
adapter and per-request `fetch` hook. It does not replace global fetch. The
contract was checked against OMP **19.1.1**,
commit `31ffee513f27a01bba7d4dfbe12bae239cdc646a`:

- [Provider registration](https://github.com/can1357/oh-my-pi/blob/31ffee513f27a01bba7d4dfbe12bae239cdc646a/packages/coding-agent/src/config/model-registry.ts)
- [Stream options](https://github.com/can1357/oh-my-pi/blob/31ffee513f27a01bba7d4dfbe12bae239cdc646a/packages/ai/src/types.ts)
- [HTTP retry handling](https://github.com/can1357/oh-my-pi/blob/31ffee513f27a01bba7d4dfbe12bae239cdc646a/packages/ai/src/utils/openai-http.ts)
- [Higher-level retry and fallback](https://github.com/can1357/oh-my-pi/blob/31ffee513f27a01bba7d4dfbe12bae239cdc646a/packages/coding-agent/src/session/turn-recovery.ts)

One `stream` invocation creates one `gemination-UUID` key. All internal HTTP
attempts share it; caller/model-supplied keys are preserved. Payload negotiation
does not silently create a new key. A body change is allowed only while the
gateway has not reserved that key; otherwise it receives a conflict.

OMP also has recovery above its HTTP adapter, including error-text classification
and configured fallback models. A plain terminal HTTP error can trigger another
generation there. For no-retry responses, uncertain delivery and an unwanted
empty completed reply, the adapter emits an **error event with reason
`aborted`**, retains the original status/code/message and request key, and explains
that Gemination stopped automatic regeneration. It emits no successful completion
for that outcome. This describes an adapter stop, not a user cancellation.
A caller explicitly allowing empty responses retains that preference.

The default HTTP attempt budget is six; an explicit caller budget is preserved.
Ordinary pre-dispatch errors keep their normal semantics unless the gateway
explicitly forbids retrying them.

There is no public logical-turn ID spanning independent OMP `stream` invocations.
An explicit new invocation creates a new key. The adapter does not retain
automatically generated keys for reuse across restart. OMP `/retry` starts a new
invocation; it is not a lookup for the previous key. The adapter reports the key
but does not persist the serialized request body. Recovery through a general
client requires retaining both the original key and body. Do not claim
whole-session replay or exactly-once tool execution from this integration.

### Existing installations

Registration continues to preserve existing configuration:

1. A compatible `providers.gemination` entry in `models.yml`, `models.yaml` or `models.json` is used
   unchanged and does not install this transport. Back up that file and remove
   only that provider entry if you deliberately choose the managed extension.
2. An older managed extension with different contents is not overwritten.
   Move that file outside OMP's extension directory as a backup, then rerun
   `bun run provider omp` with the same endpoint/config options.
3. Restart/reload OMP and check that capability discovery succeeds. Do not keep
   two independent registrations for the same provider.
4. The stock gateway's 404 capability response keeps the existing adapter.
   A broken or incompatible advertised browser contract fails discovery.

## Verification scope

The repository tests use scripted browser-driver fixtures, loopback HTTP servers,
and the actual generated extension loaded against public OMP hook fixtures. They
cover schema rejection before dispatch, complete result batches, namespace
isolation, encrypted replay across gateway instances, ambiguous outcomes,
concurrent retries, commit-before-delivery, and transport retry/fallback handling.

These tests do not establish live Google model reliability, real signed-in browser
behavior, or end-to-end execution inside an installed OMP session. Those are
separate acceptance runs; no model call is needed for these deterministic tests.
