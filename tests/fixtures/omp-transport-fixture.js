// Deterministic OMP contract fixture: imports the generated extension, supplies
// the documented provider API, and sends HTTP only to a local fixture server.
// It never launches OMP, a model, or a browser.
import assert from "node:assert/strict";
import { mock } from "bun:test";
import { pathToFileURL } from "node:url";
import { registerOmpProvider } from "../../src/omp-provider.ts";

const scenario = process.argv[2];
const fixtureKey = "fixture-provider-key";
const attempts = [];
const adapterOptions = [];
const observedEvents = [];
let registration;
let generationCount = 0;
let capabilityCalls = 0;
const saved = new Map();
const callerFetch = globalThis.fetch;

// The recovery predicate follows OMP 19.1.1's status/text precedence, including
// the quota/concurrency exceptions to terminal 4xx. Flags are fixture-local;
// production uses OMP's actual exported classifier, not this approximation.
const Flag = { Transient: 1, UsageLimit: 2, ContextOverflow: 4, AccountPolicy: 8, MalformedFunctionCall: 16, Abort: 32 };
function classifyMessage(message) {
  let id = message.errorId ?? 0;
  const text = message.errorClassificationMessage ?? message.errorMessage ?? "";
  const terminal4xx = message.errorStatus >= 400 && message.errorStatus < 500 &&
    message.errorStatus !== 408 && message.errorStatus !== 429;
  if (!terminal4xx && /timeout|timed out|fetch failed|rate.?limit|server.?error|socket|HTTP 503/i.test(text)) id |= Flag.Transient;
  if (/quota.?exceeded|usage limit/i.test(text)) id |= Flag.UsageLimit;
  if (/concurrent.*limit/i.test(text)) id |= Flag.Transient;
  if (/maximum context length/i.test(text)) id |= Flag.ContextOverflow;
  if (/malformed.function.call/i.test(text)) id |= Flag.MalformedFunctionCall;
  if (/cyber_policy/i.test(text)) id |= Flag.AccountPolicy;
  message.errorId = id;
  return id;
}
const is = (id, flag) => (id & flag) !== 0;
const retriable = id => (id & (Flag.Transient | Flag.UsageLimit | Flag.MalformedFunctionCall)) !== 0;
const harnessRetries = message => message.stopReason === "error" &&
  (retriable(classifyMessage({ ...message, errorClassificationMessage: undefined })) || is(message.errorId ?? 0, Flag.AccountPolicy));
// OMP can use a configured model fallback even for a non-retryable hard error.
// An adapter must close this separate stopReason gate as well.
const harnessFallsBack = message => message.stopReason === "error";

class EventStream {
  queue = [];
  done = false;
  waiters = [];
  constructor() {
    this.promise = new Promise((resolve, reject) => { this.resolve = resolve; this.reject = reject; });
    this.promise.catch(() => {});
  }
  push(event) {
    if (this.done) return;
    if (event.type === "error" || event.type === "done") {
      this.done = true;
      const message = event.error ?? event.message;
      if (message.stopReason === "error") classifyMessage(message);
      this.resolve(message);
    }
    this.queue.push(event);
    this.wake();
  }
  wake() { for (const resolve of this.waiters.splice(0)) resolve(); }
  end(value) {
    if (!this.done) this.resolve(value);
    this.done = true;
    this.wake();
  }
  fail(error) { this.failure = error; this.done = true; this.reject(error); this.wake(); }
  result() { return this.promise; }
  async *[Symbol.asyncIterator]() {
    while (true) {
      if (this.queue.length) yield this.queue.shift();
      else if (this.failure) throw this.failure;
      else if (this.done) return;
      else await new Promise(resolve => this.waiters.push(resolve));
    }
  }
}

