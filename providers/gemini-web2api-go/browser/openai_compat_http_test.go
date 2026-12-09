package main

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestOpenAISDKReplayFieldsAndValidation(t *testing.T) {
	g := startTestGateway(t, receiptPlan(1, "SDK ok."))
	sdkReq := map[string]any{
		"model": "gemini-web", "store": true, "stop": []string{}, "seed": 42,
		"frequency_penalty": 0.2, "presence_penalty": -0.1, "service_tier": "auto",
		"metadata": map[string]any{"run": "1"},
		"tools": []any{map[string]any{
			"type": "function",
			"function": map[string]any{
				"name": "read", "strict": true,
				"parameters": map[string]any{"type": "object", "additionalProperties": false, "properties": map[string]any{"path": map[string]any{"type": "string"}}, "required": []string{"path"}},
			},
		}},
		"messages": []any{
			map[string]any{"role": "assistant", "content": "Prior step", "refusal": nil, "annotations": []any{}, "reasoning_content": "thought"},
			map[string]any{"role": "user", "content": []any{
				map[string]any{"type": "output_text", "text": "Continue task", "cache_control": map[string]any{"type": "ephemeral"}},
			}},
		},
	}
	resp, body := g.sendChat(t, sdkReq)
	if choice := readCompletion(t, resp, body); choice.Message.Content == nil || *choice.Message.Content != "SDK ok." {
		t.Fatalf("unexpected SDK completion: %+v", choice)
	}

	gBad := startTestGateway(t, driverPlan{Reply: "unused"})
	badPayloads := []string{
		`{"model":"gemini-web","messages":[{"role":"user","content":"hi"},{"role":"user","content":"   \n\t"}]}`,
		`{"model":"gemini-web","messages":[{"role":"assistant","content":"hi","audio":{"id":"a"}}]}`,
		`{"model":"gemini-web","messages":[{"role":"assistant","content":"hi","function_call":{"name":"f"}}]}`,
		`{"model":"gemini-web","stop":["a","b","c","d","e"],"messages":[{"role":"user","content":"hi"}]}`,
	}
	for _, raw := range badPayloads {
		resp, body = gBad.chat(t, raw)
		assertAPIError(t, resp, body, http.StatusBadRequest, "invalid_request")
	}
	gBad.assertNoDriver(t)
}

func TestContinuationSurvivesSDKHintChangesAndCustomTTL(t *testing.T) {
	t.Setenv(continuationTTLEnv, "45s")
	now := time.Unix(1700000000, 0)
	g := launchTestGateway(t, receiptPlan(1, "First."), func() time.Time { return now })
	msg1 := map[string]any{"role": "user", "content": "Alpha"}
	resp, body := g.sendChat(t, map[string]any{
		"model": "gemini-web", "messages": []any{msg1}, "max_tokens": 100, "temperature": 0.2, "stop": []string{}, "store": true, "seed": 1,
	})
	readCompletion(t, resp, body)

	now = now.Add(30 * time.Second)
	g.replan(t, receiptPlan(2, "Second."))
	history2 := []any{msg1, map[string]any{"role": "assistant", "content": "First."}, map[string]any{"role": "user", "content": "Beta"}}
	resp, body = g.sendChat(t, map[string]any{
		"model": "gemini-web", "messages": history2, "max_tokens": 2048, "temperature": 0.9, "stop": []string{"END"}, "store": false, "seed": 9,
	})
	readCompletion(t, resp, body)
	if resp.Header.Get("X-Gemination-Continuation") != "hit" {
		t.Fatalf("expected hit when only SDK hints change, got %q", resp.Header.Get("X-Gemination-Continuation"))
	}

	now = now.Add(60 * time.Second)
	g.replan(t, receiptPlan(1, "Expired."))
	resp, body = g.sendChat(t, map[string]any{
		"model": "gemini-web", "messages": append(history2, map[string]any{"role": "assistant", "content": "Second."}, map[string]any{"role": "user", "content": "Gamma"}),
	})
	readCompletion(t, resp, body)
	if resp.Header.Get("X-Gemination-Continuation") != "new" {
		t.Fatalf("expected new after 45s custom TTL expiry, got %q", resp.Header.Get("X-Gemination-Continuation"))
	}
}

