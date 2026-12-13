# Account pools and bound browser proxies

Gemination's browser provider can expose up to **32 Google accounts through one
OpenAI-compatible Chat Completions endpoint**. Each member owns a dedicated
browser binding, model cache, continuation receipts and cooldown state. An
optional proxy is fixed to that binding before its first request.

This is the model API pool. The existing Studio / `profiles` account registry
controls the separate MCP and manual rotation workflow; it does not implicitly
enroll accounts into this provider pool.

## Configure, validate, sign in, serve

Start with [provider-pool.example.json](provider-pool.example.json). Copy it to a
location you control, replace its emails and proxy endpoints, and remove proxy
definitions/references you do not need. Keep the same pool `id` when reordering,
adding or removing accounts.

```json
{
  "version": 1,
  "id": "work",
  "maxConcurrentPerEgress": 1,
  "accounts": [
    {"id": "alpha", "email": "first@example.com", "browser": "chrome"},
    {"id": "beta", "email": "second@example.com", "browser": "chrome"}
  ]
}
```

Build with the updated checkout before serving:

```sh
bun run provider build-browser
bun run provider validate --pool /absolute/path/pool.json
bun run provider login --pool /absolute/path/pool.json --account alpha
bun run provider login --pool /absolute/path/pool.json --account beta
export GEMINATION_PROVIDER_API_KEY="<your-local-client-key>"
bun run provider serve --pool /absolute/path/pool.json --port 8083
```

On PowerShell, set the key with
`$env:GEMINATION_PROVIDER_API_KEY = "<your-local-client-key>"`. Paths follow the
host platform; quote a path containing spaces.

The login command keeps ownership of the dedicated browser and its proxy
authentication. Sign into **only the email configured for that account**, then
close its windows. An account may be disabled while you prepare its login.
Aside members use an already signed-in Aside profile and are served by the same
pool, but their login remains in Aside.

