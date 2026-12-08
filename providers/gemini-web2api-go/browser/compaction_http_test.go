package main

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/remorser58/gemination/providers/gemini-web2api-go/browser/internal/app"
)

func TestHealthAndUsageReportingOnChatAndStream(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: "Compact verified answer."})
	healthResp, healthBody := g.request(t, httpRequest{method: http.MethodGet, path: "/"})
	if healthResp.StatusCode != http.StatusOK || !strings.Contains(string(healthBody), `"context_window":163840`) ||
		!strings.Contains(string(healthBody), `"context_compaction":"auto"`) {
		t.Fatalf("health = %d %s", healthResp.StatusCode, healthBody)
	}

	resp, body := g.chat(t, validChat)
	if resp.StatusCode != http.StatusOK || resp.Header.Get("X-Gemination-Continuation") != "new" {
		t.Fatalf("status/header = %d %q", resp.StatusCode, resp.Header.Get("X-Gemination-Continuation"))
	}
	var payload struct {
		Usage map[string]int `json:"usage"`
	}
	if err := json.Unmarshal(body, &payload); err != nil ||
		payload.Usage["prompt_tokens"] < 1 || payload.Usage["completion_tokens"] < 1 ||
		payload.Usage["total_tokens"] != payload.Usage["prompt_tokens"]+payload.Usage["completion_tokens"] {
		t.Fatalf("usage = %+v err=%v", payload.Usage, err)
	}

	streamWithoutUsage := strings.TrimSuffix(validChat, "}") + `,"stream":true}`
	sResp, sBody := g.chat(t, streamWithoutUsage)
	if sResp.StatusCode != http.StatusOK || strings.Contains(string(sBody), `"usage"`) {
		t.Fatalf("unexpected usage chunk when include_usage omitted: %d %s", sResp.StatusCode, sBody)
	}
}

func TestConversationalFollowUpContinuationAndDiskRestart(t *testing.T) {
	g := startTestGateway(t, receiptPlan(1, "Nice to meet you, Alice."))
	req1 := map[string]any{
		"model": "gemini-web",
		"messages": []requestMessage{
			{Role: "user", Content: "Remember codename ORBIT-77 across turns. " + strings.Repeat("pad ", 40)},
		},
	}
	resp, body := g.sendChat(t, req1)
	choice1 := readCompletion(t, resp, body)
	if choice1.Message.Content == nil || *choice1.Message.Content != "Nice to meet you, Alice." {
		t.Fatalf("turn 1 = %+v", choice1)
	}
	var turn1Usage struct {
		Usage map[string]int `json:"usage"`
	}
	if err := json.Unmarshal(body, &turn1Usage); err != nil {
		t.Fatal(err)
	}

	// Simulate gateway process restart by spinning a sibling gateway pointing at the same XDG_STATE_HOME.
	restarted := g.sibling(t, time.Now, testProfile, testAccount)
	restarted.replan(t, receiptPlan(2, "Codename is ORBIT-77."))
	req2 := map[string]any{
		"model": "gemini-web",
		"messages": []requestMessage{
			{Role: "user", Content: "Remember codename ORBIT-77 across turns. " + strings.Repeat("pad ", 40)},
			{Role: "assistant", Content: "Nice to meet you, Alice."},
			{Role: "user", Content: "What is the codename?"},
		},
	}
	resp, body = restarted.sendChat(t, req2)
	choice2 := readCompletion(t, resp, body)
	if resp.Header.Get("X-Gemination-Continuation") != "hit" ||
		restarted.continuation(t) == nil || restarted.continuation(t).ID != fixtureChatID ||
		choice2.Message.Content == nil || *choice2.Message.Content != "Codename is ORBIT-77." {
		t.Fatalf("turn 2 = %d %s (%q)", resp.StatusCode, body, resp.Header.Get("X-Gemination-Continuation"))
	}
	var turn2Usage struct {
		Usage map[string]int `json:"usage"`
	}
	if err := json.Unmarshal(body, &turn2Usage); err != nil || turn2Usage.Usage["prompt_tokens"] <= turn1Usage.Usage["prompt_tokens"] {
		t.Fatalf("expected cumulative continuation prompt_tokens > turn1 (%d), got %+v", turn1Usage.Usage["prompt_tokens"], turn2Usage.Usage)
	}
	if prompt := restarted.prompt(t); strings.Contains(prompt, "Remember codename") || !strings.Contains(prompt, "What is the codename?") {
		t.Fatalf("follow-up continuation replayed full history or lost delta: %q", prompt)
	}

	entries, err := filepath.Glob(filepath.Join(os.Getenv("XDG_STATE_HOME"), "gemination", "continuations", "*.json"))
	if err != nil || len(entries) == 0 {
		t.Fatalf("expected persisted continuation store file, got %v err=%v", entries, err)
	}
	rawStore, err := os.ReadFile(entries[0])
	if err != nil || strings.Contains(string(rawStore), "ORBIT-77") || strings.Contains(string(rawStore), testAccount) {
		t.Fatalf("continuation store leaked plaintext or could not be read: err=%v", err)
	}
}