func TestParallelToolCallsPromptAndSequentialRestriction(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: "Done."})
	resp, body := g.chat(t, toolChat(fileToolDefinitions, "Inspect two files."))
	readCompletion(t, resp, body)
	parallelPrompt := g.prompt(t)
	if !strings.Contains(parallelPrompt, "multiple separate tool_call blocks") || !strings.Contains(parallelPrompt, `"name": "example.run_command"`) {
		t.Fatalf("parallel prompt missing batch guidance or example: %q", parallelPrompt)
	}

	seqReq := strings.TrimSuffix(toolChat(fileToolDefinitions, "Inspect one file."), "}") + `,"parallel_tool_calls":false}`
	resp, body = g.chat(t, seqReq)
	readCompletion(t, resp, body)
	seqPrompt := g.prompt(t)
	if !strings.Contains(seqPrompt, "do not output more than one tool call") || !strings.Contains(seqPrompt, "at most one tool_call block") {
		t.Fatalf("sequential prompt missing single-call restriction: %q", seqPrompt)
	}
}

func TestModelGetEndpointKoreanFallbackAndDiskReload(t *testing.T) {
	modes := []webMode{
		{ID: "a1b2c3d4e5f60001", Label: "빠른 모드"},
		{ID: "9988776655443322", Label: "Pro"},
	}
	g := startTestGateway(t, driverPlan{Reply: "Ready.", Models: modes})
	resp, body := g.chat(t, validChat)
	readCompletion(t, resp, body)

	for _, id := range []string{"gemini-web", "gemini-web-mode-a1b2c3", "gemini-web-pro"} {
		resp, body = g.request(t, httpRequest{method: http.MethodGet, path: "/v1/models/" + id, key: testAPIKey})
		var meta struct {
			ID string `json:"id"`
		}
		if resp.StatusCode != http.StatusOK || json.Unmarshal(body, &meta) != nil || meta.ID != id {
			t.Fatalf("GET /v1/models/%s = %d %s", id, resp.StatusCode, body)
		}
	}
	resp, body = g.request(t, httpRequest{method: http.MethodGet, path: "/v1/models/gemini-web-missing", key: testAPIKey})
	assertAPIError(t, resp, body, http.StatusNotFound, "model_not_found")

	restarted := g.sibling(t, time.Now, testProfile, testAccount)
	resp, body = restarted.request(t, httpRequest{method: http.MethodGet, path: "/v1/models/gemini-web-mode-a1b2c3", key: testAPIKey})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("warm restart GET /v1/models failed: %d %s", resp.StatusCode, body)
	}
}

func TestProactiveNativeContextRolloverAndTrailingToolTruncation(t *testing.T) {
	t.Setenv("GEMINATION_CONTEXT_WINDOW", "400")
	t.Setenv(maxPromptBytesEnv, "4096")
	t.Setenv(contextCompactionEnv, "auto")
	g := startTestGateway(t, receiptPlan(1, "Ack."))
	history := []requestMessage{
		{Role: "user", Content: "Goal: keep track " + strings.Repeat("x", 420)},
		{Role: "assistant", Content: "Step 1 " + strings.Repeat("y", 420)},
		{Role: "user", Content: "Next check " + strings.Repeat("z", 420)},
	}
	resp, body := g.sendChat(t, map[string]any{"model": "gemini-web", "messages": history})
	readCompletion(t, resp, body)

	g.replan(t, driverPlan{Reply: "Rolled over cleanly.", Conversation: &browserConversation{ID: "chat_rollover", Turns: 1}})
	history = append(history, requestMessage{Role: "assistant", Content: "Ack."}, requestMessage{Role: "user", Content: "Short delta triggers proactive 160k rollover."})
	resp, body = g.sendChat(t, map[string]any{"model": "gemini-web", "messages": history})
	readCompletion(t, resp, body)
	if resp.Header.Get("X-Gemination-Continuation") != "new" || resp.Header.Get("X-Gemination-Compacted-Turns") == "" {
		t.Fatalf("expected proactive rollover headers, got cont=%q comp=%q",
			resp.Header.Get("X-Gemination-Continuation"), resp.Header.Get("X-Gemination-Compacted-Turns"))
	}

	t.Setenv(maxPromptBytesEnv, "6144")
	g2 := startTestGateway(t, driverPlan{Reply: "Truncated tail ok."})
	longToolHistory := []map[string]any{
		{"role": "user", "content": "Inspect big log"},
		{"role": "assistant", "content": "Checking first part"},
		{"role": "assistant", "content": nil, "tool_calls": []any{map[string]any{
			"id": "call_big", "type": "function", "function": map[string]any{"name": "read", "arguments": `{"path":"big.log"}`},
		}}},
		{"role": "tool", "tool_call_id": "call_big", "content": strings.Repeat("L", 12000)},
	}
	resp, body = g2.sendChat(t, map[string]any{"model": "gemini-web", "messages": longToolHistory, "tools": json.RawMessage("[" + fileToolDefinitions + "]")})
	readCompletion(t, resp, body)
	if len(g2.prompt(t)) > 6144 || !strings.Contains(g2.prompt(t), "...[tool output truncated]") {
		t.Fatalf("expected bounded prompt with tool truncation, len=%d", len(g2.prompt(t)))
	}
}

