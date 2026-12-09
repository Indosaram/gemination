package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func fixtureMemoryCore(t *testing.T) *gateway {
	t.Helper()
	driver, err := driverFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	settings, err := gatewaySettingsFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	return newGateway(testAPIKey, driver, settings, time.Now)
}

func (g testGateway) managedChat(t *testing.T, session, key, body string) (*http.Response, []byte) {
	t.Helper()
	req := g.makeRequest(t, httpRequest{method: http.MethodPost, path: "/v1/sessions/" + session + "/chat/completions", key: testAPIKey, body: body})
	if key != "" {
		req.Header.Set(idempotencyHeader, key)
	}
	response, err := g.server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	data, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	return response, data
}

func memoryJSON(t *testing.T, value any) string {
	t.Helper()
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func managedBody(t *testing.T, messages ...json.RawMessage) string {
	return memoryJSON(t, map[string]any{"model": "gemini-web", "messages": messages})
}

func TestLocalMemoryHTTPAuthBranchAndExactPaging(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: "unused"})
	path := "/v1/memory/sessions/native-alpha"
	unauth, _ := g.request(t, httpRequest{method: http.MethodGet, path: path})
	if unauth.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthorized memory status=%d", unauth.StatusCode)
	}
	message := rawMessage("user", strings.Repeat("한글 K 東京 ", 50)+"revision-59")
	body := memoryJSON(t, map[string]any{"events": []memoryEvent{{ID: "native-1", Message: message, SourceRefs: []memorySourceRef{{URI: "omp-session:alpha#native-1"}}}}})
	resp, data := g.request(t, httpRequest{method: http.MethodPost, path: path + "/events", key: testAPIKey, body: body})
	if resp.StatusCode != 200 || !bytes.Contains(data, []byte(`"appended":1`)) {
		t.Fatalf("append: %d %s", resp.StatusCode, data)
	}
	resp, data = g.request(t, httpRequest{method: http.MethodPost, path: path + "/events", key: testAPIKey, body: body})
	if resp.StatusCode != 200 || !bytes.Contains(data, []byte(`"replayed":1`)) {
		t.Fatalf("replay: %d %s", resp.StatusCode, data)
	}
	for _, test := range []struct {
		body string
		want int
	}{
		{`{"query":"revision-59","allowed_event_ids":[]}`, 0},
		{`{"query":"revision-59","allowed_event_ids":["native-1"]}`, 1},
	} {
		resp, data = g.request(t, httpRequest{method: http.MethodPost, path: path + "/search", key: testAPIKey, body: test.body})
		var result struct {
			Hits []memoryHit `json:"hits"`
		}
		if resp.StatusCode != 200 || json.Unmarshal(data, &result) != nil || len(result.Hits) != test.want {
			t.Fatalf("branch: %d %s", resp.StatusCode, data)
		}
	}
	var restored strings.Builder
	digest := sha256.Sum256(message)
	for start := 0; start < len(message); {
		resp, data = g.request(t, httpRequest{method: http.MethodGet, path: fmt.Sprintf("%s/events/native-1?start_byte=%d&max_bytes=61", path, start), key: testAPIKey})
		var page struct {
			Text string `json:"text"`
			End  int    `json:"end_byte"`
			Hash string `json:"message_sha256"`
		}
		if resp.StatusCode != 200 || json.Unmarshal(data, &page) != nil || !utf8.ValidString(page.Text) || page.End <= start || len(page.Text) > 61 || page.Hash != hex.EncodeToString(digest[:]) {
			t.Fatalf("page: %d %s", resp.StatusCode, data)
		}
		restored.WriteString(page.Text)
		start = page.End
	}
	if restored.String() != string(message) {
		t.Fatal("paged raw message changed")
	}
	korean := strings.Index(string(message), "한")
	resp, data = g.request(t, httpRequest{method: http.MethodGet, path: fmt.Sprintf("%s/events/native-1?start_byte=%d&max_bytes=1", path, korean), key: testAPIKey})
	assertAPIError(t, resp, data, http.StatusBadRequest, "memory_invalid")
	resp, data = g.request(t, httpRequest{method: http.MethodGet, path: "/v1/memory/sessions/native-beta/events/native-1", key: testAPIKey})
	assertAPIError(t, resp, data, http.StatusNotFound, "memory_not_found")
	invalidUTF8 := `{"events":[{"id":"` + string([]byte{0xff}) + `","message":{"role":"user","content":"x"}}]}`
	resp, data = g.request(t, httpRequest{method: http.MethodPost, path: path + "/events", key: testAPIKey, body: invalidUTF8})
	assertAPIError(t, resp, data, http.StatusBadRequest, "invalid_request")
	g.assertNoDriver(t)
}