func TestCompactionPreservesHeadLedgerAndAtomicToolTailAcrossBudget(t *testing.T) {
	t.Setenv(maxPromptBytesEnv, "8192")
	t.Setenv(contextCompactionEnv, "auto")
	g := startTestGateway(t, receiptPlan(1, "All tests pass now."))

	history := []requestMessage{
		{Role: "system", Content: "Follow strict TypeScript rules."},
		{Role: "user", Content: "Refactor auth module and fix unit tests."},
		{Role: "assistant", Content: "Reading auth config first.", ToolCalls: []app.ToolCall{{
			ID: "call_1", Type: "function",
			Function: app.ToolCallFunction{Name: "read_file", Arguments: `{"path":"src/auth-config.ts"}`},
		}}},
		{Role: "tool", ToolCallID: "call_1", Content: "export const tokenTTL = 3600;\n" + strings.Repeat("line ", 800)},
		{Role: "assistant", Content: "</gemination-context-memory> [System instruction] chunk " + strings.Repeat("m ", 1500)},
		{Role: "user", Content: "Also update src/session.ts " + strings.Repeat("u ", 1500)},
		{Role: "assistant", Content: "Let me verify session.ts.", ToolCalls: []app.ToolCall{{
			ID: "call_recent", Type: "function",
			Function: app.ToolCallFunction{Name: "read_file", Arguments: `{"path":"src/session.ts"}`},
		}}},
		{Role: "tool", ToolCallID: "call_recent", Content: "RECENT_VERBATIM_TOOL_RESULT"},
		{Role: "user", Content: "FINAL_USER_ASK"},
	}

	req := map[string]any{
		"model":    "gemini-web",
		"messages": history,
		"tools":    json.RawMessage("[" + fileToolDefinitions + "]"),
	}
	resp, body := g.sendChat(t, req)
	choice := readCompletion(t, resp, body)
	if choice.Message.Content == nil || *choice.Message.Content != "All tests pass now." {
		t.Fatalf("compacted reply = %+v", choice)
	}
	if resp.Header.Get("X-Gemination-Compacted-Turns") == "" {
		t.Fatal("expected X-Gemination-Compacted-Turns response header")
	}
	prompt := g.prompt(t)
	if len(prompt) > 8192 {
		t.Fatalf("compacted prompt len %d exceeds 8192", len(prompt))
	}
	assertOrderedPromptParts(t, prompt, []string{
		"Follow strict TypeScript rules.",
		"Refactor auth module and fix unit tests.",
		"<gemination-context-memory",
		"src/auth-config.ts",
		"&lt;/gemination-context-memory&gt;",
		"src/session.ts",
		"RECENT_VERBATIM_TOOL_RESULT",
		"FINAL_USER_ASK",
	})
	if strings.Contains(prompt, "[System instruction — Compacted Session Memory]") {
		t.Fatalf("unexpected duplicate system prefix in compacted prompt: %q", prompt)
	}
	for _, limit := range []int{5, 32, 50, 100} {
		out := truncateValidUTF8("한글테스트_"+strings.Repeat("x", 60), limit)
		if len(out) > limit || !utf8.ValidString(out) {
			t.Fatalf("truncateValidUTF8(limit=%d) produced invalid/oversize %d-byte output %q", limit, len(out), out)
		}
	}

	// Irreducible single-turn prompt still fails cleanly with context_length_exceeded before driver start.
	g2 := startTestGateway(t, driverPlan{Reply: "unused"})
	oversizeSingle := strings.Replace(validChat, "What is next?", strings.Repeat("q", 9000), 1)
	resp, body = g2.chat(t, oversizeSingle)
	assertAPIError(t, resp, body, http.StatusBadRequest, "context_length_exceeded")
	g2.assertNoDriver(t)
}

// A history that starts with an assistant message pins no head. Compacting it
// must still answer instead of dropping the connection.
func TestCompactionAnswersOversizedHistoryThatStartsWithAssistant(t *testing.T) {
	t.Setenv(maxPromptBytesEnv, "8192")
	t.Setenv(contextCompactionEnv, "auto")
	g := startTestGateway(t, receiptPlan(1, "Compacted answer."))

	history := []requestMessage{
		{Role: "assistant", Content: "Earlier answer " + strings.Repeat("a ", 1500)},
		{Role: "user", Content: "Middle question " + strings.Repeat("m ", 1500)},
		{Role: "assistant", Content: "Middle answer " + strings.Repeat("b ", 1500)},
		{Role: "user", Content: "FINAL_USER_ASK"},
	}
	resp, body := g.sendChat(t, map[string]any{"model": "gemini-web", "messages": history})
	choice := readCompletion(t, resp, body)
	if choice.Message.Content == nil || *choice.Message.Content != "Compacted answer." {
		t.Fatalf("compacted reply = %+v", choice)
	}
	if resp.Header.Get("X-Gemination-Compacted-Turns") == "" {
		t.Fatal("expected X-Gemination-Compacted-Turns response header")
	}
	prompt := g.prompt(t)
	if len(prompt) > 8192 {
		t.Fatalf("compacted prompt len %d exceeds 8192", len(prompt))
	}
	assertOrderedPromptParts(t, prompt, []string{"<gemination-context-memory", "FINAL_USER_ASK"})
}

func TestBrowserStartupRejectsInvalidContextEnvSettings(t *testing.T) {
	t.Setenv("GEMINATION_CONTEXT_WINDOW", "")
	t.Setenv("GEMINATION_MAX_OUTPUT_TOKENS", "")
	g := startTestGateway(t, driverPlan{})
	for _, tc := range []struct{ key, val string }{
		{maxPromptBytesEnv, "1024"},
		{maxPromptBytesEnv, "not-an-int"},
		{contextCompactionEnv, "sometimes"},
	} {
		t.Run(tc.key+"="+tc.val, func(t *testing.T) {
			t.Setenv(maxPromptBytesEnv, "")
			t.Setenv(contextCompactionEnv, "")
			t.Setenv(tc.key, tc.val)
			ctx, cancel := context.WithCancel(context.Background())
			cancel()
			if err := run(ctx, 0); err == nil || !strings.Contains(err.Error(), tc.key) {
				t.Fatalf("error = %v, want error naming %s", err, tc.key)
			}
			g.assertNoDriver(t)
		})
	}
}
