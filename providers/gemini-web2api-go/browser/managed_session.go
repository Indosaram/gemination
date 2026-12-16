package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

type managedPending struct {
	RequestName  string            `json:"request_name"`
	JournalScope string            `json:"journal_scope"`
	Fingerprint  string            `json:"fingerprint"`
	TurnName     string            `json:"turn_name"`
	Started      int64             `json:"started"`
	Operation    string            `json:"operation"`
	Active       []json.RawMessage `json:"active"`
	Pins         []json.RawMessage `json:"pins"`
	Anchor       json.RawMessage   `json:"anchor,omitempty"`
	Epoch        uint64            `json:"epoch"`
}
type managedState struct {
	Version   int               `json:"version"`
	Revision  uint64            `json:"revision"`
	Epoch     uint64            `json:"epoch"`
	Active    []json.RawMessage `json:"active"`
	Pins      []json.RawMessage `json:"pins"`
	Anchor    json.RawMessage   `json:"anchor,omitempty"`
	Sources   []string          `json:"sources,omitempty"`
	LastEvent string            `json:"last_event,omitempty"`
	Pending   *managedPending   `json:"pending,omitempty"`
}
type managedContextKey struct{}

func (g *gateway) managedJournal(id string) requestJournal {
	j := newRequestJournal(g.policy.stateDir, "local-session/v1/"+id, g.keyDigest)
	if j.dir != "" {
		j.dir = filepath.Join(g.policy.stateDir, "gemination", "session-state", filepath.Base(j.dir))
	}
	return j
}
func (g *gateway) managedID(session, kind string) string {
	h := hmac.New(sha256.New, g.keyDigest[:])
	h.Write([]byte("gemination/local-session/v1\x00" + session + "\x00" + kind))
	return "s-" + hex.EncodeToString(h.Sum(nil))
}
func journalScope(j requestJournal) string {
	sum := sha256.Sum256(j.key[:])
	return hex.EncodeToString(sum[:])
}
func loadManagedState(j requestJournal) (managedState, error) {
	record, err := j.load(j.recordName("state"))
	if err != nil {
		return managedState{}, err
	}
	if record == nil {
		return managedState{Version: 1}, nil
	}
	var state managedState
	if record.Response == nil || strictJSON(record.Response.Body, &state) != nil || state.Version != 1 {
		return state, errMemoryCorrupt
	}
	return state, nil
}
func saveManagedState(j requestJournal, state managedState) error {
	data, err := json.Marshal(state)
	if err != nil {
		return err
	}
	sum := sha256.Sum256([]byte("gemination/local-session-state/v1"))
	return j.save(j.recordName("state"), requestRecord{Version: 1, Fingerprint: hex.EncodeToString(sum[:]), Started: 1, Completed: 1,
		Response: &storedHTTPResponse{Status: http.StatusOK, Body: data}})
}
func (g *gateway) managedStatusHTTP(w http.ResponseWriter, r *http.Request) {
	id, ok := g.memorySession(w, r)
	if !ok {
		return
	}
	j := g.managedJournal(id)
	lock, err := j.acquire()
	if err != nil {
		writeMemoryError(w, err)
		return
	}
	defer lock.Close()
	state, err := loadManagedState(j)
	if err != nil {
		writeMemoryError(w, errMemoryCorrupt)
		return
	}
	status := "ready"
	if state.Pending != nil {
		status = "pending_or_unknown"
	}
	writeJSON(w, http.StatusOK, map[string]any{"object": "gemination.session", "id": id, "revision": state.Revision, "epoch": state.Epoch,
		"state": status, "memory_session_id": g.managedID(id, "archive"), "memory_sources": state.Sources, "last_event_id": state.LastEvent})
}

