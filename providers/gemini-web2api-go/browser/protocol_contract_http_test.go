package main

import (
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/remorser58/gemination/providers/gemini-web2api-go/browser/internal/app"
)

func protocolReadCall(id, path string) app.ToolCall {
	args, _ := json.Marshal(map[string]string{"path": path})
	return app.ToolCall{ID: id, Type: "function", Function: app.ToolCallFunction{Name: "read", Arguments: string(args)}}
}

func TestProtocolRejectsIncompleteInterleavedAndReusedCalls(t *testing.T) {
	a := protocolReadCall("call_a", "a.txt")
	b := protocolReadCall("call_b", "b.txt")
	batch := requestMessage{Role: "assistant", ToolCalls: []app.ToolCall{a, b}}
	resultA := requestMessage{Role: "tool", ToolCallID: a.ID, Content: "a result"}
	resultB := requestMessage{Role: "tool", ToolCallID: b.ID, Content: "b result"}
	cases := []struct {
		name    string
		history []requestMessage
	}{
		{"missing all results", []requestMessage{batch}},
		{"missing one result", []requestMessage{batch, resultA}},
		{"user interleaves results", []requestMessage{batch, resultA, {Role: "user", Content: "Continue"}, resultB}},
		{"system interleaves results", []requestMessage{batch, resultA, {Role: "system", Content: "New policy"}, resultB}},
		{"developer interleaves results", []requestMessage{batch, resultA, {Role: "developer", Content: "New policy"}, resultB}},
		{"assistant interleaves results", []requestMessage{batch, resultA, {Role: "assistant", Content: "Done"}, resultB}},
		{"another call interleaves results", []requestMessage{batch, {Role: "assistant", ToolCalls: []app.ToolCall{protocolReadCall("call_c", "c.txt")}}, resultA, resultB, {Role: "tool", ToolCallID: "call_c", Content: "c result"}}},
		{"completed call id reused", []requestMessage{{Role: "assistant", ToolCalls: []app.ToolCall{a}}, resultA, {Role: "assistant", ToolCalls: []app.ToolCall{a}}, resultA}},
		{"duplicate call id in one batch", []requestMessage{{Role: "assistant", ToolCalls: []app.ToolCall{a, a}}, resultA}},
		{"duplicate result", []requestMessage{batch, resultA, resultA, resultB}},
		{"orphan result", []requestMessage{{Role: "tool", ToolCallID: "call_missing", Content: "unrelated"}}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			g := startTestGateway(t, driverPlan{Reply: "Must not reach browser."})
			history := append([]requestMessage{{Role: "user", Content: "Read files"}}, tc.history...)
			resp, body := g.sendChat(t, receiptChat(history))
			assertAPIError(t, resp, body, http.StatusBadRequest, "invalid_request")
			g.assertNoDriver(t)
		})
	}
}

func TestProtocolCompleteBatchAcceptsReverseAndEmptyResults(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: "Both results received."})
	a := protocolReadCall("call_a", "a.txt")
	b := protocolReadCall("call_b", "b.txt")
	history := []requestMessage{
		{Role: "user", Content: "Read both files"},
		{Role: "assistant", ToolCalls: []app.ToolCall{a, b}},
		{Role: "tool", ToolCallID: b.ID, Content: "second result"},
		{Role: "tool", ToolCallID: a.ID, Content: ""},
	}
	resp, body := g.sendChat(t, receiptChat(history))
	choice := readCompletion(t, resp, body)
	if choice.Message.Content == nil || *choice.Message.Content != "Both results received." {
		t.Fatalf("complete batch response = %s", body)
	}
	if g.runs(t) != 1 || !strings.Contains(g.prompt(t), "second result") {
		t.Fatal("a complete reversed batch or its empty result was discarded")
	}
}

func TestProtocolCompactionCannotHidePendingTools(t *testing.T) {
	t.Setenv(maxPromptBytesEnv, "8192")
	t.Setenv(contextCompactionEnv, "auto")
	g := startTestGateway(t, driverPlan{Reply: "Must not reach browser."})
	history := []requestMessage{
		{Role: "system", Content: "Keep tool results paired."},
		{Role: "user", Content: "Read files"},
		{Role: "assistant", Content: strings.Repeat("old context ", 1500)},
		{Role: "assistant", ToolCalls: []app.ToolCall{protocolReadCall("pending", "a.txt")}},
		{Role: "user", Content: "Summarize the task"},
	}
	resp, body := g.sendChat(t, receiptChat(history))
	assertAPIError(t, resp, body, http.StatusBadRequest, "invalid_request")
	g.assertNoDriver(t)
}

func TestProtocolContinuationSeparatesClientNamespaces(t *testing.T) {
	for _, field := range []string{"user", "prompt_cache_key"} {
		t.Run(field, func(t *testing.T) {
			g := startTestGateway(t, driverPlan{Reply: "Ready.", Conversation: &browserConversation{ID: "chat_session_a", Turns: 1}})
			history := []requestMessage{{Role: "user", Content: "Identical task in two sessions"}}
			request := func(value string, messages []requestMessage) map[string]any {
				r := receiptChat(messages)
				r[field] = value
				return r
			}
			resp, body := g.sendChat(t, request("session_a", history))
			readCompletion(t, resp, body)
			g.replan(t, driverPlan{Reply: "Ready.", Conversation: &browserConversation{ID: "chat_session_b", Turns: 1}})
			resp, body = g.sendChat(t, request("session_b", history))
			readCompletion(t, resp, body)
			followup := append(slices.Clone(history), requestMessage{Role: "assistant", Content: "Ready."}, requestMessage{Role: "user", Content: "Next step"})
			for _, value := range []string{"session_a", "session_b"} {
				chatID := "chat_" + value
				g.replan(t, driverPlan{Reply: "Done.", Conversation: &browserConversation{ID: chatID, Turns: 2}})
				resp, body = g.sendChat(t, request(value, followup))
				readCompletion(t, resp, body)
				prior := g.continuation(t)
				if prior == nil || prior.ID != chatID || resp.Header.Get("X-Gemination-Continuation") != "hit" {
					t.Fatalf("%s selected a different session: %+v", value, prior)
				}
			}
		})
	}
}

func TestProtocolContinuationPreservesSchemaPropertyCase(t *testing.T) {
	g := startTestGateway(t, receiptPlan(1, "Ready."))
	history := []requestMessage{{Role: "user", Content: "Read the requested property"}}
	request := func(property string, messages []requestMessage) map[string]any {
		r := receiptChat(messages)
		r["tools"] = []map[string]any{{"type": "function", "function": map[string]any{
			"name": "lookup", "parameters": map[string]any{"type": "object", "properties": map[string]any{property: map[string]any{"type": "string"}}},
		}}}
		return r
	}
	resp, body := g.sendChat(t, request("UserID", history))
	readCompletion(t, resp, body)
	history = append(history, requestMessage{Role: "assistant", Content: "Ready."}, requestMessage{Role: "user", Content: "Continue"})
	g.replan(t, driverPlan{Reply: "Done."})
	resp, body = g.sendChat(t, request("userid", history))
	readCompletion(t, resp, body)
	if g.continuation(t) != nil || resp.Header.Get("X-Gemination-Continuation") != "new" || !strings.Contains(g.prompt(t), "Read the requested property") {
		t.Fatal("a case-sensitive tool schema change reused the old native conversation")
	}
}
