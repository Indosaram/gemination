package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func (g testGateway) keyedChat(t *testing.T, key, body string) (*http.Response, []byte) {
	t.Helper()
	req := g.makeRequest(t, httpRequest{method: http.MethodPost, path: chatPath, key: testAPIKey, body: body})
	req.Header.Set(idempotencyHeader, key)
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

func fixtureRequestJournal(t *testing.T) requestJournal {
	t.Helper()
	driver, err := driverFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	settings, err := gatewaySettingsFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	return newRequestJournal(settings.traffic.stateDir, driver.accountLock, sha256.Sum256([]byte(testAPIKey)))
}

func TestIdempotencyReplaysExactToolCallsAcrossGatewayRestart(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: boundCall("read", `{"path":"private-project.txt"}`)})
	request := toolChat(fileToolDefinitions, "Read private-project.txt exactly once.")
	first, original := g.keyedChat(t, "logical-turn-1", request)
	choice := readCompletion(t, first, original)
	if len(choice.Message.ToolCalls) != 1 || first.Header.Get("X-Gemination-Idempotency") != "recorded" {
		t.Fatalf("first completion = %s headers=%v", original, first.Header)
	}
	g.replan(t, driverPlan{Reply: "This generation must never run."})
	restarted := g.sibling(t, time.Now, testProfile, testAccount)
	again, replay := restarted.keyedChat(t, "logical-turn-1", request)
	if again.StatusCode != http.StatusOK || !bytes.Equal(original, replay) || again.Header.Get("X-Gemination-Idempotency") != "replayed" {
		t.Fatalf("replay changed: %d %s vs %s", again.StatusCode, replay, original)
	}
	if g.runs(t) != 1 || strings.TrimSpace(g.allowResend(t)) != "false" {
		t.Fatalf("driver runs=%d allowResend=%q", g.runs(t), g.allowResend(t))
	}
	journal := fixtureRequestJournal(t)
	disk, err := os.ReadFile(filepath.Join(journal.dir, journal.recordName("logical-turn-1")))
	if err != nil {
		t.Fatal(err)
	}
	for _, secret := range []string{"private-project.txt", "Read private-project", "logical-turn-1", testAPIKey, choice.Message.ToolCalls[0].ID} {
		if bytes.Contains(disk, []byte(secret)) {
			t.Fatalf("journal leaked plaintext %q", secret)
		}
	}
}

func TestIdempotencySSEReplaysWithoutEarlyKeepalive(t *testing.T) {
	t.Setenv(streamKeepaliveEnv, "5ms")
	release := make(chan struct{})
	var releaseOnce sync.Once
	releaseGate := func() { releaseOnce.Do(func() { close(release) }) }
	started := make(chan struct{})
	gate := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		close(started)
		<-release
		w.WriteHeader(http.StatusNoContent)
	}))
	defer gate.Close()
	defer releaseGate()
	g := startTestGateway(t, driverPlan{Reply: boundCall("read", `{"path":"x.txt"}`), GateURL: gate.URL})
	request := strings.TrimSuffix(toolChat(fileToolDefinitions, "Read x.txt."), "}") + `,"stream":true,"stream_options":{"include_usage":true}}`
	type result struct {
		response *http.Response
		body     []byte
		err      error
	}
	done := make(chan result, 1)
	req := g.makeRequest(t, httpRequest{method: http.MethodPost, path: chatPath, key: testAPIKey, body: request})
	req.Header.Set(idempotencyHeader, "stream-turn")
	go func() {
		res, err := g.server.Client().Do(req)
		if err != nil {
			done <- result{err: err}
			return
		}
		data, err := io.ReadAll(res.Body)
		res.Body.Close()
		done <- result{res, data, err}
	}()
	<-started
	select {
	case early := <-done:
		releaseGate()
		t.Fatalf("keyed response escaped before commit: %+v", early)
	case <-time.After(30 * time.Millisecond):
	}
	releaseGate()
	first := <-done
	if first.err != nil || first.response.StatusCode != http.StatusOK {
		t.Fatalf("first stream: %+v", first)
	}
	if bytes.Contains(first.body, []byte(": ping")) || !bytes.Contains(first.body, []byte(`"tool_calls"`)) || !bytes.HasSuffix(first.body, []byte("data: [DONE]\n\n")) {
		t.Fatalf("invalid committed SSE: %s", first.body)
	}
	again, replay := g.keyedChat(t, "stream-turn", request)
	if again.StatusCode != http.StatusOK || !bytes.Equal(first.body, replay) || g.runs(t) != 1 {
		t.Fatalf("SSE replay=%d %s runs=%d", again.StatusCode, replay, g.runs(t))
	}
}

