package main

import (
	"context"
	"crypto/sha256"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

// geminiErrorReplies are the sentences Gemini Web shows in place of an answer
// when it fails a turn. A reply that is exactly one of them carries no tool
// call, so the client can send the same request again.
var geminiErrorReplies = map[string]bool{
	"I encountered an error doing what you asked. Could you try again?": true,
	"Sorry, something went wrong. Please try your request again.":       true,
}

type gateway struct {
	keyDigest         [sha256.Size]byte
	driver            browserDriver
	policy            trafficPolicy
	limits            modelLimits
	maxPromptBytes    int
	compactionEnabled bool
	now               func() time.Time
	sorryPath         string
	continuationPath  string
	active            chan struct{}
	// The fields below belong to the request that holds active.
	receipts           continuationCache
	errorReplies       int // consecutive turns Gemini ended with an error sentence
	lastErrorReply     time.Time
	errorCooldownUntil time.Time
	sorryUntil         time.Time
	lastSendStart      time.Time
	// webModels are the modes the picker listed in the latest reply that listed any.
	webModelsMu sync.Mutex
	webModels   []listedModel
}

func newGateway(apiKey string, driver browserDriver, settings gatewaySettings, now func() time.Time) *gateway {
	contPath := continuationStorePath(settings.traffic.stateDir, driver.accountLock)
	return &gateway{
		keyDigest:         sha256.Sum256([]byte(apiKey)),
		driver:            driver,
		policy:            settings.traffic,
		limits:            settings.limits,
		maxPromptBytes:    settings.maxPromptBytes,
		compactionEnabled: settings.compactionEnabled,
		now:               now,
		sorryPath:         googleCooldownPath(settings.traffic.stateDir),
		continuationPath:  contPath,
		receipts:          loadContinuationCache(contPath, now()),
		active:            make(chan struct{}, 1),
	}
}

func (g *gateway) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, _ *http.Request) {
		mode := "off"
		if g.compactionEnabled {
			mode = "auto"
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"status":             "ok",
			"context_window":     g.limits.contextWindow,
			"max_output_tokens":  g.limits.outputTokens,
			"max_prompt_bytes":   g.maxPromptBytes,
			"context_compaction": mode,
		})
	})
	mux.HandleFunc("GET /v1/models", g.authenticated(g.listModels))
	mux.HandleFunc("POST /v1/chat/completions", g.authenticated(g.complete))
	return mux
}

func (g *gateway) fitPrompt(request submission, rawPrompt string, receipt *continuationReceipt) (string, compactionResult, *apiError) {
	if len(rawPrompt) <= g.maxPromptBytes {
		return rawPrompt, compactionResult{}, nil
	}
	if receipt == nil && g.compactionEnabled {
		if compacted, ok := compactSubmission(request, g.maxPromptBytes); ok {
			return compacted.prompt, compacted, nil
		}
	}
	return "", compactionResult{}, promptTooLongError(g.maxPromptBytes)
}

