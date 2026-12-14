package main

import (
	"context"
	"crypto/sha256"
	"net/http"
	"strconv"
	"sync"
	"time"
)

const poolAccountHeader = "X-Gemination-Account"

type poolAccount struct {
	id            string
	gateway       *gateway
	egress        string
	lastOutcome   string
	lastErrorCode string
}

// Concurrent turns on the same account can finish in either order.
// Only the attempt that created a spacing reservation may roll it back.
type poolReservation struct {
	index            int
	priorEgressUntil time.Time
	generation       uint64
}

type gatewayPool struct {
	control                *gateway
	id                     string
	accounts               []poolAccount
	maxConcurrentPerEgress int
	mu                     sync.Mutex
	next                   int
	egressActive           map[string]int
	egressNext             map[string]time.Time
	egressCooldown         map[string]time.Time
	egressGeneration       map[string]uint64
}

func newGatewayPool(apiKey string, config poolConfig, settings gatewaySettings, now func() time.Time) *gatewayPool {
	p := &gatewayPool{
		id: config.id, maxConcurrentPerEgress: config.maxConcurrentPerEgress,
		egressActive: make(map[string]int), egressNext: make(map[string]time.Time), egressCooldown: make(map[string]time.Time),
		egressGeneration: make(map[string]uint64),
	}
	// Pool responses are buffered to keep account failover strictly before any
	// externally visible response. The keyed path also commits before delivery.
	settings.streamKeepalive = 0
	for _, account := range config.accounts {
		p.accounts = append(p.accounts, poolAccount{id: account.id, gateway: newGateway(apiKey, account.driver, settings, now), egress: account.driver.egress})
	}
	p.control = newGateway(apiKey, browserDriver{}, settings, now)
	for i := range p.accounts {
		p.accounts[i].gateway.memory = p.control.memory
	}
	p.control.requests = newRequestJournal(settings.traffic.stateDir, "pool/v1/"+config.id, sha256.Sum256([]byte(apiKey)))
	p.control.requests.parallel = true
	return p
}

func (p *gatewayPool) handler() http.Handler {
	mux := http.NewServeMux()
	mux.Handle("GET /{$}", p.control.handler())
	mux.HandleFunc("GET /v1/models", p.control.authenticated(p.listModels))
	mux.HandleFunc("GET /v1/models/{id}", p.control.authenticated(p.getModel))
	mux.HandleFunc("GET /v1/capabilities", p.control.authenticated(p.capabilities))
	mux.HandleFunc("GET /v1/pool", p.control.authenticated(p.status))
	mux.HandleFunc("POST /v1/chat/completions", p.control.authenticated(p.completion))
	mux.HandleFunc("POST /v1/responses", p.control.authenticated(p.idempotentProtocolCompletion(responsesResponder{}, readResponsesSubmission)))
	mux.HandleFunc("POST /v1/messages", p.control.authenticatedAnthropic(p.idempotentProtocolCompletion(anthropicResponder{}, readAnthropicSubmission)))
	mux.HandleFunc("POST /v1/messages/count_tokens", p.control.authenticatedAnthropic(p.anthropicCountTokens))
	mux.HandleFunc("GET /v1beta/models", p.control.authenticatedGemini(p.listGeminiModels))
	mux.HandleFunc("GET /v1beta/models/{id}", p.control.authenticatedGemini(p.getGeminiModel))
	mux.HandleFunc("POST /v1beta/models/{tail...}", p.control.authenticatedGemini(p.handleGeminiTail))
	mux.HandleFunc("GET /v1beta1/models", p.control.authenticatedGemini(p.listGeminiModels))
	mux.HandleFunc("GET /v1beta1/models/{id}", p.control.authenticatedGemini(p.getGeminiModel))
	mux.HandleFunc("POST /v1beta1/models/{tail...}", p.control.authenticatedGemini(p.handleGeminiTail))
	mux.HandleFunc("POST /v1beta1/projects/{project}/locations/{location}/publishers/google/models/{tail...}", p.control.authenticatedGemini(p.handleGeminiTail))
	mux.HandleFunc("POST /v1/projects/{project}/locations/{location}/publishers/google/models/{tail...}", p.control.authenticatedGemini(p.handleGeminiTail))
	p.control.registerMemoryRoutes(mux)
	p.control.registerSessionReads(mux, p.listModels, p.getModel, p.capabilities)
	mux.HandleFunc("POST /v1/sessions/{session}/chat/completions", p.control.authenticated(func(w http.ResponseWriter, r *http.Request) {
		pins := r.Header.Values(poolAccountHeader)
		if len(pins) > 1 || (len(pins) == 1 && !poolIDPattern.MatchString(pins[0])) {
			writeAPIError(w, invalidRequest("Invalid account pin."))
			return
		}
		pin := r.Header.Get(poolAccountHeader)
		p.control.managedCompletion(w, r, func(w http.ResponseWriter, r *http.Request) { p.complete(w, r, pin) }, pin)
	}))
	return mux
}

