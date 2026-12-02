package main

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/remorser58/gemination/providers/gemini-web2api-go/browser/internal/app"
)

// modelID is the model that sends with the web mode the account's picker shows.
// Each mode the picker listed in the latest reply is modelID-<slug of its label>.
const modelID = "gemini-web"

// geminiErrorReplies are the sentences Gemini Web shows in place of an answer
// when it fails a turn. A reply that is exactly one of them carries no tool
// call, so the client can send the same request again.
var geminiErrorReplies = map[string]bool{
	"I encountered an error doing what you asked. Could you try again?": true,
	"Sorry, something went wrong. Please try your request again.":       true,
}

type gateway struct {
	keyDigest [sha256.Size]byte
	driver    browserDriver
	policy    trafficPolicy
	now       func() time.Time
	sorryPath string
	active    chan struct{}
	// The fields below belong to the request that holds active.
	errorReplies       int // consecutive turns Gemini ended with an error sentence
	lastErrorReply     time.Time
	errorCooldownUntil time.Time
	sorryUntil         time.Time
	lastSendStart      time.Time
	// webModels are the modes the picker listed in the latest reply that listed any.
	webModelsMu sync.Mutex
	webModels   []listedModel
}

type listedModel struct {
	id   string
	mode webMode
}

func newGateway(apiKey string, driver browserDriver, policy trafficPolicy, now func() time.Time) *gateway {
	return &gateway{
		keyDigest: sha256.Sum256([]byte(apiKey)), driver: driver, policy: policy, now: now,
		sorryPath: googleCooldownPath(policy.stateDir),
		active:    make(chan struct{}, 1),
	}
}

func (g *gateway) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})
	mux.HandleFunc("GET /v1/models", g.authenticated(g.listModels))
	mux.HandleFunc("POST /v1/chat/completions", g.authenticated(g.complete))
	return mux
}

func (g *gateway) authenticated(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !g.authorized(r) {
			w.Header().Set("WWW-Authenticate", "Bearer")
			writeAPIError(w, &apiError{http.StatusUnauthorized, "authentication_error", "invalid_api_key", "A valid Bearer API key is required."})
			return
		}
		next(w, r)
	}
}

func (g *gateway) authorized(r *http.Request) bool {
	headers := r.Header.Values("Authorization")
	if len(headers) != 1 {
		return false
	}
	scheme, token, found := strings.Cut(headers[0], " ")
	if !found || !strings.EqualFold(scheme, "Bearer") || token == "" {
		return false
	}
	digest := sha256.Sum256([]byte(token))
	return subtle.ConstantTimeCompare(digest[:], g.keyDigest[:]) == 1
}

func (g *gateway) listModels(w http.ResponseWriter, _ *http.Request) {
	g.webModelsMu.Lock()
	ids := []string{modelID}
	for _, model := range g.webModels {
		ids = append(ids, model.id)
	}
	g.webModelsMu.Unlock()
	data := make([]map[string]any, len(ids))
	for i, id := range ids {
		data[i] = map[string]any{
			"id": id, "object": "model", "created": 0, "owned_by": "gemination",
			"max_model_len": 16384, "max_output_tokens": 4096, "reasoning": false,
			"input_modalities": []string{"text"}, "output_modalities": []string{"text"},
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"object": "list", "data": data})
}

// webModel finds the web mode a model ID names. The plain model names none.
// It reports false for an ID no reply listed.
func (g *gateway) webModel(id string) (*webMode, bool) {
	if id == modelID {
		return nil, true
	}
	g.webModelsMu.Lock()
	defer g.webModelsMu.Unlock()
	for _, model := range g.webModels {
		if model.id == id {
			mode := model.mode
			return &mode, true
		}
	}
	return nil, false
}

// rememberWebModels lists the modes a reply listed, replacing earlier ones. A
// label without a slug of its own names no model, so a request can never reach
// a mode it did not name.
func (g *gateway) rememberWebModels(modes []webMode) {
	slugs := make(map[string]int, len(modes))
	for _, mode := range modes {
		slugs[webModelSlug(mode.Label)]++
	}
	listed := make([]listedModel, 0, len(modes))
	for _, mode := range modes {
		if slug := webModelSlug(mode.Label); slug != "" && slugs[slug] == 1 {
			listed = append(listed, listedModel{id: modelID + "-" + slug, mode: mode})
		}
	}
	g.webModelsMu.Lock()
	g.webModels = listed
	g.webModelsMu.Unlock()
}