ABKit members (`"browser": "abkit"`) run [ABKit](https://github.com/stencil-hq/abkit),
the WebKit host that omp and Tern install at `~/.o2/lib/abkit` (protocol
revision 2 or later; install it with `curl -fsSL https://stencil.so/abkit.sh | sh`).
All ABKit members of a pool share one data dir, by default
`<config-dir>/provider/pools/<pool-id>/abkit-data`, each in its own named
profile: the account ID unless `profile` names another. On macOS,
`provider login --pool <file> --account <id>` shows that profile in ABKit's
ABView window at Google's sign-in page with the address filled in; sign in
there, then close the window. Passkeys are unavailable in ABKit, so sign in
with a password or phone confirmation. Stop a pool that serves the same data
dir before signing in, as with a Chromium profile. Concurrent turns for the
same account share one ABHost. Each turn has its own tabs. Canceling one
turn leaves the other tabs open until their replies finish.

`validate` checks strict JSON, identifiers, duplicate accounts, proxy references,
resolved secret variables, installed executables and profile isolation without
creating directories, changing permissions, claiming profiles or contacting
Google. It cannot establish live sign-in or model availability. Use a new
dedicated profile if a privacy check fails. An existing empty directory with
public permissions is rejected by read-only validation; leaving the default
new directory is the easiest path.

With no `profileDir`, a member uses
`<config-dir>/provider/pools/<pool-id>/<account-id>/browser-profile`. Keep the
configuration directory outside workspaces exposed to client shell/read tools.
The existing [browser security boundary](../README.en.md#openai-compatible-model-gateway)
still applies. Pool aliases are labels, not user authentication.

A pool configuration replaces single-account binding flags and environment
variables. Remove `GEMINATION_BROWSER*`, `GEMINATION_CHROME_BIN`,
`GEMINATION_GOOGLE_ACCOUNT`, `GEMINATION_ASIDE_*` and `GEMINATION_ABKIT_*` binding settings before
starting a pool. Shared traffic/token settings still apply to all members.
`GEMINATION_PROVIDER_POOL` may provide the file path instead of `--pool`.
`--profile` / `--config-dir` continue to select Gemination's configuration
directory.

## Manifest fields

Unknown fields and duplicate JSON members are rejected. Configuration and
resolved startup payloads are limited to 1 MiB.

| Field | Meaning |
| --- | --- |
| `version` | Exactly `1` |
| `id` | Stable pool identity: 1–64 ASCII letters, digits, `_` or `-`; first character alphanumeric |
| `maxConcurrentPerEgress` | 1–32; default `1`; limit within this pool process |
| `proxies` | Optional map of up to 32 aliases to proxy definitions |
| `accounts` | 1–32 entries; at least one enabled |
| Account `id` | Unique alias with the same identifier grammar |
| Account `email` | Expected Google account; case-insensitive identity; duplicates rejected even if disabled |
| Account `enabled` | Defaults to `true`; `false` omits the member from serving |
| Account `modeId` | Optional explicit 16-character lowercase hexadecimal Gemini menu mode ID |
| Chromium `browser` | `chrome`, `edge`, `brave`, `chromium`, or `ego-lite` on macOS/Windows |
| Chromium `profileDir` | Optional absolute, dedicated, non-nested profile directory |
| Chromium `executable` | Optional installed browser executable path/name |
| Chromium `headless` | Defaults to `false`; login always opens a window |
| Chromium `proxy` | Alias from `proxies`; omit for the default network route |
| Aside `asideProfile` | Existing Aside profile ID; cannot be combined with Chromium/proxy fields |
| Aside `asideBin` | Optional installed Aside executable path/name |
| ABKit `browser` | `abkit`; no proxy, headless, Chromium or Aside field |
| ABKit `profile` | Optional profile name in the data dir (identifier grammar); defaults to the account `id`; distinct per data dir, compared as the file system compares folder names |
| ABKit `dataDir` | Optional absolute, dedicated data dir; members may share one, but it may not overlap a Chromium profile or another data dir |
| ABKit `executable` | Optional `ABHost` path; defaults to `~/.o2/lib/abkit/ABHost` |

Disabled members are schema-checked but do not need installed executables or
resolved secrets until explicitly selected for login or enabled. Unknown proxy
references and duplicate identities remain configuration errors. Canonical and
nested profile paths are checked before any enabled profile is claimed.

## Proxy binding

```json
{
  "proxies": {
    "office": {
      "server": "http://proxy.example.com:8080",
      "usernameEnv": "OFFICE_PROXY_USER",
      "passwordEnv": "OFFICE_PROXY_PASSWORD"
    },
    "secondary": {"server": "socks5://127.0.0.1:1080"}
  }
}
```

A Chromium account selects one of these with `"proxy": "office"`. Set the
referenced environment variables before validation, login and serving. Both
credential references must be present, resolve to nonempty values, and contain
no control characters.

Supported endpoints are **one HTTP, HTTPS or unauthenticated SOCKS5 proxy**.
SOCKS5 credentials are rejected because this browser path does not implement
them. HTTPS proxy certificates use the browser's normal trust checks. URL
userinfo, PAC files, lists, bypass rules, `DIRECT` alternatives, arbitrary paths,
query strings and fragments are rejected. HTTP(S) proxy credentials belong in
environment references, never in the endpoint URL or JSON as plaintext.

The configured server is passed to Chromium without credentials. Authentication
uses CDP and answers only a challenge from that exact proxy with source
`Proxy`. An origin server's 401 challenge, a different proxy or repeated failed
authentication does not receive the credential. QUIC and non-proxied WebRTC UDP
are disabled for an explicit proxy, and Chromium's implicit loopback bypass is
removed. The running browser's actual command line is verified; an already
running browser that ignores the requested profile/proxy cannot count as a
successful binding. There is no automatic direct fallback.

Without an explicit Gemination proxy, accounts share the `direct` cooldown
bucket. That label means the default browser/system network route; it is not
a measurement of the machine's public IP or proof that the OS uses no proxy.
Different proxy hostnames may resolve to the same public egress; Gemination
groups by normalized configured endpoint, not by live IP discovery.

In pool mode, secrets travel from the named environment variables into memory,
through the Go server's private startup pipe, and only into the selected Bun driver's
environment. They do not enter gateway argv, saved pool configuration, status
responses, Chromium argv or Chromium's inherited environment. This does not
create a security boundary against the OS user who owns those processes.
The single-account path passes its selected binding through the Go child's
environment. Proxy settings apply to the owned Chromium session; other
applications retain their network settings.

For a **single Chromium account**, use the existing login/serve commands with
`--proxy-server <url>` and, if needed, `--proxy-username-env <name>` /
`--proxy-password-env <name>`. Internal
`GEMINATION_BROWSER_PROXY_SERVER/USERNAME/PASSWORD` bindings are also supported.
Aside and the separately downloaded stock backend reject these proxy flags;
they never silently ignore them.

## Routing, fairness and failure handling

The pool selects an eligible account with a round-robin cursor. An exact,
valid continuation receipt prefers its original member. A chosen model must be
available in that member's catalog; the pool exposes the union of known models.
Model discovery does not invent account entitlements.

The bundled browser launcher allows two requests per account by default.
Set `GEMINATION_MAX_CONCURRENT_PER_ACCOUNT` to 1, 2 or 3 before startup.
For two simultaneous generations on the same account, also set
`maxConcurrentPerEgress` to at least 2. The default egress budget is 1.
The authenticated status response includes `in_flight` and
`max_concurrent_per_account` for each member. A shared OS lease keyed by
normalized Google email excludes other gateways while any tab is active.
Independent tabs can await replies concurrently after serialized submissions.
Accounts sharing an endpoint share the pool's egress slot budget,
minimum send interval and persisted unusual-traffic cooldown. The default
network route preserves the existing shared cooldown file.

`maxConcurrentPerEgress` and ordinary scheduling intervals apply within one
pool process. Account leases and unusual-traffic cooldown files are shared
across processes using the same state directory. A count of 32 configured
accounts does not promise 32 simultaneous browser generations or bypass Google
limits. There is no unbounded request queue.

For a **new request**, the coordinator may select another eligible member only
when failure is explicitly known to precede sending. Each candidate is tried
at most once within a shared deadline. A timeout, corrupted driver output,
uncertain transport result, Google challenge or observed model reply does not
trigger cross-account resending. A model rejection or invalid tool reply is not
a reason to generate the same turn again elsewhere. Cooldowns are not reset
automatically.

A login-required result remains unknown for the current key and does not
trigger failover. That member waits for the configured error cooldown (15
minutes by default) before taking a new request. After signing in manually,
restarting the server clears this in-memory account wait; retain the journal
so the old unknown request stays protected.

If a later, deliberately new turn moves to another account, the gateway sends
the full public conversation. It never hands another account a native chat ID
or a delta belonging to the original member. Profile/egress changes isolate
receipt and model caches while retaining the normalized-email execution lease.
Changing proxy credentials also starts a new receipt/model binding scope.

To pin a request, send `X-Gemination-Account: alpha`. A pin disables selection of
another account; repeated/invalid headers are rejected. The selected alias is
returned in `X-Gemination-Account`. The explicit request pin is part of the fingerprint, so
changing a pin under an existing key is a conflict.

## Durable replay and recovery

Use `Idempotency-Key` for every logical generation. The managed OMP browser
adapter supplies it automatically; other clients must preserve it themselves.
The pool checks a journal shared by its stable ID and API key **before selecting
a member**. Reordering, disabling or removing a member does not change a saved
response or reroute an uncertain request.

A completed response is replayed with its original status, application headers,
body and tool call IDs. A pending/unknown request is never automatically
resent. Its selected alias is saved in the encrypted marker and returned when
known, so a disconnected client can identify the account whose last turn needs
inspection. Pending markers do not automatically expire.

All pool requests, including unkeyed ones, disable internal browser resends and
early SSE keepalive. A keyed request commits its response before exposing
executable tool calls. An unkeyed request has no durable retry identity, so a
client must not turn a network error into a new generation automatically.

The pool journal has a **512 MiB** budget, **256 records**, a **12 MiB**
maximum encrypted record and **8 MiB** maximum delivered response body. Pending
requests reserve a maximum record's space; admission fails closed when capacity
is exhausted. Completed records expire after 24 hours. The existing
single-account namespace retains its 128 MiB budget across all of its slots.
These are bounded recovery stores, not indefinite chat archives.

Fixed lock stripes bound lock-file growth. A stripe collision with no record
for the requested key returns a retryable, pre-dispatch busy response; an actual
pending/unknown key retains the no-resend contract. Larger completed records
use file-size accounting during admission instead of repeatedly decoding all
response bodies. Full authenticated decoding still protects actual replay and
expiry decisions.

Do not delete the journal or change the pool ID/API key to retry an unknown
turn. Inspect the account's last conversation and reconcile the harness's
durable tool execution ledger. Only a deliberate new action gets a new key.
The HTTP journal does not provide exactly-once execution for external tools.

## Status and next actions

```sh
bun run provider pool-status
# Or: bun run provider pool-status https://your-gateway.example/v1
```

This uses the same API key and authenticated `GET /v1/pool` endpoint. Status
contains pool/account aliases, opaque egress group labels, availability,
remaining wait, the last observed outcome, a known error code and a fixed next
action. Email addresses, proxy endpoints, credentials, paths and prompts are
omitted. The CLI validates the response and strips unknown fields.

| State / action | What to do |
| --- | --- |
| `ready` / `none` | Account is eligible for a new request |
| `busy` / `egress_busy` | Respect the retry hint; another request owns the slot |
| `waiting_interval` / `cooldown` | Wait for the reported interval; do not reset state |
| `sign_in` | Stop using that member and reopen its dedicated login |
| `check_profile` / `check_browser` | Correct its isolated profile or installed executable, then restart |
| `refresh_models` | Check the account's available Gemini models; do not assume another tier |
| `enable_page_scripts` | Restore page-script access in the configured Aside profile |
| `inspect_model_reply` | Inspect a rejected tool/JSON reply without regenerating the same keyed turn |
| `inspect_last_turn` | Reconcile an uncertain request before starting a new turn |
| `check_journal` | Restore readable private state/storage; preserve pending records |

State is a point-in-time observation, not a reservation. Last-error guidance
describes the last attempt and can remain visible until a later success.
There is no writable admin endpoint or implicit hot reload in this release.
Edit the manifest, validate it, stop the server and restart it to change
membership or routing. Keep secrets and API keys out of support reports.

## Existing harnesses and upgrades

The endpoint and capability `backend: "browser"` remain unchanged. Pooling
metadata is additive. See the [provider contract](provider-contract.md) for
supported tool schemas, buffered SSE, response formats and OMP retry control.

```sh
bun run provider omp http://127.0.0.1:8083/v1
omp models gemination
```

Rebuild `provider build-browser` after updating the checkout, use the same
configuration directory, and restart the provider. Re-run OMP registration only
when updating the managed extension. Configuration version 1 does not migrate
daily browser sessions or copy cookies. To return to single-account mode, stop
the pool, unset `GEMINATION_PROVIDER_POOL` and use the existing explicit binding;
preserve the pool journal for any pending client requests.

## Verification boundary

Regression coverage includes real Go HTTP fixtures, process/account locks,
journal fault injection, continuation routing, generated OMP extension
execution, strict CLI/configuration tests and actual Chromium/local-proxy
fixtures in the supported CI environments. These checks use local fixtures,
not live Google generation or paid model experiments.

Magpie's [routing reference](https://github.com/yetone/magpie/blob/main/docs/reference.md)
and the [Gemini Web plugin's operations guide](https://github.com/BUKOWSKIREAL/magpie-gemini-web/blob/main/README.en.md)
informed the failure and recovery criteria. This release does not claim a measured performance advantage
over Magpie or a numeric "99%" completion score. Live Google behavior, account
entitlements and external proxy uptime remain properties to verify in the
operator's deployment.