func (p *gatewayPool) completion(w http.ResponseWriter, r *http.Request) {
	p.idempotentProtocolCompletion(openAIChatResponder{}, readSubmission)(w, r)
}

func (p *gatewayPool) idempotentProtocolCompletion(
	responder protocolResponder,
	parse func(http.ResponseWriter, *http.Request) (submission, *apiError),
) http.HandlerFunc {
	if responder == nil {
		responder = openAIChatResponder{}
	}
	return func(w http.ResponseWriter, r *http.Request) {
		pins := r.Header.Values(poolAccountHeader)
		if len(pins) > 1 || (len(pins) == 1 && !poolIDPattern.MatchString(pins[0])) {
			responder.writeError(w, invalidRequest("X-Gemination-Account must be one valid account ID."))
			return
		}
		pin := r.Header.Get(poolAccountHeader)
		// Existence is checked only for a new dispatch: a completed request must
		// still replay if its selected account has since been removed.
		p.control.withProtocolIdempotency(w, r, responder, func(w http.ResponseWriter, r *http.Request) {
			p.completeWith(w, r, pin, responder, parse)
		}, pin)
	}
}

func (p *gatewayPool) complete(w http.ResponseWriter, r *http.Request, pin string) {
	p.completeWith(w, r, pin, openAIChatResponder{}, readSubmission)
}

func (p *gatewayPool) completeWith(
	w http.ResponseWriter,
	r *http.Request,
	pin string,
	responder protocolResponder,
	parse func(http.ResponseWriter, *http.Request) (submission, *apiError),
) {
	if responder == nil {
		responder = openAIChatResponder{}
	}
	request, problem := parse(w, r)
	if problem != nil {
		responder.writeError(w, problem)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), p.control.browserTimeout+driverGracePeriod)
	defer cancel()
	r = r.WithContext(ctx)

	// Preserve the keyed writer itself; wrapping it would hide the dispatch
	// hooks used immediately adjacent to the browser invocation. Unkeyed pool
	// requests get their own buffered dispatch recorder with no journal callback.
	capture, keyed := w.(*journalResponseWriter)
	if !keyed {
		capture = &journalResponseWriter{headers: make(http.Header), responder: responder}
	}
	attempted := make(map[int]bool, len(p.accounts))
	for len(attempted) < len(p.accounts) {
		if ctx.Err() != nil {
			resetPoolResponse(capture)
			refuseRetry(capture, 0)
			writeAPIError(capture, browserError(ctx.Err()))
			break
		}
		slot, wait, problem := p.reserve(request, pin, attempted)
		if problem != nil {
			resetPoolResponse(capture)
			refuseRetry(capture, wait)
			writeAPIError(capture, problem)
			break
		}
		attempted[slot.index] = true
		resetPoolResponse(capture)
		capture.Header().Set(poolAccountHeader, p.accounts[slot.index].id)
		capture.beforeDispatch = func() error { return p.startAccount(slot) }
		p.accounts[slot.index].gateway.completeRequest(capture, r, request, true)
		p.release(slot, capture)
		if capture.prepareFailed || (capture.dispatched && !capture.notSent) || ctx.Err() != nil {
			// Observed errors and uncertain sends are terminal for this request.
			// HTTP status alone never authorizes another account.
			break
		}
		if pin != "" {
			break
		}
	}
	if capture.dispatched && !capture.notSent {
		capture.Header().Set("X-Should-Retry", "false")
		if !capture.observed {
			capture.Header().Set("X-Gemination-Dispatch", "unknown")
		}
	}
	if !keyed {
		if capture.overflow {
			refuseRetry(w, 0)
			responder.writeError(w, &apiError{http.StatusServiceUnavailable, "upstream_error", "pool_response_too_large", "The response exceeded the delivery limit. The dispatch was not repeated."})
			return
		}
		capture.snapshot().writeTo(w)
	}
}