const capabilities = {
  object: "gemination.capabilities", contract_version: 1, backend: "browser",
  idempotency: { supported: true, header: "Idempotency-Key", replay_completed: true, key_max_bytes: 128,
    unknown_outcome: "not_resent" },
};
const errorCases = {
  validation: [400, "unsupported_field", "Unsupported request field.", false],
  auth: [401, "invalid_api_key", "The API key is invalid.", false],
  busy: [429, "browser_busy", "The browser is processing another request.", false],
  cooldown: [429, "google_sorry_cooldown", "rate limit: timeout while waiting for cooldown.", true],
  quota: [429, "fixture_quota", "quota exceeded: concurrent request limit.", true],
  unknown: [502, "browser_connection_closed", "fetch failed: socket closed; request outcome is unknown.", true],
  commit: [503, "idempotency_commit_failed", "The response could not be committed. timeout during commit.", true],
  "pool-unknown": [409, "idempotency_outcome_unknown", "The original account's outcome is unknown.", true],
};
const gateway = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(request) {
    assert.equal(request.headers.get("authorization"), "Bearer " + fixtureKey);
    const path = new URL(request.url).pathname;
    if (path === "/v1/capabilities") {
      capabilityCalls++;
      if (scenario === "stock") return new Response(null, { status: 404 });
      if (scenario === "stock-capabilities") return Response.json({ object: "other", backend: "upstream" });
      if (scenario === "capability-error") return new Response(null, { status: 503 });
      if (scenario === "bad-contract") return Response.json({ ...capabilities, contract_version: 2 });
      if (scenario === "missing-limit") return Response.json({ ...capabilities,
        idempotency: { ...capabilities.idempotency, key_max_bytes: undefined } });
      return Response.json({ ...capabilities, ...(scenario.startsWith("pool-") ? {
        pooling: { enabled: true, account_header: "X-Gemination-Account", max_accounts: 32 },
      } : {}) });
    }
    if (path === "/v1/models") return Response.json({ data: [{ id: "fixture-chat", max_model_len: 32768 }] });
    if (path !== "/v1/chat/completions") return new Response(null, { status: 404 });
    const body = await request.text();
    const key = request.headers.get("idempotency-key");
    attempts.push({ key, body, trace: request.headers.get("x-fixture-trace"), account: request.headers.get("x-gemination-account") });
    if (scenario === "pool-journal-busy" && attempts.length === 1) {
      return Response.json({ error: { code: "idempotency_journal_busy", message: "No dispatch; journal admission is busy." } }, {
        status: 503, headers: { "Retry-After": "1", "X-Should-Retry": "true" },
      });
    }
    const fault = errorCases[scenario];
    if (fault) {
      const [status, code, message, noReplay] = fault;
      return Response.json({ error: { code, message, type: "fixture_error" } }, {
        status, headers: {
          ...(noReplay ? { "X-Should-Retry": "false" } : {}),
          ...(["unknown", "pool-unknown"].includes(scenario) ? { "X-Gemination-Idempotency": "unknown" } : {}),
          ...(scenario === "pool-unknown" ? { "X-Gemination-Account": "alpha" } : {}),
        },
      });
    }
    if (saved.has(key)) {
      const previous = saved.get(key);
      if (previous.body !== body) return Response.json({
        error: { code: "idempotency_key_conflict", message: "This key already identifies a different request." },
      }, { status: 409, headers: { "X-Should-Retry": "false" } });
      return Response.json(previous.message, { headers: { "X-Gemination-Idempotency": "replayed" } });
    }
    const message = makeMessage();
    if (scenario !== "empty") message.content = [{ type: "toolCall", id: "call-" + ++generationCount,
      name: "read_file", arguments: { path: "fixture.txt" } }];
    else generationCount++;
    saved.set(key, { body, message });
    return Response.json(message, { headers: { "X-Gemination-Idempotency": "recorded" } });
  },
});