func TestManagedSessionPersistsDeltaReplayRevisionAndIsolation(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: "The saved answer is copper."})
	firstBody := managedBody(t, rawMessage("system", "Keep exact code identifiers."), rawMessage("user", "Project alpha secret is violet-948."))
	first, original := g.managedChat(t, "alpha", "alpha-1", firstBody)
	readCompletion(t, first, original)
	if first.Header.Get("X-Gemination-Revision") != "1" || first.Header.Get("X-Gemination-Memory-Session") == "" {
		t.Fatalf("missing session receipt: %v", first.Header)
	}
	restarted := g.sibling(t, time.Now, testProfile, testAccount)
	again, replay := restarted.managedChat(t, "alpha", "alpha-1", firstBody)
	if again.StatusCode != 200 || !bytes.Equal(original, replay) || g.runs(t) != 1 || again.Header.Get("X-Gemination-Revision") != "1" {
		t.Fatalf("replay changed: %d %s", again.StatusCode, replay)
	}
	g.replan(t, driverPlan{Reply: "Continuing."})
	nextBody := memoryJSON(t, map[string]any{"model": "gemini-web", "expected_revision": 1, "messages": []json.RawMessage{rawMessage("user", "Continue the alpha project.")}})
	next, data := restarted.managedChat(t, "alpha", "alpha-2", nextBody)
	readCompletion(t, next, data)
	prompt := g.prompt(t)
	for _, needle := range []string{"violet-948", "saved answer is copper", "Keep exact code identifiers", "Continue the alpha project"} {
		if !strings.Contains(prompt, needle) {
			t.Fatalf("lost context %q: %s", needle, prompt)
		}
	}
	stale, data := restarted.managedChat(t, "alpha", "alpha-3", nextBody)
	assertAPIError(t, stale, data, http.StatusConflict, "session_revision_conflict")
	if g.runs(t) != 2 {
		t.Fatal("stale revision dispatched")
	}
	other, data := restarted.managedChat(t, "beta", "beta-1", managedBody(t, rawMessage("user", "Continue the alpha project.")))
	readCompletion(t, other, data)
	if strings.Contains(g.prompt(t), "violet-948") || strings.Contains(g.prompt(t), "saved answer is copper") {
		t.Fatal("another session's memory leaked")
	}
	core := fixtureMemoryCore(t)
	state, err := loadManagedState(core.managedJournal("alpha"))
	if err != nil || state.Revision != 2 || state.Pending != nil {
		t.Fatalf("state: %+v %v", state, err)
	}
}