func (g *gateway) complete(w http.ResponseWriter, r *http.Request) {
	request, problem := readSubmission(w, r)
	if problem != nil {
		writeAPIError(w, problem)
		return
	}
	webModel, listed := g.webModel(request.model)
	if !listed {
		writeAPIError(w, modelNotFound)
		return
	}
	choice, problem := chooseWebModel(webModel, request.effort)
	if problem != nil {
		writeAPIError(w, problem)
		return
	}
	select {
	case g.active <- struct{}{}:
		defer func() { <-g.active }()
	default:
		refuseRetry(w, 0)
		writeAPIError(w, browserBusy)
		return
	}
	selected, receipt := request.selectPrompt(g.receipts, choice, g.now())
	prompt, compacted, problem := g.fitPrompt(request, selected, receipt)
	if problem != nil {
		writeAPIError(w, problem)
		return
	}
	if g.refuseDuringCooldown(w) {
		return
	}
	// The client may send the request again after Gemini ended a turn with an
	// error sentence; space that send out.
	if g.errorReplies > 0 && !g.holdUntil(w, r, g.lastErrorReply.Add(g.policy.retryDelay)) {
		return
	}
	// The slot's sends start at least the minimum interval apart.
	if !g.holdUntil(w, r, g.lastSendStart.Add(g.policy.minInterval)) {
		return
	}

	lease, err := g.driver.acquireAccount()
	if err != nil {
		refuseRetry(w, 0)
		writeAPIError(w, browserError(err))
		return
	}
	defer lease.Close()
	var continuation *browserContinuation
	if receipt != nil {
		if g.now().Before(receipt.expires) {
			continuation = &receipt.browserContinuation
		} else {
			// The spacing wait can outlive the receipt.
			receipt = nil
			compacted = compactionResult{}
			prompt, compacted, problem = g.fitPrompt(request, request.prompt, nil)
			if problem != nil {
				writeAPIError(w, problem)
				return
			}
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), browserTimeout)
	defer cancel()
	// A request sent again after an error turn may not be resent in a new chat,
	// so with the default limit one client request reaches Gemini at most twice.
	// Without listed modes the page lists the picker's; a web mode needs them listed.
	g.webModelsMu.Lock()
	listModels := len(g.webModels) == 0
	g.webModelsMu.Unlock()
	reply, err := g.driver.run(ctx, driverInput{
		Prompt:              prompt,
		TurnNonce:           request.tools.nonce,
		IncludeConversation: request.trackConversation,
		Continuation:        continuation,
		AllowResend:         continuation == nil && g.errorReplies == 0,
		MinSendIntervalMS:   (min(g.policy.minInterval, browserTimeout) + time.Millisecond - 1).Milliseconds(),
		CooldownPath:        g.sorryPath,
		WebModel:            choice,
		ListModels:          listModels,
	}, lease)
	if continuation != nil && g.receipts.consume(receipt.key) {
		// Even a failed send may have advanced the native conversation.
		saveContinuationCache(g.continuationPath, g.receipts, g.now())
	}
	// A failed driver may have sent before losing the reply. Keep the full
	// interval from its exit when it cannot report a verified send.
	g.lastSendStart = g.now().Add(-reply.lastSendAge)
	if g.refuseAfterBrowserCooldown(w, err) {
		return
	}
	if errors.Is(err, errDriverModelMismatch) {
		// The picker no longer lists the modes as they were; none is offered
		// until a reply lists them again.
		g.rememberWebModels(nil)
	}
	if err != nil {
		refuseRetry(w, 0)
		writeAPIError(w, browserError(err))
		return
	}
	if reply.models != nil {
		g.rememberWebModels(reply.models)
	}
	if geminiErrorReplies[strings.TrimSpace(reply.text)] {
		g.errorReplies++
		g.lastErrorReply = g.now()
		// A prompt the driver already resent may not be sent a third time.
		final := reply.sends > 1
		// Only the first error turns may be sent again; the last one starts the cooldown.
		if g.errorReplies >= g.policy.limit {
			g.errorReplies = 0
			g.errorCooldownUntil = g.lastErrorReply.Add(g.policy.cooldown)
			final = true
		}
		if final {
			refuseRetry(w, 0)
		}
		writeAPIError(w, &apiError{http.StatusBadGateway, "upstream_error", "gemini_error_reply", "Gemini Web answered with its own error message. Send the request again."})
		return
	}
	// Gemini answered, so earlier error turns are no longer consecutive.
	g.errorReplies = 0
	parsed, valid := request.tools.parseReply(reply.text)
	if !valid {
		refuseRetry(w, 0)
		writeAPIError(w, &apiError{http.StatusBadGateway, "upstream_error", "invalid_browser_tool_reply", "Browser reply did not satisfy the requested tool policy."})
		return
	}
	// A rejection note exists only in the public transcript. Replay that transcript
	// on the next request so Gemini sees which calls did not run.
	if !parsed.hasRejectionNote {
		issued := requestMessage{Role: "assistant", Content: parsed.text, ToolCalls: parsed.calls}
		replyHash := sha256.Sum256([]byte(reply.text))
		if request.rememberTurn(&g.receipts, choice, issued, reply.conversation, replyHash, g.now()) {
			saveContinuationCache(g.continuationPath, g.receipts, g.now())
		}
	}
	if continuation != nil {
		w.Header().Set("X-Gemination-Continuation", "hit")
	} else {
		w.Header().Set("X-Gemination-Continuation", "new")
	}
	if compacted.compactedTurns > 0 {
		w.Header().Set("X-Gemination-Compacted-Turns", strconv.Itoa(compacted.compactedTurns))
	}
	msg := completionMessage{Role: "assistant", Content: parsed.text, ToolCalls: parsed.calls}
	usage := estimateCompletionUsage(prompt, msg)
	writeCompletion(w, request.stream, request.includeUsage, request.model, msg, usage)
}

var googleSorryCooldown = &apiError{http.StatusTooManyRequests, "rate_limit_error", "google_sorry_cooldown", "Google reported unusual traffic from this network; no account sends until the cooldown ends."}

// refuseDuringCooldown answers 429 without reaching Gemini while the network
// or the account cools down.
func (g *gateway) refuseDuringCooldown(w http.ResponseWriter) bool {
	if wait := g.googleCooldown(); wait > 0 {
		refuseRetry(w, wait)
		writeAPIError(w, googleSorryCooldown)
		return true
	}
	if wait := g.errorCooldownUntil.Sub(g.now()); wait > 0 {
		refuseRetry(w, wait)
		writeAPIError(w, &apiError{http.StatusTooManyRequests, "rate_limit_error", "gemini_error_cooldown", "Gemini ended consecutive turns with an error message; the account is cooling down."})
		return true
	}
	return false
}

// holdUntil keeps the request from Gemini until the time until. It reports
// false when the client went away or a cooldown began meanwhile, because
// another gateway on this machine may have met Google's page.
func (g *gateway) holdUntil(w http.ResponseWriter, r *http.Request, until time.Time) bool {
	wait := until.Sub(g.now())
	if wait <= 0 {
		return true
	}
	select {
	case <-time.After(wait):
	case <-r.Context().Done():
		return false
	}
	return !g.refuseDuringCooldown(w)
}
