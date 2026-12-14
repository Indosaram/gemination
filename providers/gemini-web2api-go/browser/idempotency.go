package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"time"
	"unicode/utf8"
)

const (
	idempotencyHeader           = "Idempotency-Key"
	maxIdempotencyResponseBytes = 8 << 20
)

var idempotencyKeyPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`)

// idempotentCompletion is opt-in. The ordinary Chat Completions route retains
// its existing behavior. Keyed responses, including SSE, are buffered until
// the completed response has been persisted; no executable call escapes first.
func (g *gateway) idempotentCompletion(w http.ResponseWriter, r *http.Request) {
	g.withProtocolIdempotency(w, r, openAIChatResponder{}, g.complete, "")
}

func (g *gateway) withIdempotency(w http.ResponseWriter, r *http.Request, complete http.HandlerFunc, pin string) {
	g.withProtocolIdempotency(w, r, openAIChatResponder{}, complete, pin)
}

func (g *gateway) withProtocolIdempotency(w http.ResponseWriter, r *http.Request, responder protocolResponder, complete http.HandlerFunc, pin string) {
	if responder == nil {
		responder = openAIChatResponder{}
	}
	keys := r.Header.Values(idempotencyHeader)
	if len(keys) == 0 {
		complete(w, r)
		return
	}
	if len(keys) != 1 || !idempotencyKeyPattern.MatchString(keys[0]) {
		responder.writeError(w, invalidRequest("Idempotency-Key must be one 1–128 character value using letters, digits, '.', '_', ':', or '-', starting with a letter or digit."))
		return
	}
	body := http.MaxBytesReader(w, r.Body, maxRequestBytes)
	defer body.Close()
	data, err := io.ReadAll(body)
	if err != nil {
		var sizeError *http.MaxBytesError
		if errors.As(err, &sizeError) {
			responder.writeError(w, &apiError{http.StatusRequestEntityTooLarge, "invalid_request_error", "request_too_large", "Request body exceeds the byte limit."})
		} else {
			responder.writeError(w, invalidRequest("Unable to read request body."))
		}
		return
	}
	fingerprint, err := idempotencyFingerprint(r.Method, r.URL.Path, data)
	if err != nil {
		responder.writeError(w, invalidRequest("Keyed requests need one JSON object without duplicate members and within the nesting/entry limit."))
		return
	}
	// Toggling account concurrency must not invalidate existing keys.
	if g.requests.poolScoped {
		sum := sha256.Sum256([]byte(fingerprint + "\x00account:" + pin))
		fingerprint = hex.EncodeToString(sum[:])
	}
	journal := g.requests
	name := journal.recordName(keys[0])
	lease, err := journal.acquireRequest(keys[0])
	if err != nil {
		if errors.Is(err, errDriverBusy) {
			if journal.parallel {
				saved, loadErr := journal.load(name)
				if loadErr != nil {
					writeProtocolIdempotencyError(w, responder, http.StatusServiceUnavailable, "idempotency_store_unavailable", "The saved request cannot be verified. Nothing was resent.")
					return
				}
				if saved == nil {
					// A stripe collision has no dispatch record for this key.
					// Retrying this same key is safe even if its first caller
					// is currently validating, before publishing a marker.
					w.Header().Set("Retry-After", "1")
					w.Header().Set("X-Should-Retry", "true")
					responder.writeError(w, &apiError{http.StatusServiceUnavailable, "capacity_error", "journal_busy", "The request journal slot is busy. Retry this same key after the indicated delay; this request has not been sent."})
					return
				}
				if saved.Account != "" {
					w.Header().Set(poolAccountHeader, saved.Account)
				}
				if saved.Fingerprint != fingerprint {
					writeProtocolIdempotencyError(w, responder, http.StatusConflict, "idempotency_key_conflict", "This key already identifies a different request.")
					return
				}
				if saved.Response != nil && g.now().Sub(time.Unix(saved.Completed, 0)) < idempotencyRetention {
					w.Header().Set("X-Gemination-Idempotency", "replayed")
					saved.Response.writeTo(w)
					return
				}
			}
			writeProtocolIdempotencyError(w, responder, http.StatusConflict, "idempotency_in_progress", "A keyed request is still using this journal slot. Retry the same key after it finishes.")
		} else {
			writeProtocolIdempotencyError(w, responder, http.StatusServiceUnavailable, "idempotency_store_unavailable", "The request journal is unavailable. Nothing was sent.")
		}
		return
	}
	defer lease.Close()
	saved, err := journal.load(name)
	if err != nil {
		writeProtocolIdempotencyError(w, responder, http.StatusServiceUnavailable, "idempotency_store_unavailable", "The saved request cannot be verified. The request was not resent.")
		return
	}
	now := g.now()
	if saved != nil && saved.Response != nil && now.Sub(time.Unix(saved.Completed, 0)) >= idempotencyRetention {
		// Completed responses have a documented retention window. Uncertain
		// dispatch markers are never expired automatically.
		if err := journal.transaction(r.Context(), func() error {
			current, err := journal.load(name)
			if err != nil || current == nil || current.Response == nil || current.Completed != saved.Completed || current.Fingerprint != saved.Fingerprint {
				return errors.New("request changed during expiration")
			}
			return journal.remove(name)
		}); err != nil {
			writeProtocolIdempotencyError(w, responder, http.StatusServiceUnavailable, "idempotency_store_unavailable", "The expired request could not be removed. Nothing was sent.")
			return
		}
		saved = nil
	}
	if saved != nil {
		if saved.Fingerprint != fingerprint {
			writeProtocolIdempotencyError(w, responder, http.StatusConflict, "idempotency_key_conflict", "This key already identifies a different request. Use the original request body to recover its result.")
			return
		}
		if saved.Response == nil {
			if saved.Account != "" {
				w.Header().Set(poolAccountHeader, saved.Account)
			}
			writeProtocolIdempotencyError(w, responder, http.StatusConflict, "idempotency_outcome_unknown", "An earlier dispatch has no committed response. It may have reached Gemini. Inspect that turn; this key will not send it again.")
			return
		}
		w.Header().Set("X-Gemination-Idempotency", "replayed")
		saved.Response.writeTo(w)
		return
	}
	if !journal.parallel {
		if err := journal.ensureCapacity(now); err != nil {
			writeProtocolIdempotencyError(w, responder, http.StatusServiceUnavailable, "idempotency_store_full", "The bounded request journal needs maintenance. Nothing was sent; unresolved dispatch records are never evicted.")
			return
		}
	}
	record := requestRecord{Version: 1, Fingerprint: fingerprint, Started: now.Unix()}
	var capture *journalResponseWriter
	capture = &journalResponseWriter{
		headers:     make(http.Header),
		fingerprint: fingerprint,
		responder:   responder,
		prepare: func() error {
			return journal.transaction(r.Context(), func() error {
				// A proven no-send may try another account under the same key.
				existing, err := journal.load(name)
				if err != nil {
					return err
				}
				if existing == nil {
					if err := journal.ensureCapacity(g.now()); err != nil {
						return err
					}
				} else if !journal.poolScoped || !capture.dispatched || !capture.notSent || existing.Response != nil ||
					existing.Fingerprint != record.Fingerprint || existing.Started != record.Started || existing.Account != record.Account {
					// A gateway using the other concurrency setting can commit
					// between the first read and acquisition of the profile.
					// Only this pool's proven no-send may move a pending marker.
					return errors.New("request already recorded before dispatch")
				}
				if journal.parallel {
					record.Account = capture.Header().Get(poolAccountHeader)
				}
				return journal.save(name, record)
			})
		},
	}
	clone := r.Clone(r.Context())
	clone.Body = io.NopCloser(bytes.NewReader(data))
	clone.ContentLength = int64(len(data))
	complete(capture, clone)
	if capture.dispatched && capture.notSent {
		// Only explicit driver outcomes that prove no send may release a key.
		// Generic errors, cancellation and lost output remain uncertain.
		if err := journal.transaction(context.WithoutCancel(r.Context()), func() error { return journal.remove(name) }); err != nil {
			writeProtocolIdempotencyError(w, responder, http.StatusServiceUnavailable, "idempotency_store_unavailable", "Nothing was sent, but the dispatch marker could not be cleared. Inspect the journal before trying another key.")
			return
		}
		capture.dispatched = false
	}
	if capture.overflow {
		writeProtocolIdempotencyError(w, responder, http.StatusServiceUnavailable, "idempotency_response_too_large", "The response exceeded the replay limit and was not delivered. The dispatch will not be repeated with this key.")
		return
	}
	if !capture.dispatched {
		// Validation, busy, cooldown and pre-dispatch cancellation failures do
		// not reserve a key. They can be corrected without a hidden web send.
		capture.snapshot().writeTo(w)
		return
	}
	if !capture.observed {
		// Keep the pending marker after any ambiguous driver outcome. A lost
		// process or response must never turn a retry into another web send.
		w.Header().Set("X-Gemination-Idempotency", "unknown")
		capture.headers.Set("X-Should-Retry", "false")
		capture.snapshot().writeTo(w)
		return
	}
	record.Completed = max(record.Started, g.now().Unix())
	if capture.status >= http.StatusBadRequest {
		// A known failed generation is also a terminal result for this key.
		capture.headers.Set("X-Should-Retry", "false")
	}
	record.Response = capture.snapshot()
	if err := journal.transaction(r.Context(), func() error { return journal.save(name, record) }); err != nil {
		writeProtocolIdempotencyError(w, responder, http.StatusServiceUnavailable, "idempotency_commit_failed", "The response could not be committed and was not delivered. Retry only with this key to recover a saved result; do not create another generation automatically.")
		return
	}
	if capture.afterCommit != nil {
		if err := capture.afterCommit(record.Response); err != nil {
			writeProtocolIdempotencyError(w, responder, http.StatusServiceUnavailable, "memory_commit_failed", "The response is saved, but session memory could not be committed. Retry the original request key to recover it; no new generation is needed.")
			return
		}
	}
	w.Header().Set("X-Gemination-Idempotency", "recorded")
	record.Response.writeTo(w)
}

func writeIdempotencyError(w http.ResponseWriter, status int, code, message string) {
	writeProtocolIdempotencyError(w, openAIChatResponder{}, status, code, message)
}

func writeProtocolIdempotencyError(w http.ResponseWriter, responder protocolResponder, status int, code, message string) {
	w.Header().Set("X-Should-Retry", "false")
	if responder == nil {
		responder = openAIChatResponder{}
	}
	responder.writeError(w, &apiError{status, "idempotency_error", code, message})
}

type storedHTTPResponse struct {
	Status int         `json:"status"`
	Header http.Header `json:"headers"`
	Body   []byte      `json:"body"`
}

func (response *storedHTTPResponse) writeTo(w http.ResponseWriter) {
	for name, values := range response.Header {
		switch http.CanonicalHeaderKey(name) {
		case "Connection", "Transfer-Encoding", "Content-Length", "X-Gemination-Idempotency":
			continue
		}
		w.Header()[name] = append([]string(nil), values...)
	}
	w.WriteHeader(response.Status)
	_, _ = w.Write(response.Body)
	if flusher, ok := w.(http.Flusher); ok {
		flusher.Flush()
	}
}

type journalResponseWriter struct {
	headers        http.Header
	fingerprint    string
	status         int
	body           bytes.Buffer
	overflow       bool
	dispatched     bool
	observed       bool
	notSent        bool
	prepareFailed  bool
	errorCode      string
	responder      protocolResponder
	prepare        func() error
	beforeDispatch func() error
	afterCommit    func(*storedHTTPResponse) error
}

func (w *journalResponseWriter) Header() http.Header { return w.headers }
func (w *journalResponseWriter) WriteHeader(status int) {
	if w.status == 0 {
		w.status = status
	}
}
func (w *journalResponseWriter) Write(data []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	if w.overflow || len(data) > maxIdempotencyResponseBytes-w.body.Len() {
		w.overflow = true
		return 0, errors.New("idempotency response limit")
	}
	return w.body.Write(data)
}
func (w *journalResponseWriter) Flush() {} // Commit precedes every network write.
func (w *journalResponseWriter) snapshot() *storedHTTPResponse {
	status := w.status
	if status == 0 {
		status = http.StatusOK
	}
	return &storedHTTPResponse{Status: status, Header: w.headers.Clone(), Body: bytes.Clone(w.body.Bytes())}
}

// These two hooks are deliberately adjacent to the browser invocation. A
// pending record means invocation was possible, not that a click is proven.
func prepareJournalDispatch(w http.ResponseWriter) error {
	if journal, ok := w.(*journalResponseWriter); ok {
		if journal.prepare != nil {
			if err := journal.prepare(); err != nil {
				journal.prepareFailed = true
				return err
			}
		}
		journal.dispatched = true
		journal.notSent = false
		journal.observed = false
		if journal.beforeDispatch != nil {
			if err := journal.beforeDispatch(); err != nil {
				// The egress gate ran after durable preparation but before
				// invoking the driver. This attempt provably sent nothing.
				journal.notSent = true
				return err
			}
		}
	}
	return nil
}

func observeJournalReply(w http.ResponseWriter) {
	if journal, ok := w.(*journalResponseWriter); ok {
		journal.observed = true
	}
}

func observeJournalNoSend(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, errDriverProfile), errors.Is(err, errDriverLaunch), errors.Is(err, errDriverModelMismatch):
		if journal, ok := w.(*journalResponseWriter); ok {
			journal.notSent = true
		}
	}
}

func isJournalResponse(w http.ResponseWriter) bool {
	_, ok := w.(*journalResponseWriter)
	return ok
}

// Only insignificant JSON whitespace is ignored. Member order, case, escapes
// and numeric literals stay in the identity. Go's typed decoder folds known
// field names and uses the last spelling, so sorting arbitrary object keys
// would collide {"stream":false,"STREAM":true} with the reversed request.
func idempotencyFingerprint(method, path string, data []byte) (string, error) {
	if !utf8.Valid(data) {
		return "", errors.New("invalid UTF-8")
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	budget := 100_000
	value, err := journalJSONValue(decoder, 0, &budget)
	if err != nil {
		return "", err
	}
	if _, ok := value.(map[string]any); !ok {
		return "", errors.New("expected object")
	}
	if _, err := decoder.Token(); !errors.Is(err, io.EOF) {
		return "", errors.New("expected one JSON value")
	}
	var compact bytes.Buffer
	if err := json.Compact(&compact, data); err != nil {
		return "", err
	}
	hash := sha256.New()
	_, _ = fmt.Fprintf(hash, "%s\x00%s\x00", method, path)
	_, _ = hash.Write(compact.Bytes())
	return hex.EncodeToString(hash.Sum(nil)), nil
}

func journalJSONValue(decoder *json.Decoder, depth int, budget *int) (any, error) {
	*budget--
	if depth > 128 || *budget < 0 {
		return nil, errors.New("JSON complexity limit")
	}
	token, err := decoder.Token()
	if err != nil {
		return nil, err
	}
	switch token {
	case json.Delim('{'):
		object := make(map[string]any)
		for decoder.More() {
			member, err := decoder.Token()
			key, ok := member.(string)
			if err != nil || !ok {
				return nil, errors.New("invalid object member")
			}
			if _, exists := object[key]; exists {
				return nil, errors.New("duplicate object member")
			}
			value, err := journalJSONValue(decoder, depth+1, budget)
			if err != nil {
				return nil, err
			}
			object[key] = value
		}
		end, err := decoder.Token()
		if err != nil || end != json.Delim('}') {
			return nil, errors.New("unclosed object")
		}
		return object, nil
	case json.Delim('['):
		array := make([]any, 0)
		for decoder.More() {
			value, err := journalJSONValue(decoder, depth+1, budget)
			if err != nil {
				return nil, err
			}
			array = append(array, value)
		}
		end, err := decoder.Token()
		if err != nil || end != json.Delim(']') {
			return nil, errors.New("unclosed array")
		}
		return array, nil
	default:
		return token, nil
	}
}
