package main

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestTwoUnitAndZeroMiddleCompaction(t *testing.T) {
	t.Setenv(maxPromptBytesEnv, "6144")
	t.Setenv(contextCompactionEnv, "auto")
	call := func(id, file string) map[string]any {
		return map[string]any{"id": id, "type": "function", "function": map[string]any{"name": "read", "arguments": `{"path":"` + file + `"}`}}
	}
	cases := []struct {
		name     string
		messages []map[string]any
	}{
		{"two-unit user plus tool", []map[string]any{
			{"role": "user", "content": "Inspect big output"},
			{"role": "assistant", "content": nil, "tool_calls": []any{call("c1", "a.log")}},
			{"role": "tool", "tool_call_id": "c1", "content": strings.Repeat("Z", 12000)},
		}},
		{"zero-middle system user plus tool", []map[string]any{
			{"role": "system", "content": "Be terse."},
			{"role": "user", "content": "Inspect big output"},
			{"role": "assistant", "content": nil, "tool_calls": []any{call("c2", "b.log")}},
			{"role": "tool", "tool_call_id": "c2", "content": strings.Repeat("W", 12000)},
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			g := startTestGateway(t, driverPlan{Reply: "Shrunk ok."})
			resp, body := g.sendChat(t, map[string]any{
				"model": "gemini-web", "messages": tc.messages, "tools": json.RawMessage("[" + fileToolDefinitions + "]"),
			})
			choice := readCompletion(t, resp, body)
			if choice.Message.Content == nil || *choice.Message.Content != "Shrunk ok." {
				t.Fatalf("unexpected reply = %+v", choice)
			}
			if resp.Header.Get("X-Gemination-Compacted-Turns") != "" {
				t.Fatalf("expected no compacted-turns header on 0-middle trim, got %q", resp.Header.Get("X-Gemination-Compacted-Turns"))
			}
			prompt := g.prompt(t)
			if len(prompt) > 6144 || !strings.Contains(prompt, "...[tool output truncated]") || strings.Contains(prompt, "<gemination-context-memory") {
				t.Fatalf("unexpected prompt len=%d", len(prompt))
			}
		})
	}
}

func TestStructuredResponseFormatAndToolInteraction(t *testing.T) {
	gBad := startTestGateway(t, driverPlan{Reply: "unused"})
	for _, rf := range []any{
		map[string]any{"type": "xml"},
		map[string]any{"type": "json_object", "json_schema": map[string]any{"name": "x", "schema": map[string]any{"type": "object"}}},
		map[string]any{"type": "json_schema", "json_schema": map[string]any{"name": "", "schema": map[string]any{"type": "object"}}},
		map[string]any{"type": "json_schema", "json_schema": map[string]any{"name": "x", "schema": "not-an-object"}},
	} {
		resp, body := gBad.sendChat(t, map[string]any{"model": "gemini-web", "messages": []any{map[string]any{"role": "user", "content": "hi"}}, "response_format": rf})
		assertAPIError(t, resp, body, http.StatusBadRequest, "invalid_request")
	}
	gBad.assertNoDriver(t)

	gObj := startTestGateway(t, receiptPlan(1, "```json\n{\"ok\":true,\"note\":\"fenced\"}\n```"))
	objRF := map[string]any{"type": "json_object"}
	resp, body := gObj.sendChat(t, map[string]any{"model": "gemini-web", "messages": []any{map[string]any{"role": "user", "content": "Return JSON"}}, "response_format": objRF})
	choice := readCompletion(t, resp, body)
	if choice.Message.Content == nil || *choice.Message.Content != `{"ok":true,"note":"fenced"}` || !strings.Contains(gObj.prompt(t), "[Output constraint]") {
		t.Fatalf("json_object turn 1 = %+v prompt=%q", choice, gObj.prompt(t))
	}
	gObj.replan(t, receiptPlan(2, `[1, 2, 3]`))
	followHistory := []any{
		map[string]any{"role": "user", "content": "Return JSON"},
		map[string]any{"role": "assistant", "content": `{"ok":true,"note":"fenced"}`},
		map[string]any{"role": "user", "content": "Follow up JSON"},
	}
	resp, body = gObj.sendChat(t, map[string]any{"model": "gemini-web", "messages": followHistory, "response_format": objRF})
	assertAPIError(t, resp, body, http.StatusBadGateway, "invalid_browser_json_reply")
	if !strings.Contains(gObj.prompt(t), "[Output constraint]") {
		t.Fatalf("missing output constraint on continuation prompt: %q", gObj.prompt(t))
	}

	schemaRF := map[string]any{"type": "json_schema", "json_schema": map[string]any{
		"name": "status_report", "strict": true,
		"schema": map[string]any{
			"type": "object", "additionalProperties": false, "required": []string{"ok", "count"},
			"properties": map[string]any{"ok": map[string]any{"type": "boolean"}, "count": map[string]any{"type": "integer", "minimum": 1}},
		},
	}}
	gSchema := startTestGateway(t, driverPlan{Reply: boundCall("read", `{"path":"x.txt"}`)})
	resp, body = gSchema.sendChat(t, map[string]any{
		"model": "gemini-web", "messages": []any{map[string]any{"role": "user", "content": "Read x.txt then summarize"}},
		"tools": json.RawMessage("[" + fileToolDefinitions + "]"), "response_format": schemaRF,
	})
	if tc := readCompletion(t, resp, body); tc.FinishReason != "tool_calls" || len(tc.Message.ToolCalls) != 1 {
		t.Fatalf("expected tool_calls turn to bypass JSON check, got %+v", tc)
	}
	gSchema.replan(t, driverPlan{Reply: `{"ok":true,"count":0}`})
	resp, body = gSchema.sendChat(t, map[string]any{"model": "gemini-web", "messages": []any{map[string]any{"role": "user", "content": "Summarize"}}, "response_format": schemaRF})
	assertAPIError(t, resp, body, http.StatusBadGateway, "invalid_browser_json_reply")
	gSchema.replan(t, driverPlan{Reply: `{"ok":true,"count":3}`})
	resp, body = gSchema.sendChat(t, map[string]any{"model": "gemini-web", "messages": []any{map[string]any{"role": "user", "content": "Summarize"}}, "response_format": schemaRF})
	if okChoice := readCompletion(t, resp, body); okChoice.Message.Content == nil || *okChoice.Message.Content != `{"ok":true,"count":3}` {
		t.Fatalf("valid json_schema = %+v", okChoice)
	}
}