func TestIdempotencyRejectsKeyReuseWithDifferentRequest(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: "First."})
	response, body := g.keyedChat(t, "reuse", validChat)
	readCompletion(t, response, body)
	var changed map[string]any
	if err := json.Unmarshal([]byte(validChat), &changed); err != nil {
		t.Fatal(err)
	}
	changed["temperature"] = 0.7
	data, _ := json.Marshal(changed)
	response, body = g.keyedChat(t, "reuse", string(data))
	assertAPIError(t, response, body, http.StatusConflict, "idempotency_key_conflict")
	if g.runs(t) != 1 {
		t.Fatalf("conflicting request dispatched: %d runs", g.runs(t))
	}
	response, body = g.keyedChat(t, "new-logical-intent", validChat)
	readCompletion(t, response, body)
	if g.runs(t) != 2 {
		t.Fatal("a new logical request must not be content-deduplicated")
	}
}

func TestIdempotencyIgnoresWhitespaceButPreservesOrderCaseAndDuplicates(t *testing.T) {
	left := `{"model":"gemini-web","messages":[{"role":"user","content":"hi"}],"metadata":{"X":1,"y":2}}`
	right := " { \"model\": \"gemini-web\", \"messages\": [{\"role\": \"user\", \"content\":\"hi\"}], \"metadata\": {\"X\": 1, \"y\": 2} } "
	a, err := idempotencyFingerprint("POST", chatPath, []byte(left))
	if err != nil {
		t.Fatal(err)
	}
	b, err := idempotencyFingerprint("POST", chatPath, []byte(right))
	if err != nil || a != b {
		t.Fatalf("canonical request differs: %s %s %v", a, b, err)
	}
	c, err := idempotencyFingerprint("POST", chatPath, []byte(strings.Replace(left, `"X"`, `"x"`, 1)))
	if err != nil || a == c {
		t.Fatal("case-sensitive input changed without a fingerprint change")
	}
	reordered := `{"metadata":{"X":1,"y":2},"model":"gemini-web","messages":[{"role":"user","content":"hi"}]}`
	d, err := idempotencyFingerprint("POST", chatPath, []byte(reordered))
	if err != nil || a == d {
		t.Fatal("member order must be bound to request identity")
	}
	for _, invalid := range []string{
		`{"model":"a","model":"b"}`,
		`{"metadata":{"x":1,"x":2}}`,
		`{"model":"a"}{}`,
		`{"messages":` + strings.Repeat("[", 130) + "0" + strings.Repeat("]", 130) + "}",
	} {
		if _, err := idempotencyFingerprint("POST", chatPath, []byte(invalid)); err == nil {
			t.Fatalf("accepted ambiguous or excessive JSON: %.120s", invalid)
		}
	}
}

func TestIdempotencyCaseFoldedTypedFieldsCannotCollide(t *testing.T) {
	for _, pair := range [][2]string{
		{
			`{"model":"gemini-web","messages":[{"role":"user","content":"hi"}],"stream":false,"STREAM":true}`,
			`{"model":"gemini-web","messages":[{"role":"user","content":"hi"}],"STREAM":true,"stream":false}`,
		},
		{
			`{"model":"gemini-web","messages":[{"role":"user","content":"first","CONTENT":"last"}]}`,
			`{"model":"gemini-web","messages":[{"role":"user","CONTENT":"last","content":"first"}]}`,
		},
	} {
		g := startTestGateway(t, driverPlan{Reply: "One generation."})
		response, body := g.keyedChat(t, "typed-alias", pair[0])
		if response.StatusCode != http.StatusOK {
			t.Fatalf("first request: %d %s", response.StatusCode, body)
		}
		response, body = g.keyedChat(t, "typed-alias", pair[1])
		assertAPIError(t, response, body, http.StatusConflict, "idempotency_key_conflict")
		if g.runs(t) != 1 {
			t.Fatal("case-folded changed request was dispatched")
		}
	}
}

func TestIdempotencyProvenNoSendDoesNotLeaveUnknownMarker(t *testing.T) {
	for _, exit := range []int{driverProfileExit, driverLaunchExit, driverModelMismatchExit} {
		t.Run(fmt.Sprint(exit), func(t *testing.T) {
			g := startTestGateway(t, driverPlan{ExitCode: exit})
			response, _ := g.keyedChat(t, "not-dispatched", validChat)
			if response.StatusCode < 400 {
				t.Fatal("expected driver refusal")
			}
			journal := fixtureRequestJournal(t)
			record, err := journal.load(journal.recordName("not-dispatched"))
			if err != nil || record != nil {
				t.Fatalf("no-send left marker: %+v %v", record, err)
			}
			g.replan(t, driverPlan{Reply: "Recovered."})
			response, body := g.keyedChat(t, "not-dispatched", validChat)
			readCompletion(t, response, body)
			if g.runs(t) != 2 {
				t.Fatal("same key did not recover after a proven no-send failure")
			}
		})
	}
}