// Lock order: session coordinator -> request journal -> archive. No session
// writer waits for the coordinator while owning an archive lock.
func (g *gateway) managedCompletion(w http.ResponseWriter, r *http.Request, complete http.HandlerFunc, pin string) {
	id, ok := g.memorySession(w, r)
	if !ok {
		return
	}
	keys := r.Header.Values(idempotencyHeader)
	if len(keys) != 1 || !idempotencyKeyPattern.MatchString(keys[0]) {
		writeAPIError(w, invalidRequest("Managed sessions require a valid Idempotency-Key for every logical generation."))
		return
	}
	j := g.managedJournal(id)
	lock, err := j.acquire()
	if err != nil {
		writeMemoryError(w, err)
		return
	}
	defer lock.Close()
	state, err := loadManagedState(j)
	if err != nil {
		writeMemoryError(w, errMemoryCorrupt)
		return
	}
	if problem := g.reconcileManaged(r.Context(), id, j, &state); problem != nil {
		writeAPIError(w, problem)
		return
	}
	var capture *journalResponseWriter
	g.withIdempotency(w, r, func(w http.ResponseWriter, r *http.Request) {
		capture, _ = w.(*journalResponseWriter)
		if capture == nil {
			writeMemoryError(w, errMemoryUnavailable)
			return
		}
		turnName := j.recordName("turn/" + keys[0])
		prior, err := j.load(turnName)
		if err != nil {
			writeMemoryError(w, errMemoryCorrupt)
			return
		}
		if prior != nil {
			code := "session_request_expired"
			message := "This managed turn already completed, but its exact response replay has expired. Read the session revision and use a new key only for a new turn. Nothing was resent."
			if prior.Fingerprint != capture.fingerprint {
				code, message = "idempotency_key_conflict", "This key already identifies another completed turn in this session. Nothing was sent."
			}
			writeIdempotencyError(w, http.StatusConflict, code, message)
			return
		}
		body := http.MaxBytesReader(w, r.Body, maxRequestBytes)
		defer body.Close()
		data, err := io.ReadAll(body)
		if err != nil {
			writeAPIError(w, invalidRequest("Cannot read managed request."))
			return
		}
		var fields map[string]json.RawMessage
		if json.Unmarshal(data, &fields) != nil {
			writeAPIError(w, invalidRequest("Expected a completion request."))
			return
		}
		if expected, exists := fields["expected_revision"]; exists {
			var revision uint64
			if json.Unmarshal(expected, &revision) != nil || revision != state.Revision {
				writeAPIError(w, &apiError{http.StatusConflict, "memory_error", "session_revision_conflict", "The session has advanced. Read its current revision before starting a new turn."})
				return
			}
		}
		delete(fields, "expected_revision")
		sources := state.Sources
		if raw, exists := fields["memory_sources"]; exists {
			if state.Revision != 0 || json.Unmarshal(raw, &sources) != nil || len(sources) > 8 {
				writeAPIError(w, invalidRequest("memory_sources accepts up to 8 explicit memory session IDs when starting a session."))
				return
			}
			for _, source := range sources {
				if !idempotencyKeyPattern.MatchString(source) {
					writeAPIError(w, invalidRequest("Invalid memory source session."))
					return
				}
			}
		}
		delete(fields, "memory_sources")
		var incoming []json.RawMessage
		if json.Unmarshal(fields["messages"], &incoming) != nil || len(incoming) == 0 || len(incoming) > maxMemoryBatchEvents {
			writeAPIError(w, invalidRequest("Send 1–256 new messages; managed sessions restore prior messages locally."))
			return
		}
		// Match the journal's whitespace-insensitive identity while preserving
		// member order, numeric literals and significant escaping in raw messages.
		for i, raw := range incoming {
			var messageFields map[string]json.RawMessage
			if json.Unmarshal(raw, &messageFields) != nil || messageFields == nil {
				writeAPIError(w, invalidRequest("Expected message objects."))
				return
			}
			for name := range messageFields {
				if strings.EqualFold(name, "_gemination_memory_recall") {
					writeAPIError(w, invalidRequest("_gemination_memory_recall is reserved for local context assembly."))
					return
				}
			}
			var compact bytes.Buffer
			if json.Compact(&compact, raw) != nil {
				writeAPIError(w, invalidRequest("Invalid managed message."))
				return
			}
			incoming[i] = append(json.RawMessage(nil), compact.Bytes()...)
		}
		operationHash := sha256.Sum256([]byte(keys[0] + "\x00" + capture.fingerprint))
		operation := hex.EncodeToString(operationHash[:])
		archiveID := g.managedID(id, "archive")
		next := state
		next.Sources = sources
		active, pins, anchor, epoch, encoded, problem := g.compileManaged(r.Context(), id, &next, fields, incoming, operation)
		if problem != nil {
			writeAPIError(w, problem)
			return
		}
		events := make([]memoryEvent, 0, len(incoming))
		for i, message := range incoming {
			eventID := g.managedID(id, operation+"/input/"+strconv.Itoa(i))
			events = append(events, memoryEvent{ID: eventID, Message: message, SourceRefs: []memorySourceRef{{URI: "gemination-session:" + id + "#" + eventID}}})
		}
		if _, err := g.memory.append(r.Context(), archiveID, events); err != nil {
			writeMemoryError(w, err)
			return
		}
		next.Pending = &managedPending{RequestName: g.requests.recordName(keys[0]), JournalScope: journalScope(g.requests), Fingerprint: capture.fingerprint, TurnName: turnName,
			Started: g.now().Unix(), Operation: operation, Active: active, Pins: pins, Anchor: anchor, Epoch: epoch}
		if err := saveManagedState(j, next); err != nil {
			writeMemoryError(w, err)
			return
		}
		state = next
		capture.afterCommit = func(response *storedHTTPResponse) error {
			return g.finishManaged(context.WithoutCancel(r.Context()), id, j, &state, response)
		}
		clone := r.Clone(withCaptureSession(context.WithValue(r.Context(), managedContextKey{}, true), id))
		clone.Body = io.NopCloser(bytes.NewReader(encoded))
		clone.ContentLength = int64(len(encoded))
		complete(w, clone)
		capture.Header().Set("X-Gemination-Session", id)
		capture.Header().Set("X-Gemination-Memory-Session", archiveID)
		revision, visibleEpoch := state.Revision, state.Epoch
		if capture.status >= 200 && capture.status < 300 && capture.observed {
			revision++
			visibleEpoch = epoch
		}
		capture.Header().Set("X-Gemination-Revision", strconv.FormatUint(revision, 10))
		capture.Header().Set("X-Gemination-Epoch", strconv.FormatUint(visibleEpoch, 10))
	}, pin)
	if capture != nil && state.Pending != nil && (!capture.dispatched || capture.notSent) && !capture.prepareFailed {
		state.Pending = nil
		// An unsuccessful cleanup remains recoverable by the dispatch-aware reconciler.
		_ = saveManagedState(j, state)
	}
}