func TestStreamKeepaliveEnvAndSSEPings(t *testing.T) {
	_ = startTestGateway(t, driverPlan{})
	for _, off := range []string{"0", "off", "0s"} {
		t.Setenv(streamKeepaliveEnv, off)
		if cfg, err := gatewaySettingsFromEnv(); err != nil || cfg.streamKeepalive != 0 {
			t.Fatalf("expected disabled keepalive for %q, got %v err=%v", off, cfg.streamKeepalive, err)
		}
	}
	for _, bad := range []string{"1ms", "-1s", "bogus"} {
		t.Setenv(streamKeepaliveEnv, bad)
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		if err := run(ctx, 0); err == nil || !strings.Contains(err.Error(), streamKeepaliveEnv) {
			t.Fatalf("expected startup error for %q, got %v", bad, err)
		}
	}
	t.Setenv(streamKeepaliveEnv, "15ms")
	for _, tc := range []struct {
		name, wantSub string
		exitCode      int
	}{
		{"keeps stream alive then delivers content", `"Stream ok."`, 0},
		{"emits sse error when driver fails after ping", `"error"`, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			gateHit, release, released := make(chan struct{}), make(chan struct{}), false
			releaseGate := func() {
				if !released { released = true; close(release) }
			}
			defer releaseGate()
			gate := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				close(gateHit)
				<-release
				w.WriteHeader(http.StatusNoContent)
			}))
			t.Cleanup(gate.Close)
			g := startTestGateway(t, driverPlan{GateURL: gate.URL, Reply: "Stream ok.", ExitCode: tc.exitCode})
			req := g.makeRequest(t, httpRequest{method: http.MethodPost, path: chatPath, key: testAPIKey, body: strings.TrimSuffix(validChat, "}") + `,"stream":true}`})
			resp, err := g.server.Client().Do(req)
			if err != nil { t.Fatal(err) }
			defer resp.Body.Close()
			if resp.StatusCode != http.StatusOK || resp.Header.Get("X-Gemination-Continuation") != "new" {
				t.Fatalf("status/header = %d %q", resp.StatusCode, resp.Header.Get("X-Gemination-Continuation"))
			}
			<-gateHit
			reader, sawPing := bufio.NewReader(resp.Body), false
			for range 6 {
				line, readErr := reader.ReadString('\n')
				if strings.HasPrefix(line, ": ping") { sawPing = true; break }
				if readErr != nil { t.Fatalf("stream ended before ping: err=%v", readErr) }
			}
			if !sawPing { t.Fatal("expected SSE keepalive ping while driver was gated") }
			releaseGate()
			trailing, _ := io.ReadAll(reader)
			if !strings.Contains(string(trailing), tc.wantSub) {
				t.Fatalf("expected %q in trailing stream body, got %q", tc.wantSub, string(trailing))
			}
		})
	}
}

// A structured reply must be exactly one JSON value. Text, a second value or a
// comment after it fails the request instead of reaching the client as content
// that does not parse.
func TestStructuredReplyRejectsContentAfterTheJSON(t *testing.T) {
	objRF := map[string]any{"type": "json_object"}
	schemaRF := map[string]any{"type": "json_schema", "json_schema": map[string]any{
		"name": "status_report",
		"schema": map[string]any{
			"type": "object", "required": []string{"ok"},
			"properties": map[string]any{"ok": map[string]any{"type": "boolean"}},
		},
	}}
	for _, tc := range []struct {
		name, reply string
		rf          map[string]any
	}{
		{"text after the object", "{\"ok\":true}\nHope this helps!", objRF},
		{"a second JSON value", `{"ok":true}{"ok":false}`, objRF},
		{"a comment after the JSON in a fenced block", "```json\n{\"ok\":true}\n// note\n```", objRF},
		{"text after a schema-valid object", `{"ok":true} Let me know if you need more.`, schemaRF},
	} {
		t.Run(tc.name, func(t *testing.T) {
			g := startTestGateway(t, driverPlan{Reply: tc.reply})
			resp, body := g.sendChat(t, map[string]any{
				"model": "gemini-web", "messages": []any{map[string]any{"role": "user", "content": "Return JSON"}},
				"response_format": tc.rf,
			})
			assertAPIError(t, resp, body, http.StatusBadGateway, "invalid_browser_json_reply")
		})
	}
}

// Keepalive sends the 200 status early, so an error after the first ping loses
// its status and no-retry headers. It stays off unless the operator sets it.
func TestStreamKeepaliveIsOffByDefault(t *testing.T) {
	_ = startTestGateway(t, driverPlan{})
	t.Setenv(streamKeepaliveEnv, "")
	if cfg, err := gatewaySettingsFromEnv(); err != nil || cfg.streamKeepalive != 0 {
		t.Fatalf("default keepalive = %v err=%v, want off", cfg.streamKeepalive, err)
	}
}