// webModelSlug lowercases the ASCII letters and digits of label and joins
// their runs with hyphens.
func webModelSlug(label string) string {
	var slug strings.Builder
	gap := false
	for _, r := range strings.ToLower(label) {
		if (r < 'a' || r > 'z') && (r < '0' || r > '9') {
			gap = true
			continue
		}
		if gap && slug.Len() > 0 {
			slug.WriteByte('-')
		}
		gap = false
		slug.WriteRune(r)
	}
	return slug.String()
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
	select {
	case g.active <- struct{}{}:
		defer func() { <-g.active }()
	default:
		refuseRetry(w, 0)
		writeAPIError(w, &apiError{http.StatusTooManyRequests, "rate_limit_error", "browser_busy", "The browser is processing another request."})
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
	g.lastSendStart = g.now()

	ctx, cancel := context.WithTimeout(r.Context(), browserTimeout)
	defer cancel()
	// A request sent again after an error turn may not be resent in a new chat,
	// so with the default limit one client request reaches Gemini at most twice.
	// Without listed modes the page lists the picker's; a web mode needs them listed.
	g.webModelsMu.Lock()
	listModels := len(g.webModels) == 0
	g.webModelsMu.Unlock()
	reply, err := g.driver.run(ctx, driverInput{Prompt: request.prompt, AllowResend: g.errorReplies == 0, WebModel: webModel, ListModels: listModels})
	if errors.Is(err, errDriverSorry) {
		refuseRetry(w, g.recordGoogleSorry())
		writeAPIError(w, googleSorryCooldown)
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
	text, calls, valid := request.tools.parseReply(reply.text)
	if valid && len(calls) == 0 && geminiErrorReplies[strings.TrimSpace(text)] {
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
	if !valid {
		refuseRetry(w, 0)
		writeAPIError(w, &apiError{http.StatusBadGateway, "upstream_error", "invalid_browser_tool_reply", "Browser reply did not satisfy the requested tool policy."})
		return
	}
	writeCompletion(w, request.stream, request.model, completionMessage{Role: "assistant", Content: text, ToolCalls: calls})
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

type completionMessage struct {
	Role      string
	Content   string
	ToolCalls []app.ToolCall
}

func writeCompletion(w http.ResponseWriter, stream bool, model string, message completionMessage) {
	id, created := app.NewCompletionID(), time.Now().Unix()
	finishReason := "stop"
	if len(message.ToolCalls) > 0 {
		finishReason = "tool_calls"
	}
	if stream {
		sse := app.NewSSEWriter(w, id, created, model)
		sse.SendContent(message.Content)
		if len(message.ToolCalls) > 0 {
			sse.SendToolCalls(message.ToolCalls)
		}
		sse.Finish(finishReason, nil)
		return
	}
	responseMessage := map[string]any{"role": message.Role, "content": nil}
	if message.Content != "" {
		responseMessage["content"] = message.Content
	}
	if len(message.ToolCalls) > 0 {
		responseMessage["tool_calls"] = message.ToolCalls
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"id": id, "object": "chat.completion", "created": created, "model": model,
		"choices": []map[string]any{{"index": 0, "message": responseMessage, "finish_reason": finishReason}},
	})
}

type apiError struct {
	status  int
	kind    string
	code    string
	message string
}

func invalidRequest(message string) *apiError {
	return &apiError{http.StatusBadRequest, "invalid_request_error", "invalid_request", message}
}

var modelNotFound = &apiError{http.StatusNotFound, "invalid_request_error", "model_not_found", "The requested model is unavailable."}

func browserError(err error) *apiError {
	switch {
	case errors.Is(err, errDriverModelMismatch):
		return &apiError{http.StatusUnprocessableEntity, "upstream_error", "web_model_mismatch", "The selected Gemini web model does not match the requested model."}
	case errors.Is(err, context.DeadlineExceeded):
		return &apiError{http.StatusGatewayTimeout, "upstream_error", "browser_timeout", "The browser request timed out."}
	case errors.Is(err, context.Canceled):
		return &apiError{http.StatusServiceUnavailable, "upstream_error", "browser_canceled", "The browser request was canceled."}
	default:
		return &apiError{http.StatusBadGateway, "upstream_error", "browser_failed", "The browser driver did not return a valid reply."}
	}
}

func writeAPIError(w http.ResponseWriter, problem *apiError) {
	writeJSON(w, problem.status, map[string]any{"error": map[string]string{
		"type": problem.kind, "code": problem.code, "message": problem.message,
	}})
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(body); err != nil {
		slog.Debug("HTTP response write failed")
	}
}