func TestIdempotencyUnknownOutcomeIsNeverResent(t *testing.T) {
	g := startTestGateway(t, driverPlan{ExitCode: 1})
	first, body := g.keyedChat(t, "uncertain", validChat)
	assertAPIError(t, first, body, http.StatusBadGateway, "browser_failed")
	if first.Header.Get("X-Gemination-Idempotency") != "unknown" || first.Header.Get("X-Should-Retry") != "false" {
		t.Fatalf("uncertain dispatch headers: %v", first.Header)
	}
	g.replan(t, driverPlan{Reply: "This must never run."})
	restarted := g.sibling(t, time.Now, testProfile, testAccount)
	again, body := restarted.keyedChat(t, "uncertain", validChat)
	assertAPIError(t, again, body, http.StatusConflict, "idempotency_outcome_unknown")
	if g.runs(t) != 1 {
		t.Fatalf("uncertain dispatch repeated: %d", g.runs(t))
	}
}

func TestIdempotencyPreDispatchFailureDoesNotReserveTheKey(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: "Fixed."})
	response, body := g.keyedChat(t, "not-sent", `{"model":"gemini-web","messages":[]}`)
	assertAPIError(t, response, body, http.StatusBadRequest, "invalid_request")
	g.assertNoDriver(t)
	response, body = g.keyedChat(t, "not-sent", validChat)
	readCompletion(t, response, body)
	if g.runs(t) != 1 {
		t.Fatal("corrected pre-dispatch request did not run once")
	}
}

func TestIdempotencyCachesKnownInvalidToolReply(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: "No tool."})
	request := strings.TrimSuffix(toolChat(fileToolDefinitions, "Read x."), "}") + `,"tool_choice":"required"}`
	first, original := g.keyedChat(t, "invalid-tool", request)
	assertAPIError(t, first, original, http.StatusBadGateway, "invalid_browser_tool_reply")
	again, replay := g.keyedChat(t, "invalid-tool", request)
	if again.StatusCode != first.StatusCode || !bytes.Equal(original, replay) || g.runs(t) != 1 {
		t.Fatalf("known failed generation repeated: %d %s", again.StatusCode, replay)
	}
	if again.Header.Get("X-Should-Retry") != "false" {
		t.Fatal("terminal saved errors must not invite another automatic generation")
	}
}

func TestIdempotencyConcurrentDuplicateDoesNotDispatchAgain(t *testing.T) {
	release := make(chan struct{})
	var releaseOnce sync.Once
	releaseGate := func() { releaseOnce.Do(func() { close(release) }) }
	started := make(chan struct{})
	gate := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		close(started)
		<-release
		w.WriteHeader(http.StatusNoContent)
	}))
	defer gate.Close()
	defer releaseGate()
	g := startTestGateway(t, driverPlan{Reply: "Once.", GateURL: gate.URL})
	req := g.makeRequest(t, httpRequest{method: http.MethodPost, path: chatPath, key: testAPIKey, body: validChat})
	req.Header.Set(idempotencyHeader, "concurrent")
	done := make(chan error, 1)
	go func() {
		response, err := g.server.Client().Do(req)
		if err == nil {
			_, err = io.Copy(io.Discard, response.Body)
			response.Body.Close()
		}
		done <- err
	}()
	<-started
	response, body := g.keyedChat(t, "concurrent", validChat)
	assertAPIError(t, response, body, http.StatusConflict, "idempotency_in_progress")
	releaseGate()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if g.runs(t) != 1 {
		t.Fatalf("concurrent request ran %d times", g.runs(t))
	}
}

type disconnectedResponse struct {
	headers     http.Header
	writes      int
	beforeWrite func([]byte)
}

func (w *disconnectedResponse) Header() http.Header { return w.headers }
func (w *disconnectedResponse) WriteHeader(int)     {}
func (w *disconnectedResponse) Write(data []byte) (int, error) {
	w.writes++
	if w.beforeWrite != nil {
		w.beforeWrite(data)
	}
	return 0, errors.New("client disconnected")
}