func resetPoolResponse(w *journalResponseWriter) {
	// Keep dispatch knowledge across proven no-send attempts. A pending marker
	// is cleared by the journal owner if all attempts prove that nothing sent.
	w.headers = make(http.Header)
	w.status = 0
	w.body.Reset()
	w.overflow = false
	w.errorCode = ""
}

var poolUnavailable = &apiError{http.StatusServiceUnavailable, "capacity_error", "pool_unavailable", "No eligible account has an available slot. Retry after the indicated delay."}
var poolCooling = &apiError{http.StatusTooManyRequests, "rate_limit_error", "pool_cooldown", "Eligible accounts or their egress are cooling down."}

// An active slot controls capacity, not exclusive access to account state.
// The pool always takes p.mu before g.stateMu and releases both before I/O
// with the browser. Only the selected account keeps its slot.
func (p *gatewayPool) reserve(request submission, pin string, attempted map[int]bool) (*poolReservation, time.Duration, *apiError) {
	p.mu.Lock()
	defer p.mu.Unlock()
	best := -1
	pinFound, modelFound, busy := pin == "", false, false
	var shortest time.Duration
	var choiceProblem *apiError
	for offset := range len(p.accounts) {
		index := (p.next + offset) % len(p.accounts)
		account := &p.accounts[index]
		if pin != "" && account.id != pin {
			continue
		}
		pinFound = true
		mode, _, listed := account.gateway.webModelForSubmission(request)
		if !listed {
			continue
		}
		modelFound = true
		choice, problem := chooseWebModelForSubmission(mode, request)
		if problem != nil {
			choiceProblem = problem
			continue
		}
		if attempted[index] {
			continue
		}
		g := account.gateway
		select {
		case g.active <- struct{}{}:
		default:
			busy = true
			continue
		}
		_, wait := p.accountWait(account)
		if wait > 0 {
			if shortest == 0 || wait < shortest {
				shortest = wait
			}
			<-g.active
			continue
		}
		if p.egressActive[account.egress] >= p.maxConcurrentPerEgress {
			busy = true
			<-g.active
			continue
		}
		receipt := account.hasReceipt(request, choice)
		if best < 0 || receipt {
			if best >= 0 {
				<-p.accounts[best].gateway.active
			}
			best = index
			if receipt {
				break
			}
		} else {
			<-g.active
		}
	}
	if best >= 0 {
		p.egressActive[p.accounts[best].egress]++
		p.next = (best + 1) % len(p.accounts)
		return &poolReservation{index: best}, 0, nil
	}
	if !pinFound {
		return nil, 0, &apiError{http.StatusNotFound, "invalid_request_error", "pool_account_not_found", "The requested pool account is not configured."}
	}
	if !modelFound {
		return nil, 0, modelNotFound
	}
	if choiceProblem != nil && shortest == 0 && !busy && len(attempted) == 0 {
		return nil, 0, choiceProblem
	}
	if shortest > 0 && !busy {
		return nil, shortest, poolCooling
	}
	return nil, time.Second, poolUnavailable
}

func (account *poolAccount) hasReceipt(request submission, choice *webModeChoice) bool {
	g := account.gateway
	g.stateMu.Lock()
	defer g.stateMu.Unlock()
	now := g.now()
	cache := g.receipts
	if g.continuationPath != "" {
		cache = loadContinuationCache(g.continuationPath, now)
	}
	_, receipt := request.selectPrompt(cache, choice, now)
	return receipt != nil
}

// The caller owns p.mu.
func (p *gatewayPool) accountWait(account *poolAccount) (time.Duration, time.Duration) {
	g := account.gateway
	g.stateMu.Lock()
	defer g.stateMu.Unlock()
	now := g.now()
	cooldown := max(g.googleCooldown(), g.errorCooldownUntil.Sub(now), p.egressCooldown[account.egress].Sub(now), time.Duration(0))
	wait := max(cooldown, g.lastSendStart.Add(g.policy.minInterval).Sub(now), p.egressNext[account.egress].Sub(now))
	if g.errorReplies > 0 {
		wait = max(wait, g.lastErrorReply.Add(g.policy.retryDelay).Sub(now))
	}
	return cooldown, wait
}