func (g *gateway) reconcileManaged(ctx context.Context, id string, j requestJournal, state *managedState) *apiError {
	pending := state.Pending
	if pending == nil {
		return nil
	}
	unknown := func() *apiError {
		return &apiError{http.StatusConflict, "memory_error", "session_outcome_unknown", "A prior session turn has an unresolved dispatch. Inspect that turn; no new generation was sent."}
	}
	// A completed turn marker is retained for the session lifetime, independent
	// of the HTTP replay journal's 24-hour retention or account namespace.
	if pending.TurnName != "" {
		marker, err := j.load(pending.TurnName)
		if err != nil {
			return &apiError{http.StatusServiceUnavailable, "memory_error", "session_commit_failed", "The completed turn marker cannot be verified. Nothing was sent."}
		}
		if marker != nil {
			if marker.Fingerprint != pending.Fingerprint || marker.Response == nil {
				return unknown()
			}
			var message json.RawMessage
			if marker.Response.Status < 300 {
				event, err := g.memory.read(ctx, g.managedID(id, "archive"), g.managedID(id, pending.Operation+"/assistant"))
				if err != nil {
					return &apiError{http.StatusServiceUnavailable, "memory_error", "session_commit_failed", "The completed turn's archived response cannot be verified. Nothing was sent."}
				}
				message = event.Message
			}
			if g.advanceManaged(j, state, message, id) != nil {
				return &apiError{http.StatusServiceUnavailable, "memory_error", "session_commit_failed", "The completed turn could not be restored. Nothing was sent."}
			}
			return nil
		}
	}
	if pending.JournalScope != journalScope(g.requests) {
		return unknown()
	}
	record, err := g.requests.load(pending.RequestName)
	if err != nil {
		return &apiError{http.StatusServiceUnavailable, "memory_error", "session_journal_unavailable", "The prior session turn cannot be verified. Nothing was sent."}
	}
	if record == nil {
		age := g.now().Sub(time.Unix(pending.Started, 0))
		if age < 0 || age >= idempotencyRetention-time.Minute {
			return unknown()
		}
		state.Pending = nil
		if saveManagedState(j, *state) != nil {
			return &apiError{http.StatusServiceUnavailable, "memory_error", "session_commit_failed", "The session could not be recovered. Nothing was sent."}
		}
		return nil
	}
	if record.Fingerprint != pending.Fingerprint || record.Response == nil {
		return unknown()
	}
	if err := g.finishManaged(ctx, id, j, state, record.Response); err != nil {
		return &apiError{http.StatusServiceUnavailable, "memory_error", "session_commit_failed", "A completed response is saved, but local memory could not be repaired. Retry with the original key."}
	}
	return nil
}
func (g *gateway) finishManaged(ctx context.Context, id string, j requestJournal, state *managedState, response *storedHTTPResponse) error {
	pending := state.Pending
	if pending == nil {
		return nil
	}
	var message json.RawMessage
	if response.Status >= 200 && response.Status < 300 {
		var err error
		message, err = managedReplyMessage(response)
		if err != nil {
			return err
		}
		eventID := g.managedID(id, pending.Operation+"/assistant")
		if _, err := g.memory.append(ctx, g.managedID(id, "archive"), []memoryEvent{{ID: eventID, Message: message,
			SourceRefs: []memorySourceRef{{URI: "gemination-session:" + id + "#" + eventID}}}}); err != nil {
			return err
		}
	}
	if pending.TurnName == "" {
		return errMemoryCorrupt
	}
	if err := j.save(pending.TurnName, requestRecord{Version: 1, Fingerprint: pending.Fingerprint,
		Started: pending.Started, Completed: max(pending.Started, g.now().Unix()),
		Response: &storedHTTPResponse{Status: response.Status}}); err != nil {
		return err
	}
	return g.advanceManaged(j, state, message, id)
}

func (g *gateway) advanceManaged(j requestJournal, state *managedState, message json.RawMessage, id string) error {
	pending := state.Pending
	next := *state
	if len(message) > 0 {
		next.Active = append(append([]json.RawMessage(nil), pending.Active...), message)
		next.Pins = pending.Pins
		next.Anchor = pending.Anchor
		next.Epoch = pending.Epoch
		next.Revision++
		next.LastEvent = g.managedID(id, pending.Operation+"/assistant")
	}
	next.Pending = nil
	if err := saveManagedState(j, next); err != nil {
		return err
	}
	*state = next
	return nil
}