function makeMessage() {
  return { role: "assistant", content: [], api: "openai-completions", provider: "gemination", model: "fixture-chat",
    usage: { input: 3, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 3,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop", timestamp: 1 };
}

// Emulates the documented built-in boundary: retry policy lives below fetch;
// outer empty/provider retries would happen if the adapter failed to set its
// explicit budget/acceptEmptyResponse. Response decoding is a fixture concern.
function fixtureStream(model, context, options) {
  adapterOptions.push(options);
  const output = new EventStream();
  void (async () => {
    let payload = { model: model.id, messages: context.messages, stream: true };
    payload = (await options.onPayload?.(payload, model)) ?? payload;
    const headers = new Headers({ Authorization: "Bearer " + fixtureKey, "Content-Type": "application/json" });
    for (const group of [model.headers, options.headers]) new Headers(group).forEach((value, name) => headers.set(name, value));
    let lastError;
    const budget = options.maxHttpAttempts ?? 6;
    for (let attempt = 1; attempt <= budget; attempt++) {
      try {
        const response = await options.fetch(model.baseUrl + "/chat/completions", {
          method: "POST", headers, body: JSON.stringify(payload), signal: options.signal,
        });
        await options.onResponse?.({ status: response.status, headers: response.headers }, model);
        if (!response.ok) {
          const problem = (await response.json()).error;
          const message = { ...makeMessage(), stopReason: "error", errorStatus: response.status,
            errorMessage: "HTTP " + response.status + " " + problem.code + ": " + problem.message };
          if (response.headers.get("x-should-retry") !== "false" &&
              (response.status === 429 || response.status >= 500) && attempt < budget) continue;
          output.push({ type: "error", reason: "error", error: message });
          output.end();
          return;
        }
        const message = await response.json();
        if (!message.content.length && options.acceptEmptyResponse !== true && attempt < 3) continue;
        for (const block of message.content) {
          const start = { type: "toolcall_start", contentIndex: 0, partial: message };
          const delta = { type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(block.arguments), partial: message };
          const end = { type: "toolcall_end", contentIndex: 0, toolCall: block, partial: message };
          for (const event of [start, delta, end]) { observedEvents.push(event); output.push(event); }
        }
        output.push({ type: "done", reason: "stop", message });
        output.end();
        return;
      } catch (error) {
        lastError = error;
        if (options.signal?.aborted) break;
      }
    }
    output.push({ type: "error", reason: "error", error: { ...makeMessage(), stopReason: "error",
      errorMessage: lastError?.message ?? "fetch failed", errorId: Flag.Transient } });
    output.end();
  })().catch(error => output.fail(error));
  return output;
}

const mocked = !["stock", "stock-capabilities", "capability-error", "bad-contract", "missing-limit", "unset"].includes(scenario);
if (mocked) {
  mock.module("@oh-my-pi/pi-ai/providers/register-builtins", () => ({ streamOpenAICompletions: fixtureStream }));
  mock.module("@oh-my-pi/pi-ai/utils/event-stream", () => ({ AssistantMessageEventStream: EventStream }));
}

async function consume(config, context, options = {}, modelHeaders) {
  const model = { id: "fixture-chat", provider: "gemination", api: "openai-completions",
    baseUrl: gateway.url.origin + "/v1", headers: modelHeaders };
  const stream = config.stream(model, context, options);
  const events = [];
  for await (const event of stream) events.push(event);
  return { events, message: await stream.result() };
}

try {
  const file = registerOmpProvider(gateway.url.origin + "/v1");
  if (scenario === "unset") delete process.env.GEMINATION_PROVIDER_API_KEY;
  const { default: activate } = await import(pathToFileURL(file).href);
  let activationError;
  try {
    await activate({ registerProvider(name, config) { assert.equal(name, "gemination"); registration = config; } });
  } catch (error) { activationError = error; }
  if (["capability-error", "bad-contract", "missing-limit"].includes(scenario)) {
    assert.ok(activationError, "incompatible or unavailable browser contract must fail closed");
    assert.equal(registration, undefined);
    console.log(JSON.stringify({ scenario, ok: true }));
  } else if (scenario === "unset") {
    assert.equal(activationError, undefined);
    assert.equal(registration, undefined);
    assert.equal(capabilityCalls, 0);
    console.log(JSON.stringify({ scenario, ok: true }));
  } else {
    assert.equal(activationError, undefined);
    assert.equal(registration.api, "openai-completions");
    if (!mocked) {
      assert.equal(Object.hasOwn(registration, "stream"), false);
      const models = await registration.fetchDynamicModels(fixtureKey);
      assert.equal(models[0].id, "fixture-chat");
    } else {
      const context = { messages: [{ role: "user", content: "fixture", timestamp: 1 }] };
      const controller = new AbortController();
      let customCalls = 0, payloadCalls = 0, responseCalls = 0;
      const customFetch = async (input, init) => {
        customCalls++;
        assert.equal(init.signal, controller.signal);
        assert.equal(init.redirect, "error");
        if (scenario === "network") throw new TypeError("fetch failed: socket closed");
        const response = await callerFetch(input, init);
        if (["recover", "pool-recover"].includes(scenario) && customCalls === 1) throw new TypeError("fetch failed after response was lost");
        if (scenario === "cancel") {
          controller.abort(new Error("Canceled after dispatch"));
          throw new DOMException("Canceled after dispatch", "AbortError");
        }
        return response;
      };
      const options = { fetch: customFetch, signal: controller.signal, maxHttpAttempts: 3,
        headers: { "X-Fixture-Trace": "caller" },
        onPayload(payload) { payloadCalls++; return payload; },
        onResponse() { responseCalls++; } };
      if (scenario === "caller-key" || scenario === "conflict") options.headers["iDeMpOtEnCy-KeY"] = "caller-request-1";
      if (scenario.startsWith("pool-")) options.headers["X-Gemination-Account"] = "alpha";
      const first = await consume(registration, context, options,
        scenario === "model-key" ? { "IDEMPOTENCY-KEY": "model-request-1" } : undefined);
      assert.equal(globalThis.fetch, callerFetch, "the extension must not replace global fetch");
      assert.equal(adapterOptions[0].signal, controller.signal);
      assert.equal(adapterOptions[0].onPayload, options.onPayload);
      assert.equal(adapterOptions[0].onResponse, options.onResponse);
      assert.equal(adapterOptions[0].maxHttpAttempts, 3);
      assert.equal(adapterOptions[0].acceptEmptyResponse, true);
      assert.equal(payloadCalls, 1);
      if (scenario === "validation" || scenario === "auth" || scenario === "busy") {
        assert.equal(first.message.errorStatus, errorCases[scenario][0]);
        assert.match(first.message.errorMessage, new RegExp(errorCases[scenario][1]));
        assert.equal(attempts.length, scenario === "busy" ? 3 : 1);
      } else if (["cooldown", "quota", "unknown", "commit", "network", "cancel", "empty", "pool-unknown"].includes(scenario)) {
        assert.equal(first.message.errorStatus, errorCases[scenario]?.[0] ?? (scenario === "empty" ? 200 : 409));
        assert.equal(first.message.stopReason, "aborted", "the adapter stops regeneration; this is not a successful reply");
        assert.equal(first.events.at(-1).reason, "aborted");
        // Model the upper harness's next-invocation decision. It must not turn
        // a stopped request into a fresh key/generation after HTTP retries end.
        let invocations = 1;
        if (harnessRetries(first.message) || harnessFallsBack(first.message)) {
          invocations++;
          await consume(registration, context, options);
        }
        assert.equal(invocations, 1);
        assert.equal(harnessRetries(first.message), false);
        assert.equal(harnessFallsBack(first.message), false);
        assert.notEqual(first.events.at(-1).type, "done");
        assert.match(first.message.errorMessage, /Idempotency-Key gemination-/);
        if (errorCases[scenario]) {
          assert.match(first.message.errorMessage, new RegExp(errorCases[scenario][1]));
          assert.ok(first.message.errorMessage.includes(errorCases[scenario][2]));
          assert.equal(attempts.length, 1, "X-Should-Retry:false must end physical retries");
          assert.match(first.message.errorMessage, new RegExp("original HTTP " + errorCases[scenario][0]));
        }
        if (scenario === "empty") assert.equal(attempts.length, 1, "empty replay must not start another generation");
        if (scenario === "network") assert.equal(customCalls, 3);
        if (scenario === "cancel") {
          assert.equal(attempts.length, 1);
          assert.equal(generationCount, 1);
        }
      } else {
        assert.equal(first.message.stopReason, "stop");
        assert.equal(first.message.content[0].id, "call-1");
        assert.deepEqual(first.events.slice(0, 3), observedEvents.slice(0, 3));
        assert.ok(first.events.slice(0, 3).every((event, index) => event === observedEvents[index]));
        assert.equal(first.events.at(-1).type, "done");
        assert.equal(attempts[0].trace, "caller");
        if (["recover", "pool-recover", "pool-journal-busy"].includes(scenario)) {
          assert.equal(attempts.length, 2);
          assert.equal(generationCount, 1);
          assert.equal(attempts[0].key, attempts[1].key);
          assert.equal(attempts[0].body, attempts[1].body);
        }
        if (scenario === "caller-key") {
          const second = await consume(registration, context, options);
          assert.equal(attempts[0].key, "caller-request-1");
          assert.equal(attempts[1].key, "caller-request-1");
          assert.deepEqual(second.message, first.message);
          assert.equal(generationCount, 1);
        }
        if (scenario === "model-key") assert.equal(attempts[0].key, "model-request-1");
        if (scenario === "fresh") {
          const second = await consume(registration, context, options);
          assert.notEqual(attempts[0].key, attempts[1].key);
          assert.notEqual(first.message.content[0].id, second.message.content[0].id);
          assert.equal(generationCount, 2);
        }
        if (scenario === "concurrent") {
          const responses = await Promise.all([
            consume(registration, context, options), consume(registration, context, options),
          ]);
          assert.equal(new Set(attempts.map(attempt => attempt.key)).size, 3);
          assert.equal(generationCount, 3);
          assert.notEqual(responses[0].message.content[0].id, responses[1].message.content[0].id);
        }
        if (scenario === "conflict") {
          const second = await consume(registration, { ...context, messages: [{ role: "user", content: "different" }] }, options);
          assert.equal(second.message.errorStatus, 409);
          assert.match(second.message.errorMessage, /idempotency_key_conflict/);
          assert.equal(harnessRetries(second.message), false);
          assert.equal(generationCount, 1);
        }
      }
      assert.ok(attempts.every(attempt => typeof attempt.key === "string" && attempt.key.length <= 128));
      if (scenario.startsWith("pool-")) assert.ok(attempts.every(attempt => attempt.account === "alpha"));
    }
    console.log(JSON.stringify({ scenario, ok: true, requests: attempts.length, generations: generationCount }));
  }
} finally {
  gateway.stop(true);
}