func (p *gatewayPool) release(slot *poolReservation, result *journalResponseWriter) {
	p.mu.Lock()
	defer p.mu.Unlock()
	account := &p.accounts[slot.index]
	g := account.gateway
	g.stateMu.Lock()
	defer g.stateMu.Unlock()
	account.lastErrorCode = ""
	if _, known := poolErrorActions[result.errorCode]; known {
		account.lastErrorCode = result.errorCode
	}
	if result.dispatched && !result.notSent {
		p.egressNext[account.egress] = g.now().Add(g.policy.minInterval)
		p.egressGeneration[account.egress]++
	} else if slot.generation != 0 && p.egressGeneration[account.egress] == slot.generation {
		// Timestamps can coincide across concurrent completions. A unique
		// generation proves this attempt still owns the spacing reservation.
		p.egressNext[account.egress] = slot.priorEgressUntil
		p.egressGeneration[account.egress]++
	}
	if result.errorCode == "browser_login_required" {
		// This request remains unknown. Later new requests should not keep
		// selecting the member that requires manual sign-in.
		until := g.now().Add(g.policy.cooldown)
		if until.After(g.errorCooldownUntil) {
			g.errorCooldownUntil = until
		}
	}
	switch {
	case result.notSent:
		account.lastOutcome = "proven_no_send"
	case result.dispatched && !result.observed:
		account.lastOutcome = "outcome_unknown"
	case result.observed && result.status >= http.StatusBadRequest:
		account.lastOutcome = "observed_error"
	case result.observed:
		account.lastOutcome = "completed"
	default:
		account.lastOutcome = "not_sent"
	}
	if g.sorryUntil.After(p.egressCooldown[account.egress]) {
		p.egressCooldown[account.egress] = g.sorryUntil
	}
	p.egressActive[account.egress]--
	<-g.active
}

type poolDispatchWait struct{ wait time.Duration }

func (e *poolDispatchWait) Error() string { return "pool egress is not ready" }

func (p *gatewayPool) startAccount(slot *poolReservation) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	account := &p.accounts[slot.index]
	g := account.gateway
	_, wait := p.accountWait(account)
	if wait > 0 {
		return &poolDispatchWait{wait: wait}
	}
	slot.priorEgressUntil = p.egressNext[account.egress]
	p.egressGeneration[account.egress]++
	slot.generation = p.egressGeneration[account.egress]
	p.egressNext[account.egress] = g.now().Add(g.policy.minInterval)
	return nil
}

// Only gateway-owned error codes and fixed action enums reach status.
var poolErrorActions = map[string]string{
	"browser_launch_failed":         "check_browser",
	"browser_profile_refused":       "check_profile",
	"browser_login_required":        "sign_in",
	"conversation_mismatch":         "inspect_last_turn",
	"aside_scripts_blocked":         "enable_page_scripts",
	"web_model_mismatch":            "refresh_models",
	"browser_timeout":               "inspect_last_turn",
	"browser_canceled":              "inspect_last_turn",
	"browser_failed":                "inspect_last_turn",
	"google_sorry_cooldown":         "wait",
	"gemini_error_cooldown":         "wait",
	"gemini_error_reply":            "wait",
	"browser_busy":                  "wait",
	"invalid_browser_tool_reply":    "inspect_model_reply",
	"invalid_browser_json_reply":    "inspect_model_reply",
	"idempotency_store_unavailable": "check_journal",
}