func TestHarnessMetadataReplayNullToolContentAndContinuation(t *testing.T) {
	clock := newTestClock()
	g := launchTestGateway(t, receiptPlan(1, boundCall("read", `{"path":"a.txt"}`)), clock.now)
	tools := []any{map[string]any{
		"type":          "function",
		"cache_control": map[string]any{"type": "ephemeral"},
		"function": map[string]any{
			"name":          "read",
			"description":   "Read file",
			"cache_control": map[string]any{"type": "ephemeral"},
			"parameters":    map[string]any{"type": "object", "properties": map[string]any{"path": map[string]any{"type": "string"}}, "required": []string{"path"}},
		},
	}}
	turn1 := map[string]any{
		"model":    "gemini-web",
		"tools":    tools,
		"messages": []any{map[string]any{"role": "user", "content": "Read a.txt", "cache_control": map[string]any{"type": "ephemeral"}}},
	}
	resp, body := g.sendChat(t, turn1)
	choice1 := readCompletion(t, resp, body)
	if len(choice1.Message.ToolCalls) != 1 {
		t.Fatalf("turn 1 tool_calls = %+v", choice1)
	}
	callID := choice1.Message.ToolCalls[0].ID

	g.replan(t, receiptPlan(2, "All verified."))
	turn2 := map[string]any{
		"model": "gemini-web",
		"tools": tools,
		"messages": []any{
			map[string]any{"role": "user", "content": "Read a.txt"},
			map[string]any{
				"role":                     "assistant",
				"content":                  "",
				"reasoning":                "step-thought",
				"thinking_blocks":          []any{map[string]any{"type": "thinking", "thinking": "x"}},
				"provider_specific_fields": map[string]any{"k": "v"},
				"providerOptions":          map[string]any{"google": map[string]any{"p": 1}},
				"tool_calls": []any{map[string]any{
					"index":    0,
					"id":       callID,
					"type":     "function",
					"function": map[string]any{"name": "read", "arguments": `{"path":"a.txt"}`},
				}},
			},
			map[string]any{"role": "tool", "tool_call_id": callID, "content": nil},
		},
	}
	resp, body = g.sendChat(t, turn2)
	choice2 := readCompletion(t, resp, body)
	if choice2.Message.Content == nil || *choice2.Message.Content != "All verified." || resp.Header.Get("X-Gemination-Continuation") != "hit" {
		t.Fatalf("expected continuation hit on harness replay, cont=%q choice=%+v", resp.Header.Get("X-Gemination-Continuation"), choice2)
	}
	prompt := g.prompt(t)
	if !strings.Contains(prompt, "Verify with a read/check tool") || strings.Contains(prompt, "没有返回") {
		t.Fatalf("unexpected localized empty-tool prompt text: %q", prompt)
	}
}
