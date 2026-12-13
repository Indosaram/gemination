package main

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

func TestChatRejectsConcurrentDriverSubmission(t *testing.T) {
	entered := make(chan struct{}, 1)
	release := make(chan struct{})
	gate := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case entered <- struct{}{}:
		default:
		}
		select {
		case <-release:
			w.WriteHeader(http.StatusNoContent)
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(gate.Close)
	g := startTestGateway(t, driverPlan{Reply: "First reply.", GateURL: gate.URL})
	defer func() {
		select {
		case <-release:
		default:
			close(release)
		}
	}()
	first := g.makeRequest(t, httpRequest{method: http.MethodPost, path: chatPath, key: testAPIKey, body: validChat})
	type result struct {
		response *http.Response
		err      error
	}
	finished := make(chan result, 1)
	go func() {
		response, err := g.server.Client().Do(first)
		finished <- result{response: response, err: err}
	}()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("first driver did not open its local gate")
	}

	response, body := g.chat(t, validChat)
	assertAPIError(t, response, body, http.StatusTooManyRequests, "browser_busy")
	assertRetryHeaders(t, response, "", "false")
	response, body = g.chat(t, chatWithEffort(modelID, "high"))
	assertAPIError(t, response, body, http.StatusBadRequest, "invalid_request")
	close(release)

	select {
	case firstResult := <-finished:
		if firstResult.err != nil {
			t.Fatal(firstResult.err)
		}
		defer firstResult.response.Body.Close()
		body, err := io.ReadAll(firstResult.response.Body)
		if err != nil {
			t.Fatal(err)
		}
		choice := readCompletion(t, firstResult.response, body)
		if choice.Message.Content == nil || *choice.Message.Content != "First reply." {
			t.Fatalf("first request content = %+v", choice.Message)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("first request did not finish after release")
	}
}

// Gateways that share an account and state directory hold one account lock. An
// overlapping request answers like a busy gateway before any driver starts.
func TestChatRefusesWhileAnotherGatewayHoldsTheAccount(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: "Sent after release."})
	driver, err := driverFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	lease, err := driver.acquireAccount()
	if err != nil {
		t.Fatal(err)
	}
	response, body := g.chat(t, validChat)
	assertAPIError(t, response, body, http.StatusTooManyRequests, "browser_busy")
	assertRetryHeaders(t, response, "", "false")
	g.assertNoDriver(t)
	if err := lease.Close(); err != nil {
		t.Fatal(err)
	}
	response, body = g.chat(t, validChat)
	if response.StatusCode != http.StatusOK || g.runs(t) != 1 {
		t.Fatalf("after release: status %d, runs %d, body %s", response.StatusCode, g.runs(t), body)
	}
}

func TestDriverReceivesCancellationBeforeItExits(t *testing.T) {
	t.Run("client disconnect", func(t *testing.T) { checkCanceledDriver(t, 0, context.Canceled) })
	t.Run("Google refusal while cleaning up", func(t *testing.T) { checkCanceledDriver(t, driverSorryExit, errDriverSorry) })
}