func (p *gatewayPool) status(w http.ResponseWriter, _ *http.Request) {
	p.mu.Lock()
	accounts := make([]map[string]any, 0, len(p.accounts))
	groups := make(map[string]string)
	for _, account := range p.accounts {
		group := "direct"
		if account.egress != "" && account.egress != "direct" {
			group = groups[account.egress]
			if group == "" {
				group = "proxy-" + strconv.Itoa(len(groups)+1)
				groups[account.egress] = group
			}
		}
		item := map[string]any{"id": account.id, "egress": group, "busy": true, "state": "busy", "available": false, "retry_after_seconds": int64(1), "action": "wait"}
		if account.lastOutcome != "" {
			item["last_outcome"] = account.lastOutcome
		}
		g := account.gateway
		inFlight := len(g.active)
		item["in_flight"] = inFlight
		item["max_concurrent_per_account"] = cap(g.active)
		if inFlight < cap(g.active) {
			cooldown, wait := p.accountWait(&account)
			item["busy"] = false
			item["state"] = "ready"
			item["action"] = "none"
			item["cooldown_seconds"] = int64((cooldown + time.Second - 1) / time.Second)
			item["egress_busy"] = p.egressActive[account.egress] >= p.maxConcurrentPerEgress
			item["available"] = wait <= 0 && p.egressActive[account.egress] < p.maxConcurrentPerEgress
			item["retry_after_seconds"] = int64((wait + time.Second - 1) / time.Second)
			if cooldown > 0 {
				item["state"] = "cooldown"
				item["action"] = "wait"
			} else if p.egressActive[account.egress] >= p.maxConcurrentPerEgress {
				item["state"] = "egress_busy"
				item["action"] = "wait"
				item["retry_after_seconds"] = int64(1)
			} else if wait > 0 {
				item["state"] = "waiting_interval"
				item["action"] = "wait"
			}
		}
		if account.lastErrorCode != "" {
			item["last_error_code"] = account.lastErrorCode
			item["action"] = poolErrorActions[account.lastErrorCode]
		}
		accounts = append(accounts, item)
	}
	p.mu.Unlock()
	writeJSON(w, http.StatusOK, map[string]any{"object": "gemination.pool", "id": p.id,
		"max_concurrent_per_egress": p.maxConcurrentPerEgress, "accounts": accounts})
}

func (p *gatewayPool) modelUnion() []listedModel {
	models := []listedModel{{id: modelID}}
	seen := map[string]int{modelID: 0}
	// Avoid copying outcome fields that release may update concurrently.
	for i := range p.accounts {
		g := p.accounts[i].gateway
		g.webModelsMu.Lock()
		for _, model := range g.webModels {
			if index, exists := seen[model.id]; exists {
				if model.mode.supportsReasoning() && !models[index].mode.supportsReasoning() {
					models[index] = model
				}
			} else {
				seen[model.id] = len(models)
				models = append(models, model)
			}
		}
		g.webModelsMu.Unlock()
	}
	return models
}

func (p *gatewayPool) listModels(w http.ResponseWriter, _ *http.Request) {
	data := make([]map[string]any, 0)
	for _, model := range p.modelUnion() {
		data = append(data, p.control.modelMetadata(model))
	}
	writeJSON(w, http.StatusOK, map[string]any{"object": "list", "data": data})
}

func (p *gatewayPool) getModel(w http.ResponseWriter, r *http.Request) {
	for _, model := range p.modelUnion() {
		if model.id == r.PathValue("id") {
			writeJSON(w, http.StatusOK, p.control.modelMetadata(model))
			return
		}
	}
	writeAPIError(w, modelNotFound)
}

func (p *gatewayPool) capabilities(w http.ResponseWriter, _ *http.Request) {
	data := p.control.capabilityData()
	data["pooling"] = map[string]any{"enabled": true, "id": p.id, "max_accounts": maxPoolAccounts,
		"max_concurrent_per_account": cap(p.control.active),
		"max_concurrent_per_egress":  p.maxConcurrentPerEgress, "selection": "receipt_affinity_then_round_robin",
		"account_header": poolAccountHeader, "failover": "proven_no_send_only", "queue": false}
	data["idempotency"].(map[string]any)["scope"] = []string{"api_key", "pool"}
	data["idempotency"].(map[string]any)["account_pin_in_fingerprint"] = true
	data["idempotency"].(map[string]any)["pending_reserved_bytes"] = maxIdempotencyRecordBytes
	data["idempotency"].(map[string]any)["request_lock_stripes"] = journalStripes
	data["idempotency"].(map[string]any)["max_store_bytes"] = maxPoolIdempotencyStoreBytes
	writeJSON(w, http.StatusOK, data)
}
