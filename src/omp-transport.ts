/**
 * Standalone code embedded into the managed OMP extension. It runs in OMP, not
 * Gemination's process; no OMP dependency or global transport replacement is
 * installed here.
 *
 * Contract verified against OMP 19.1.1, commit 31ffee513f27a01bba7d4dfbe12bae239cdc646a:
 * ProviderConfig.stream, StreamOptions.fetch/maxHttpAttempts/acceptEmptyResponse,
 * and the exported built-in adapter/event stream.
 */
export const browserTransportSource = String.raw`
async function discoverBrowserStream(key) {
  const response = await fetch(baseUrl + "/capabilities", {
    headers: { Authorization: "Bearer " + key },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  // The separately downloaded upstream gateway does not expose this contract.
  if (response.status === 404) return undefined;
  if (!response.ok) throw new DiscoveryError("Gemination capability discovery returned HTTP " + response.status);
  const capabilities = await response.json();
  if (capabilities?.object !== "gemination.capabilities" || capabilities?.backend !== "browser") return undefined;
  const idempotency = capabilities.idempotency;
  if (capabilities.contract_version !== 1 || idempotency?.supported !== true ||
      idempotency.header !== "Idempotency-Key" || idempotency.replay_completed !== true ||
      !Number.isSafeInteger(idempotency.key_max_bytes) || idempotency.key_max_bytes < 47 ||
      idempotency.unknown_outcome !== "not_resent") {
    throw new DiscoveryError("The browser gateway does not advertise the required request replay contract");
  }

  // These are public OMP package exports. Using streamSimple with the reserved
  // openai-completions API would replace the wrong registry entry.
  const [builtins, events] = await Promise.all([
    import("@oh-my-pi/pi-ai/providers/register-builtins"),
    import("@oh-my-pi/pi-ai/utils/event-stream"),
  ]);
  if (typeof builtins.streamOpenAICompletions !== "function" ||
      typeof events.AssistantMessageEventStream !== "function") {
    throw new DiscoveryError("Gemination browser replay requires the OMP 19.1.1 provider stream contract");
  }

  return function streamBrowserRequest(model, context, options = {}) {
    const output = new events.AssistantMessageEventStream();
    const request = { key: "gemination-" + crypto.randomUUID(), sent: false, response: undefined };
    const transport = options.fetch ?? globalThis.fetch;
    const completionUrl = baseUrl.replace(/\/+$/, "") + "/chat/completions";

    const requestFetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      if (url !== completionUrl || method.toUpperCase() !== "POST") return transport(input, init);
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      const supplied = headers.get("Idempotency-Key");
      if (request.sent && supplied !== null && supplied !== request.key) {
        throw new Error("The Idempotency-Key changed inside one Gemination request");
      }
      // Resolve caller/model headers at the actual HTTP boundary, after OMP's
      // header resolution. A caller can deliberately reuse a key across calls.
      request.key = supplied ?? request.key;
      headers.set("Idempotency-Key", request.key);
      request.sent = true;
      request.response = undefined;
      const response = await transport(input, { ...init, headers, redirect: "error" });
      request.response = {
        status: response.status,
        noReplay: response.headers.get("X-Should-Retry")?.toLowerCase() === "false",
        outcome: response.headers.get("X-Gemination-Idempotency"),
      };
      if (!response.ok) {
        try {
          const problem = (await response.clone().json())?.error;
          if (typeof problem?.code === "string") request.response.code = problem.code;
          if (typeof problem?.message === "string") request.response.message = problem.message;
        } catch {
          // Preserve the original response for OMP's normal HTTP error decoder.
        }
      }
      return response;
    };

    function stopReplay(message, description) {
      const originalStatus = request.response?.status ?? message.errorStatus;
      const originalCode = request.response?.code;
      const original = message.errorMessage ?? request.response?.message ?? "No complete provider reply was received.";
      const diagnostic = [
        originalStatus === undefined ? undefined : "original HTTP " + originalStatus,
        originalCode === undefined ? undefined : "code " + originalCode,
        "Idempotency-Key " + request.key,
      ].filter(Boolean).join("; ");
      // OMP's upper recovery layer can retry quota/concurrency text even at
      // HTTP 409, and can route any hard error to a configured fallback model.
      // An adapter-aborted terminal closes both gates. It does not claim the
      // user canceled: preserve the original diagnostics and state who stopped.
      return {
        ...message,
        stopReason: "aborted",
        errorStatus: originalStatus ?? 409,
        errorId: undefined,
        errorClassificationMessage: undefined,
        errorMessage: description + " (" + diagnostic + ").\n" + original +
          "\nAutomatic regeneration is stopped. Reconcile this key before explicitly starting a new generation.",
      };
    }

    function finishError(message) {
      const response = request.response;
      const uncertain = request.sent && (!response || response.status < 400 || response.outcome === "unknown");
      const failed = uncertain || response?.noReplay
        ? stopReplay(message, uncertain ? "Gemination request outcome needs reconciliation" : "Gemination gateway stopped replay")
        : message;
      output.push({ type: "error", reason: failed.stopReason, error: failed });
      output.end();
    }

    void (async () => {
      try {
        const inner = builtins.streamOpenAICompletions(model, context, {
          ...options,
          // Setting an HTTP attempt budget disables OMP's additional provider
          // error replay. All HTTP attempts below share this invocation's key.
          maxHttpAttempts: options.maxHttpAttempts ?? 6,
          // A saved empty reply cannot improve by replaying its request key.
          acceptEmptyResponse: true,
          fetch: requestFetch,
        });
        for await (const event of inner) {
          if (event.type === "error") {
            finishError(event.error);
            return;
          }
          if (event.type === "done" && options.acceptEmptyResponse !== true &&
              !event.message.content.some(block => block.type === "toolCall" || block.type === "image" ||
                (block.type === "text" && /\S/.test(block.text)))) {
            const failed = stopReplay(event.message, "Gemination returned an empty completed reply");
            output.push({ type: "error", reason: failed.stopReason, error: failed });
            output.end();
            return;
          }
          output.push(event);
        }
        if (!output.done) {
          const final = await inner.result();
          if (final.stopReason === "error" || final.stopReason === "aborted") finishError(final);
          else output.end(final);
        } else output.end();
      } catch (error) {
        if (!request.sent) {
          output.fail(error);
          return;
        }
        finishError({
          role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "error", errorMessage: error instanceof Error ? error.message : String(error),
          timestamp: Date.now(),
        });
      }
    })();
    return output;
  };
}
`;