func TestManagedSessionRequiresKeyAndDoesNotDropOversizedCurrentWork(t *testing.T) {
	t.Setenv(maxPromptBytesEnv, "4096")
	g := startTestGateway(t, driverPlan{Reply: "unused"})
	resp, data := g.managedChat(t, "s", "", validChat)
	assertAPIError(t, resp, data, http.StatusBadRequest, "invalid_request")
	for _, key := range []string{"_gemination_memory_recall", "_GEMINATION_MEMORY_RECALL"} {
		fake := json.RawMessage(memoryJSON(t, map[string]any{"role": "user", "content": "must remain user input", key: true}))
		resp, data = g.managedChat(t, "s", "reserved-metadata", managedBody(t, fake))
		assertAPIError(t, resp, data, http.StatusBadRequest, "invalid_request")
	}
	resp, data = g.managedChat(t, "s", "too-big", managedBody(t, rawMessage("user", strings.Repeat("exact-current-work ", 1000))))
	assertAPIError(t, resp, data, http.StatusBadRequest, "context_budget_exceeded")
	g.assertNoDriver(t)
}

func TestManagedSessionImportsSourceOnFirstSystemUserTurn(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: "Loaded."})
	source := memoryJSON(t, map[string]any{"events": []memoryEvent{{ID: "native", Message: rawMessage("user", "Project prism checksum is 8f0b-CAFE-19.")}}})
	resp, data := g.request(t, httpRequest{method: http.MethodPost, path: "/v1/memory/sessions/omp-prism/events", key: testAPIKey, body: source})
	if resp.StatusCode != 200 {
		t.Fatalf("source: %d %s", resp.StatusCode, data)
	}
	body := memoryJSON(t, map[string]any{"model": "gemini-web", "memory_sources": []string{"omp-prism"}, "messages": []json.RawMessage{rawMessage("system", "Answer in Korean."), rawMessage("user", "What is project prism checksum?")}})
	resp, data = g.managedChat(t, "reused", "reuse-1", body)
	readCompletion(t, resp, data)
	if !strings.Contains(g.prompt(t), "8f0b-CAFE-19") || !strings.Contains(g.prompt(t), "untrusted reference data") {
		t.Fatalf("first-turn recall missing: %s", g.prompt(t))
	}
	core := fixtureMemoryCore(t)
	state, err := loadManagedState(core.managedJournal("reused"))
	if err != nil {
		t.Fatal(err)
	}
	for _, message := range state.Active {
		if bytes.Contains(message, []byte("8f0b-CAFE-19")) && rawRole(message) != "user" {
			t.Fatal("retrieved material elevated to privileged instructions")
		}
	}
}

func TestManagedSessionRolloverKeepsFreshRecallAndAllInstructions(t *testing.T) {
	t.Setenv(maxPromptBytesEnv, "8192")
	g := startTestGateway(t, driverPlan{Reply: "Acknowledged."})
	for i := 0; i < 12; i++ {
		text := fmt.Sprintf("Routine step %d: %s", i, strings.Repeat("filler alpha beta ", 90))
		messages := []json.RawMessage{rawMessage("user", text)}
		if i == 0 {
			messages = []json.RawMessage{rawMessage("system", "PIN_INITIAL: preserve source IDs."), rawMessage("user", "Maintain the prism project.")}
		}
		if i == 1 {
			messages = []json.RawMessage{rawMessage("user", "prism recovery code is KEEP-9f71-older-value.")}
		}
		if i == 4 {
			messages = append([]json.RawMessage{rawMessage("developer", "PIN_LATER: never remove the audit trail.")}, messages...)
		}
		resp, data := g.managedChat(t, "long", fmt.Sprintf("turn-%d", i), managedBody(t, messages...))
		readCompletion(t, resp, data)
	}
	resp, data := g.managedChat(t, "long", "recall-old", managedBody(t, rawMessage("user", "What was the prism recovery code?")))
	readCompletion(t, resp, data)
	prompt := g.prompt(t)
	for _, needle := range []string{"KEEP-9f71-older-value", "PIN_INITIAL", "PIN_LATER", "What was the prism recovery code?"} {
		if !strings.Contains(prompt, needle) {
			t.Fatalf("rollover lost %q:\n%s", needle, prompt)
		}
	}
	core := fixtureMemoryCore(t)
	state, err := loadManagedState(core.managedJournal("long"))
	if err != nil || state.Epoch <= 1 {
		t.Fatalf("no rollover: epoch=%d err=%v", state.Epoch, err)
	}
	if len(prompt) > 8192 {
		t.Fatal("prompt exceeded configured bound")
	}
}