func TestIdempotencyCommitPrecedesFailedNetworkDelivery(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: "Recover this completed result."})
	req := g.makeRequest(t, httpRequest{method: http.MethodPost, path: chatPath, key: testAPIKey, body: validChat})
	req.Header.Set(idempotencyHeader, "lost-delivery")
	dropped := &disconnectedResponse{headers: make(http.Header)}
	journal := fixtureRequestJournal(t)
	dropped.beforeWrite = func(data []byte) {
		record, err := journal.load(journal.recordName("lost-delivery"))
		if err != nil || record == nil || record.Response == nil || !bytes.Equal(data, record.Response.Body) {
			t.Fatalf("network delivery preceded a committed response: %+v %v", record, err)
		}
	}
	g.server.Config.Handler.ServeHTTP(dropped, req)
	if dropped.writes != 1 {
		t.Fatalf("expected failed delivery, writes=%d", dropped.writes)
	}
	response, body := g.keyedChat(t, "lost-delivery", validChat)
	choice := readCompletion(t, response, body)
	if choice.Message.Content == nil || *choice.Message.Content != "Recover this completed result." || response.Header.Get("X-Gemination-Idempotency") != "replayed" || g.runs(t) != 1 {
		t.Fatalf("lost delivery was regenerated: %s runs=%d", body, g.runs(t))
	}
}

func TestIdempotencyRejectsAmbiguousHeadersAndTamperedRecord(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: "Private output."})
	for _, keys := range [][]string{{""}, {"has space"}, {strings.Repeat("a", 129)}, {"one", "two"}} {
		req := g.makeRequest(t, httpRequest{method: http.MethodPost, path: chatPath, key: testAPIKey, body: validChat})
		req.Header[idempotencyHeader] = keys
		response, err := g.server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(response.Body)
		response.Body.Close()
		assertAPIError(t, response, body, http.StatusBadRequest, "invalid_request")
	}
	g.assertNoDriver(t)
	response, body := g.keyedChat(t, "tamper", validChat)
	readCompletion(t, response, body)
	journal := fixtureRequestJournal(t)
	path := filepath.Join(journal.dir, journal.recordName("tamper"))
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	data[len(data)-1] ^= 1
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	response, body = g.keyedChat(t, "tamper", validChat)
	assertAPIError(t, response, body, http.StatusServiceUnavailable, "idempotency_store_unavailable")
	if g.runs(t) != 1 {
		t.Fatal("tampered record caused a new dispatch")
	}
}

func TestIdempotencyCanceledBeforeDispatchHasNoPendingMarker(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: "unused"})
	req := g.makeRequest(t, httpRequest{method: http.MethodPost, path: chatPath, key: testAPIKey, body: validChat})
	req.Header.Set(idempotencyHeader, "canceled-before-send")
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	recorder := httptest.NewRecorder()
	g.server.Config.Handler.ServeHTTP(recorder, req.WithContext(ctx))
	g.assertNoDriver(t)
	journal := fixtureRequestJournal(t)
	record, err := journal.load(journal.recordName("canceled-before-send"))
	if err != nil || record != nil {
		t.Fatalf("canceled pre-send request reserved a key: %+v %v", record, err)
	}
}

func TestIdempotencyKeyedStreamReplaysKnownGenerationErrorsAsJSON(t *testing.T) {
	for _, test := range []struct{ name, request, reply, code string }{
		{
			"required tool",
			strings.TrimSuffix(toolChat(fileToolDefinitions, "Read x."), "}") + `,"stream":true,"tool_choice":"required"}`,
			"No tool call.", "invalid_browser_tool_reply",
		},
		{
			"structured JSON",
			strings.TrimSuffix(validChat, "}") + `,"stream":true,"response_format":{"type":"json_object"}}`,
			"Not a JSON object.", "invalid_browser_json_reply",
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			t.Setenv(streamKeepaliveEnv, "5ms")
			gate := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				// A non-keyed SSE would already have sent keepalives by this point.
				time.Sleep(15 * time.Millisecond)
				w.WriteHeader(http.StatusNoContent)
			}))
			defer gate.Close()
			g := startTestGateway(t, driverPlan{Reply: test.reply, GateURL: gate.URL})
			first, original := g.keyedChat(t, "known-stream-error", test.request)
			assertAPIError(t, first, original, http.StatusBadGateway, test.code)
			if first.Header.Get("Content-Type") != "application/json" ||
				first.Header.Get("X-Gemination-Idempotency") != "recorded" ||
				first.Header.Get("X-Should-Retry") != "false" ||
				bytes.Contains(original, []byte("data:")) {
				t.Fatalf("terminal error became a successful SSE: headers=%v body=%s", first.Header, original)
			}
			g.replan(t, driverPlan{Reply: "This generation must not run."})
			again, replay := g.keyedChat(t, "known-stream-error", test.request)
			if again.StatusCode != first.StatusCode || !bytes.Equal(original, replay) ||
				again.Header.Get("Content-Type") != "application/json" ||
				again.Header.Get("X-Gemination-Idempotency") != "replayed" ||
				again.Header.Get("X-Should-Retry") != "false" || g.runs(t) != 1 {
				t.Fatalf("terminal streamed error was not replayed: status=%d headers=%v body=%s runs=%d",
					again.StatusCode, again.Header, replay, g.runs(t))
			}
		})
	}
}