func checkCanceledDriver(t *testing.T, exitCode int, want error) {
	t.Helper()
	g := startTestGateway(t, driverPlan{UntilParentCloses: true, ExitCode: exitCode})
	d, err := driverFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	lease, err := d.acquireAccount()
	if err != nil {
		t.Fatal(err)
	}
	defer lease.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	finished := make(chan error, 1)
	go func() {
		_, err := d.run(ctx, driverInput{Prompt: "fixture", CooldownPath: googleCooldownPath(os.Getenv("XDG_STATE_HOME"))}, lease)
		finished <- err
	}()
	for {
		if _, err := os.Stat(g.scriptPath + ".waiting-cancel"); err == nil {
			break
		}
		select {
		case err := <-finished:
			t.Fatalf("driver exited before cancellation: %v", err)
		case <-ctx.Done():
			t.Fatal("driver did not start listening for cancellation")
		case <-time.After(10 * time.Millisecond):
		}
	}
	cancel()
	select {
	case err := <-finished:
		if !errors.Is(err, want) {
			t.Fatalf("canceled request returned %v, want %v", err, want)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("driver did not exit after cleanup")
	}
	if _, err := os.Stat(g.scriptPath + ".cancel-cleaned"); err != nil {
		t.Fatal("driver never completed cleanup", err)
	}
}

func TestVerifiedToolReplyDoesNotRequireAnotherReceipt(t *testing.T) {
	history := []requestMessage{{Role: "user", Content: "Inspect the fixture files"}}
	g := startTestGateway(t, receiptPlan(1, boundCall("read", `{"path":"a.txt"}`)))
	response, body := g.sendChat(t, receiptChat(history))
	first := issuedCalls(t, response, body, 1)
	history = append(history, first, requestMessage{Role: "tool", ToolCallID: first.ToolCalls[0].ID, Content: "first result"})
	secondPlan := receiptPlan(2, boundCall("read", `{"path":"b.txt"}`))
	secondPlan.UnavailableForNextTurn = true
	g.replan(t, secondPlan)
	response, body = g.sendChat(t, receiptChat(history))
	second := issuedCalls(t, response, body, 1)
	if g.continuation(t) == nil {
		t.Fatal("expected the verified saved turn")
	}
	history = append(history, second, requestMessage{Role: "tool", ToolCallID: second.ToolCalls[0].ID, Content: "second result"})
	g.replan(t, driverPlan{Reply: "Done."})
	response, body = g.sendChat(t, receiptChat(history))
	readCompletion(t, response, body)
	if g.continuation(t) != nil || !strings.Contains(g.prompt(t), "first result") {
		t.Fatal("next turn did not replay full public history")
	}
}

func TestDriverErrorsAreBoundedAndRedactedBeforeStreaming(t *testing.T) {
	t.Setenv(browserTimeoutEnv, "")
	const privateReply = "private fixture browser reply"
	tests := []struct {
		name string
		plan driverPlan
	}{
		{"malformed driver output", driverPlan{RawReply: privateReply}},
		{"driver output with three sends", driverPlan{RawReply: `{"text":"` + privateReply + `","sends":3,"lastSendAgeMs":0}`}},
		{"driver output without sends", driverPlan{RawReply: `{"text":"` + privateReply + `","lastSendAgeMs":0}`}},
		{"driver output without send timing", driverPlan{RawReply: `{"text":"` + privateReply + `","sends":1}`}},
		{"driver output with negative send age", driverPlan{RawReply: `{"text":"` + privateReply + `","sends":1,"lastSendAgeMs":-1}`}},
		{"driver output with send age beyond the timeout", driverPlan{RawReply: `{"text":"` + privateReply + `","sends":1,"lastSendAgeMs":120001}`}},
		{"driver output with a malformed mode ID", driverPlan{RawReply: `{"text":"` + privateReply + `","sends":1,"lastSendAgeMs":0,"models":[{"id":"zz","label":"Quick"}]}`}},
		{"driver output with a blank mode label", driverPlan{RawReply: `{"text":"` + privateReply + `","sends":1,"lastSendAgeMs":0,"models":[{"id":"2222222222222222","label":" "}]}`}},
		{"driver output with an empty mode list", driverPlan{RawReply: `{"text":"` + privateReply + `","sends":1,"lastSendAgeMs":0,"models":[]}`}},
		{"driver output with an unknown mode field", driverPlan{RawReply: `{"text":"` + privateReply + `","sends":1,"lastSendAgeMs":0,"models":[{"id":"2222222222222222","label":"Quick","extra":1}]}`}},
		{"driver output with a blank thinking level", driverPlan{RawReply: `{"text":"` + privateReply + `","sends":1,"lastSendAgeMs":0,"models":[{"id":"2222222222222222","label":"Quick","thinking":["Low"," "]}]}`}},
		{"driver output with thinking levels that are not a list", driverPlan{RawReply: `{"text":"` + privateReply + `","sends":1,"lastSendAgeMs":0,"models":[{"id":"2222222222222222","label":"Quick","thinking":"Low"}]}`}},
		{"oversized driver output", driverPlan{Overflow: true}},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			g := startTestGateway(t, test.plan)
			input := strings.TrimSuffix(validChat, "}") + `,"stream":true}`
			response, body := g.chat(t, input)
			assertAPIError(t, response, body, http.StatusBadGateway, "browser_failed")
			if response.Header.Get("Content-Type") != "application/json" ||
				strings.Contains(string(body), privateReply) || strings.Contains(string(body), "What is next?") {
				t.Fatalf("unredacted or streamed driver failure = %q", body)
			}
		})
	}
}

func TestDriverTimeoutExitIsGatewayTimeout(t *testing.T) {
	tests := []struct {
		exit   int
		status int
		code   string
	}{
		{driverTimeoutExit, http.StatusGatewayTimeout, "browser_timeout"},
		{1, http.StatusBadGateway, "browser_failed"},
		{driverModelMismatchExit, http.StatusUnprocessableEntity, "web_model_mismatch"},
		{driverScriptsBlockedExit, http.StatusBadGateway, "aside_scripts_blocked"},
		{driverLaunchExit, http.StatusServiceUnavailable, "browser_launch_failed"},
		{driverLoginExit, http.StatusForbidden, "browser_login_required"},
		{driverProfileExit, http.StatusServiceUnavailable, "browser_profile_refused"},
	}
	for _, test := range tests {
		g := startTestGateway(t, driverPlan{Reply: "unused", ExitCode: test.exit})
		response, body := g.chat(t, validChat)
		assertAPIError(t, response, body, test.status, test.code)
		// A failed browser session may have sent the prompt, so the client must not send it again.
		assertRetryHeaders(t, response, "", "false")
	}
}