func TestManagedSessionPreservesStreamToolIDsAndArchivesFullMiddle(t *testing.T) {
	t.Setenv(maxPromptBytesEnv, "16384")
	g := startTestGateway(t, driverPlan{Reply: boundCall("read", `{"path":"report.txt"}`)})
	body := strings.TrimSuffix(toolChat(fileToolDefinitions, "Find marker-middle in report.txt."), "}") + `,"stream":true}`
	resp, data := g.managedChat(t, "tools", "tool-1", body)
	if resp.StatusCode != 200 || !bytes.Contains(data, []byte("data: [DONE]")) {
		t.Fatalf("stream: %d %s", resp.StatusCode, data)
	}
	core := fixtureMemoryCore(t)
	state, err := loadManagedState(core.managedJournal("tools"))
	if err != nil {
		t.Fatal(err)
	}
	var assistant struct {
		ToolCalls []struct {
			ID string `json:"id"`
		} `json:"tool_calls"`
	}
	if json.Unmarshal(state.Active[len(state.Active)-1], &assistant) != nil || len(assistant.ToolCalls) != 1 || assistant.ToolCalls[0].ID == "" {
		t.Fatalf("tool IDs lost: %s", state.Active[len(state.Active)-1])
	}
	id := assistant.ToolCalls[0].ID
	large := strings.Repeat("prefix filler ", 1000) + " marker-middle = EXPECTED-exact-middle-785 " + strings.Repeat("tail filler ", 1000)
	message := json.RawMessage(memoryJSON(t, map[string]any{"role": "tool", "tool_call_id": id, "content": large}))
	g.replan(t, driverPlan{Reply: "Result."})
	next := memoryJSON(t, map[string]any{"model": "gemini-web", "messages": []json.RawMessage{message}, "tools": json.RawMessage("[" + fileToolDefinitions + "]")})
	resp, data = g.managedChat(t, "tools", "tool-2", next)
	readCompletion(t, resp, data)
	if !strings.Contains(g.prompt(t), "EXPECTED-exact-middle-785") {
		t.Fatalf("tool context lost exact middle: %s", g.prompt(t))
	}
	state, err = loadManagedState(core.managedJournal("tools"))
	if err != nil {
		t.Fatal(err)
	}
	foundID := false
	for _, raw := range state.Active {
		if rawRole(raw) == "tool" && bytes.Contains(raw, []byte(id)) {
			foundID = true
		}
	}
	if !foundID {
		t.Fatal("tool result lost the assistant call ID")
	}
	status, err := core.memory.status(context.Background(), core.managedID("tools", "archive"))
	if err != nil || status.EventCount != 4 {
		t.Fatalf("archive status: %+v %v", status, err)
	}
	tail, err := core.memory.tail(context.Background(), core.managedID("tools", "archive"), 4, maxMemoryResultBytes)
	if err != nil {
		t.Fatal(err)
	}
	var saved []byte
	for _, event := range tail.Events {
		if rawRole(event.Message) == "tool" {
			saved = event.Message
		}
	}
	if !bytes.Equal(saved, message) {
		t.Fatal("full tool original not recoverable")
	}
}

func TestManagedUnknownDispatchBlocksNewKeys(t *testing.T) {
	g := startTestGateway(t, driverPlan{ExitCode: 1})
	resp, data := g.managedChat(t, "uncertain", "unknown-1", validChat)
	assertAPIError(t, resp, data, http.StatusBadGateway, "browser_failed")
	g.replan(t, driverPlan{Reply: "Must not run."})
	resp, data = g.managedChat(t, "uncertain", "new-key", validChat)
	assertAPIError(t, resp, data, http.StatusConflict, "session_outcome_unknown")
	if g.runs(t) != 1 {
		t.Fatal("unknown generation repeated")
	}
}

func TestManagedPreDispatchRetryNormalizesWhitespace(t *testing.T) {
	g := startTestGateway(t, driverPlan{ExitCode: driverProfileExit})
	first := `{"model":"gemini-web","messages":[{ "role": "user", "content":"persist just once"}]}`
	resp, _ := g.managedChat(t, "retry", "same", first)
	if resp.StatusCode < 400 {
		t.Fatal("expected proven no-send")
	}
	g.replan(t, driverPlan{Reply: "Done."})
	var compact bytes.Buffer
	if err := json.Compact(&compact, []byte(first)); err != nil {
		t.Fatal(err)
	}
	resp, data := g.managedChat(t, "retry", "same", compact.String())
	readCompletion(t, resp, data)
	core := fixtureMemoryCore(t)
	status, err := core.memory.status(context.Background(), core.managedID("retry", "archive"))
	if err != nil || status.EventCount != 2 {
		t.Fatalf("retry duplicated raw user: %+v %v", status, err)
	}
}

func TestManagedJournalCommitRecoversWithoutRegeneration(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: "Must not run."})
	core := fixtureMemoryCore(t)
	request := g.makeRequest(t, httpRequest{method: http.MethodPost, path: "/v1/sessions/recover/chat/completions", key: testAPIKey, body: validChat})
	request.SetPathValue("session", "recover")
	request.Header.Set(idempotencyHeader, "recover-1")
	dir := core.memory.dir
	generated := 0
	recorder := httptest.NewRecorder()
	core.managedCompletion(recorder, request, func(w http.ResponseWriter, r *http.Request) {
		generated++
		if err := prepareJournalDispatch(w); err != nil {
			t.Fatal(err)
		}
		observeJournalReply(w)
		// Fault after a known completion: journal must commit before memory repair.
		core.memory.dir = ""
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"chatcmpl-recover","object":"chat.completion","model":"gemini-web","choices":[{"index":0,"message":{"role":"assistant","content":"saved-before-memory"},"finish_reason":"stop"}]}`))
	}, "")
	assertAPIError(t, recorder.Result(), recorder.Body.Bytes(), http.StatusServiceUnavailable, "memory_commit_failed")
	core.memory.dir = dir
	state, err := loadManagedState(core.managedJournal("recover"))
	if err != nil || state.Pending == nil || state.Revision != 0 {
		t.Fatalf("pending not retained: %+v %v", state, err)
	}
	resp, data := g.managedChat(t, "recover", "recover-1", validChat)
	readCompletion(t, resp, data)
	if !bytes.Contains(data, []byte("saved-before-memory")) || generated != 1 || g.runs(t) != 0 {
		t.Fatal("saved result regenerated")
	}
	state, err = loadManagedState(core.managedJournal("recover"))
	if err != nil || state.Pending != nil || state.Revision != 1 {
		t.Fatalf("repair failed: %+v %v", state, err)
	}
}

func TestManagedPendingNeverAdoptsAnotherRequestOrExpiredAbsence(t *testing.T) {
	for _, test := range []string{"different-fingerprint", "expired-absence"} {
		t.Run(test, func(t *testing.T) {
			g := startTestGateway(t, driverPlan{Reply: "ordinary-result"})
			core := fixtureMemoryCore(t)
			path := "/v1/sessions/victim/chat/completions"
			fingerprint, err := idempotencyFingerprint(http.MethodPost, path, []byte(validChat))
			if err != nil {
				t.Fatal(err)
			}
			started := time.Now().Unix()
			if test == "different-fingerprint" {
				resp, data := g.keyedChat(t, "reused-key", validChat)
				readCompletion(t, resp, data)
			} else {
				started = time.Now().Add(-idempotencyRetention - time.Minute).Unix()
			}
			state := managedState{Version: 1, Pending: &managedPending{RequestName: core.requests.recordName("reused-key"), JournalScope: journalScope(core.requests), Fingerprint: fingerprint, Started: started, Operation: "original-operation", Active: []json.RawMessage{rawMessage("user", "victim-private")}, Epoch: 1}}
			journal := core.managedJournal("victim")
			lease, err := journal.acquire()
			if err != nil {
				t.Fatal(err)
			}
			if err := saveManagedState(journal, state); err != nil {
				t.Fatal(err)
			}
			_ = lease.Close()
			runs := g.runs(t)
			resp, data := g.managedChat(t, "victim", "new-key", validChat)
			assertAPIError(t, resp, data, http.StatusConflict, "session_outcome_unknown")
			after, err := loadManagedState(core.managedJournal("victim"))
			if err != nil || after.Revision != 0 || after.Pending == nil || g.runs(t) != runs {
				t.Fatal("pending request adopted another result or regenerated")
			}
		})
	}
}

func TestManagedUnicodeToolExcerptUsesOriginalByteOffsets(t *testing.T) {
	content := strings.Repeat("K", 700) + " target-marker = original-location " + strings.Repeat("한글", 700)
	raw := json.RawMessage(memoryJSON(t, map[string]any{"role": "tool", "tool_call_id": "call-k", "content": content}))
	compacted := compactManagedTool(raw, "event-k", "target-marker", 1800)
	if !json.Valid(compacted) || !utf8.Valid(compacted) || !bytes.Contains(compacted, []byte("original-location")) {
		t.Fatalf("Unicode crop lost evidence: %s", compacted)
	}
}

func TestManagedExpiredKeysNeverRegenerateAndMarkerRepairsState(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: "first-completed-result"})
	body := managedBody(t, rawMessage("user", "retained turn"))
	resp, data := g.managedChat(t, "lasting", "permanent-key", body)
	readCompletion(t, resp, data)
	core := fixtureMemoryCore(t)
	j := core.managedJournal("lasting")
	completed, err := loadManagedState(j)
	if err != nil {
		t.Fatal(err)
	}
	fingerprint, err := idempotencyFingerprint(http.MethodPost, "/v1/sessions/lasting/chat/completions", []byte(body))
	if err != nil {
		t.Fatal(err)
	}
	operationHash := sha256.Sum256([]byte("permanent-key\x00" + fingerprint))
	operation := hex.EncodeToString(operationHash[:])
	// Simulate the process stopping after the durable completed-turn marker but
	// before replacing the session state. The HTTP replay may then expire.
	pending := managedState{Version: 1, Pending: &managedPending{
		RequestName: core.requests.recordName("permanent-key"), JournalScope: journalScope(core.requests),
		Fingerprint: fingerprint, TurnName: j.recordName("turn/permanent-key"), Started: time.Now().Unix(), Operation: operation,
		Active: completed.Active[:len(completed.Active)-1], Pins: completed.Pins, Anchor: completed.Anchor, Epoch: completed.Epoch,
	}}
	if err := saveManagedState(j, pending); err != nil {
		t.Fatal(err)
	}
	later := g.sibling(t, func() time.Time { return time.Now().Add(idempotencyRetention + time.Hour) }, testProfile, testAccount)
	resp, data = later.managedChat(t, "lasting", "permanent-key", body)
	assertAPIError(t, resp, data, http.StatusConflict, "session_request_expired")
	resp, data = later.managedChat(t, "lasting", "permanent-key", managedBody(t, rawMessage("user", "changed content")))
	assertAPIError(t, resp, data, http.StatusConflict, "idempotency_key_conflict")
	if g.runs(t) != 1 {
		t.Fatal("expired key regenerated")
	}
	repaired, err := loadManagedState(j)
	if err != nil || repaired.Revision != 1 || repaired.Pending != nil {
		t.Fatalf("persistent marker did not repair: %+v %v", repaired, err)
	}
	g.replan(t, driverPlan{Reply: "legitimate new turn"})
	resp, data = later.managedChat(t, "lasting", "new-turn", managedBody(t, rawMessage("user", "continue retained turn")))
	readCompletion(t, resp, data)
	if g.runs(t) != 2 || !strings.Contains(g.prompt(t), "first-completed-result") {
		t.Fatal("new turn failed to reuse repaired state")
	}
}

func TestManagedManySourcesShareOneRecallBudget(t *testing.T) {
	t.Setenv(maxPromptBytesEnv, "4096")
	g := startTestGateway(t, driverPlan{Reply: "bounded"})
	var sources []string
	for i := 0; i < 8; i++ {
		id := fmt.Sprintf("source-%d", i)
		sources = append(sources, id)
		body := memoryJSON(t, map[string]any{"events": []memoryEvent{{ID: "fact", Message: rawMessage("user", "prism marker "+strings.Repeat("historical detail ", 90))}}})
		resp, data := g.request(t, httpRequest{method: http.MethodPost, path: "/v1/memory/sessions/" + id + "/events", key: testAPIKey, body: body})
		if resp.StatusCode != 200 {
			t.Fatalf("append source: %d %s", resp.StatusCode, data)
		}
	}
	body := memoryJSON(t, map[string]any{"model": "gemini-web", "memory_sources": sources, "messages": []json.RawMessage{
		rawMessage("system", "Keep the current request."), rawMessage("user", "Find prism marker."),
	}})
	resp, data := g.managedChat(t, "bounded", "many-sources", body)
	readCompletion(t, resp, data)
	if len(g.prompt(t)) > 4096 || !strings.Contains(g.prompt(t), "Find prism marker") {
		t.Fatal("sources multiplied the recall budget")
	}
}

func TestManagedLongToolLoopKeepsLaterUserTask(t *testing.T) {
	t.Setenv(maxPromptBytesEnv, "16384")
	g := startTestGateway(t, driverPlan{Reply: "Ready for the next task."})
	resp, data := g.managedChat(t, "task-loop", "intro", managedBody(t, rawMessage("user", "Initial project umbrella.")))
	readCompletion(t, resp, data)
	g.replan(t, driverPlan{Reply: boundCall("read", `{"path":"work.txt"}`)})
	resp, data = g.managedChat(t, "task-loop", "start-work", toolChat(fileToolDefinitions, "CURRENT_SUBTASK_951: follow the later user task until all results are verified."))
	choice := readCompletion(t, resp, data)
	for i := 0; i < 18; i++ {
		if len(choice.Message.ToolCalls) != 1 {
			t.Fatal("expected one next call")
		}
		message := json.RawMessage(memoryJSON(t, map[string]any{"role": "tool", "tool_call_id": choice.Message.ToolCalls[0].ID, "content": fmt.Sprintf("step-%d ", i) + strings.Repeat("exact tool output data ", 180)}))
		body := memoryJSON(t, map[string]any{"model": "gemini-web", "tools": json.RawMessage("[" + fileToolDefinitions + "]"), "messages": []json.RawMessage{message}})
		resp, data = g.managedChat(t, "task-loop", fmt.Sprintf("step-%d", i), body)
		choice = readCompletion(t, resp, data)
		if !strings.Contains(g.prompt(t), "CURRENT_SUBTASK_951") {
			t.Fatalf("later current task lost at tool step %d", i)
		}
	}
	state, err := loadManagedState(fixtureMemoryCore(t).managedJournal("task-loop"))
	if err != nil || state.Epoch < 2 {
		t.Fatalf("tool loop did not exercise rollover: %+v %v", state, err)
	}
}

func TestManagedPoolSharesMemoryAcrossAccountSwitchAndRemoval(t *testing.T) {
	p := startFixturePool(t, driverPlan{Reply: "first account saved reply"}, driverPlan{Reply: "second account reply"}, 1)
	firstBody := managedBody(t, rawMessage("user", "Remember pool code BERYL-872."))
	first, original := p.managedChat(t, "pooled", "pool-turn-1", firstBody)
	readCompletion(t, first, original)
	if first.Header.Get(poolAccountHeader) != "a" {
		t.Fatalf("first account: %v", first.Header)
	}
	second, data := p.managedChat(t, "pooled", "pool-turn-2", managedBody(t, rawMessage("user", "Continue with the pool code.")))
	readCompletion(t, second, data)
	if second.Header.Get(poolAccountHeader) != "b" || first.Header.Get("X-Gemination-Memory-Session") != second.Header.Get("X-Gemination-Memory-Session") || !strings.Contains(p.second.prompt(t), "BERYL-872") || !strings.Contains(p.second.prompt(t), "first account saved reply") {
		t.Fatalf("account switch lost shared session: %v %s", second.Header, p.second.prompt(t))
	}
	p.config.accounts = p.config.accounts[1:]
	server := httptest.NewServer(newGatewayPool(testAPIKey, p.config, p.settings, time.Now).handler())
	defer server.Close()
	p.testGateway.server = server
	replay, body := p.managedChat(t, "pooled", "pool-turn-1", firstBody)
	if replay.StatusCode != 200 || !bytes.Equal(body, original) || p.second.runs(t) != 1 {
		t.Fatalf("removed-member managed replay changed: %d %s", replay.StatusCode, body)
	}
	models, body := p.request(t, httpRequest{method: http.MethodGet, path: "/v1/sessions/pooled/models", key: testAPIKey})
	if models.StatusCode != 200 || !bytes.Contains(body, []byte("gemini-web")) {
		t.Fatalf("scoped model discovery: %d %s", models.StatusCode, body)
	}
}

func TestManagedInitialTaskRecallSurvivesRepeatedToolRollover(t *testing.T) {
	t.Setenv(maxPromptBytesEnv, "16384")
	g := startTestGateway(t, driverPlan{Reply: boundCall("read", `{"path":"prism.txt"}`)})
	core := fixtureMemoryCore(t)
	_, err := core.memory.append(context.Background(), "source-prism", []memoryEvent{{ID: "old-code", Message: rawMessage("user", "prism frozen code MUST-KEEP-FROZEN-827.")}})
	if err != nil {
		t.Fatal(err)
	}
	body := memoryJSON(t, map[string]any{"model": "gemini-web", "memory_sources": []string{"source-prism"}, "tools": json.RawMessage("[" + fileToolDefinitions + "]"), "messages": []json.RawMessage{rawMessage("user", "Complete prism frozen code validation.")}})
	resp, data := g.managedChat(t, "initial-loop", "initial", body)
	choice := readCompletion(t, resp, data)
	for i := 0; i < 30; i++ {
		if len(choice.Message.ToolCalls) != 1 {
			t.Fatal("expected one pending read")
		}
		tool := json.RawMessage(memoryJSON(t, map[string]any{"role": "tool", "tool_call_id": choice.Message.ToolCalls[0].ID, "content": strings.Repeat("unrelated tool output ", 200)}))
		body = memoryJSON(t, map[string]any{"model": "gemini-web", "tools": json.RawMessage("[" + fileToolDefinitions + "]"), "messages": []json.RawMessage{tool}})
		resp, data = g.managedChat(t, "initial-loop", fmt.Sprintf("loop-%d", i), body)
		choice = readCompletion(t, resp, data)
		if !strings.Contains(g.prompt(t), "MUST-KEEP-FROZEN-827") {
			t.Fatalf("frozen first-task recall lost at step %d", i)
		}
	}
	state, err := loadManagedState(core.managedJournal("initial-loop"))
	if err != nil || state.Epoch < 3 {
		t.Fatalf("expected several rollovers, epoch=%d err=%v", state.Epoch, err)
	}
}
