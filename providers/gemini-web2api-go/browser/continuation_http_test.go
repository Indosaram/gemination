package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

const fixtureChatID = "chat_fixture-A"

func receiptPlan(turns int, reply string) driverPlan {
	return driverPlan{Reply: reply, Conversation: &browserConversation{ID: fixtureChatID, Turns: turns}}
}

func (g testGateway) continuation(t *testing.T) *browserContinuation {
	t.Helper()
	data, err := os.ReadFile(g.scriptPath + ".continuation")
	if err != nil {
		t.Fatal(err)
	}
	var prior *browserContinuation
	if err := json.Unmarshal(data, &prior); err != nil {
		t.Fatal(err)
	}
	return prior
}

func receiptChat(messages []requestMessage) map[string]any {
	return map[string]any{
		"model": "gemini-web", "messages": messages, "user": "fixture-user", "prompt_cache_key": "fixture-session",
		"tools": json.RawMessage("[" + fileToolDefinitions + "," + lookupDefinition + "]"),
	}
}

func (g testGateway) sendChat(t *testing.T, request map[string]any) (*http.Response, []byte) {
	t.Helper()
	data, err := json.Marshal(request)
	if err != nil {
		t.Fatal(err)
	}
	return g.chat(t, string(data))
}

func issuedCalls(t *testing.T, response *http.Response, body []byte, count int) requestMessage {
	t.Helper()
	choice := readCompletion(t, response, body)
	if choice.FinishReason != "tool_calls" || len(choice.Message.ToolCalls) != count || strings.Contains(string(body), fixtureChatID) {
		t.Fatalf("unexpected public tool completion: %s", body)
	}
	return requestMessage{Role: "assistant", Content: choice.Message.Content, ToolCalls: choice.Message.ToolCalls}
}

func TestContinuationChainsCanonicalOMPToolCallsBeyondFullPromptLimit(t *testing.T) {
	const firstResult = "fixture wrote HTML"
	const secondResult = "fixture read finished"
	const html = `{"path":"index.html","content":"<main data-title=\"A & B\">ok</main>"}`
	const largeOffset = `{"offset":9223372036854775807}`
	const rawLimit = 96 << 10
	t.Setenv(maxPromptBytesEnv, strconv.Itoa(rawLimit))
	t.Setenv(contextCompactionEnv, "off")
	history := []requestMessage{{Role: "user", Content: "earlier task " + strings.Repeat("x", 85<<10)}}
	firstReply := "  preparing the files\n\n" + boundCall("write", html) + "\n\n" + boundCall("seek", largeOffset) + "\n\n" + boundCall("seek", `{"offset":0}`) + "\n"
	g := startTestGateway(t, receiptPlan(1, firstReply))
	response, body := g.sendChat(t, receiptChat(history))
	issued := issuedCalls(t, response, body, 3)
	firstNonce := requestNonce(t, g)
	firstHash := sha256.Sum256([]byte(strings.ReplaceAll(firstReply, "{{NONCE}}", firstNonce)))
	// OMP decodes arguments then serializes them again. JSON escapes and object
	// key order may change, while the HTML string and 64-bit integer must survive.
	issued.ToolCalls[0].Function.Arguments = `{ "content": "\u003cmain data-title=\"A \u0026 B\"\u003eok\u003c/main\u003e", "path": "index.html" }`
	history = append(history, issued,
		requestMessage{Role: "tool", ToolCallID: issued.ToolCalls[2].ID, Content: "at start"},
		requestMessage{Role: "tool", ToolCallID: issued.ToolCalls[1].ID, Content: "at end"},
		requestMessage{Role: "tool", ToolCallID: issued.ToolCalls[0].ID, Content: firstResult + strings.Repeat("y", 15<<10)},
	)
	partial := slices.Clone(history[:len(history)-1])
	partial[len(partial)-1].Content = strings.Repeat("z", 15<<10)
	response, body = g.sendChat(t, receiptChat(partial))
	assertAPIError(t, response, body, http.StatusBadRequest, "invalid_request")
	oversize := slices.Clone(history)
	oversize[len(oversize)-1].Content = strings.Repeat("y", rawLimit)
	response, body = g.sendChat(t, receiptChat(oversize))
	assertAPIError(t, response, body, http.StatusBadRequest, "context_length_exceeded")
	if runs := g.runs(t); runs != 1 {
		t.Fatalf("oversize selected prompt started the driver: %d", runs)
	}

	secondReply := boundCall("read", `{"path":"index.html"}`)
	g.replan(t, receiptPlan(2, secondReply))
	response, body = g.sendChat(t, receiptChat(history))
	second := issuedCalls(t, response, body, 1)
	prior := g.continuation(t)
	secondNonce := requestNonce(t, g)
	if prior == nil || prior.ID != fixtureChatID || prior.Turns != 1 || prior.ReplyHash != hex.EncodeToString(firstHash[:]) || secondNonce == firstNonce {
		t.Fatalf("wrong continuation or reused nonce: %+v", prior)
	}
	prompt := g.prompt(t)
	assertOrderedPromptParts(t, prompt, []string{firstResult, "at end", "at start"})
	if strings.Contains(prompt, "earlier task") || strings.Contains(prompt, "Find a fixture") {
		t.Fatal("first continuation replayed earlier history or tools")
	}
	for _, call := range issued.ToolCalls {
		if strings.Contains(prompt, call.ID) {
			t.Fatal("continuation exposed a public call ID to the browser")
		}
	}

	history = append(history, second, requestMessage{Role: "tool", ToolCallID: second.ToolCalls[0].ID, Content: secondResult})
	g.replan(t, receiptPlan(3, "All done."))
	// The receipt for the second turn still binds the client's result chronology.
	reordered := slices.Clone(history)
	reordered[2], reordered[3] = reordered[3], reordered[2]
	response, body = g.sendChat(t, receiptChat(reordered))
	assertAPIError(t, response, body, http.StatusBadRequest, "context_length_exceeded")
	response, body = g.sendChat(t, receiptChat(history))
	choice := readCompletion(t, response, body)
	secondHash := sha256.Sum256([]byte(strings.ReplaceAll(secondReply, "{{NONCE}}", secondNonce)))
	prior = g.continuation(t)
	if prior == nil || prior.Turns != 2 || prior.ReplyHash != hex.EncodeToString(secondHash[:]) || choice.Message.Content == nil || *choice.Message.Content != "All done." {
		t.Fatalf("wrong second continuation or final answer: %+v %+v", prior, choice)
	}
	prompt = g.prompt(t)
	if strings.Contains(prompt, firstResult) || !strings.Contains(prompt, secondResult) || g.allowResend(t) != "false\nfalse\nfalse\n" {
		t.Fatal("second continuation reused older results or allowed a resend")
	}
	response, body = g.sendChat(t, receiptChat(history))
	assertAPIError(t, response, body, http.StatusBadRequest, "context_length_exceeded")
	if runs := g.runs(t); runs != 3 {
		t.Fatalf("oversize replay started the driver: %d", runs)
	}
}

func TestContinuationOnlyConsumesAnExactScopedToolTurn(t *testing.T) {
	history := []requestMessage{{Role: "developer", Name: "fixture", Content: "Earlier policy"}, {Role: "user", Content: "Earlier user task"}}
	g := startTestGateway(t, receiptPlan(1, boundCall("seek", `{"offset":9007199254740993}`)))
	response, body := g.sendChat(t, receiptChat(history))
	issued := issuedCalls(t, response, body, 1)
	history = append(history, issued, requestMessage{Role: "tool", ToolCallID: issued.ToolCalls[0].ID, Content: "fixture result"})
	g.replan(t, driverPlan{Reply: "Done."})
	for _, tc := range []struct {
		name  string
		alter func(map[string]any, []requestMessage)
	}{
		{"prior role", func(_ map[string]any, h []requestMessage) { h[0].Role = "system" }},
		{"named author", func(_ map[string]any, h []requestMessage) { h[0].Name, h[0].Content = "", "fixture: Earlier policy" }},
		{"arguments", func(_ map[string]any, h []requestMessage) {
			h[2].ToolCalls = slices.Clone(h[2].ToolCalls)
			h[2].ToolCalls[0].Function.Arguments = `{"offset":9007199254740992}`
		}},
		{"ambiguous arguments", func(_ map[string]any, h []requestMessage) {
			h[2].ToolCalls = slices.Clone(h[2].ToolCalls)
			h[2].ToolCalls[0].Function.Arguments = `{"offset":1,"offset":9007199254740993}`
		}},
		{"call identity", func(_ map[string]any, h []requestMessage) {
			h[2].ToolCalls = slices.Clone(h[2].ToolCalls)
			h[2].ToolCalls[0].ID, h[3].ToolCallID = "call_other", "call_other"
		}},
		{"user", func(r map[string]any, _ []requestMessage) { r["user"] = "other-user" }},
		{"cache scope", func(r map[string]any, _ []requestMessage) { r["prompt_cache_key"] = "other-session" }},
		{"unknown setting", func(r map[string]any, _ []requestMessage) { r["tenant"] = "other-tenant" }},
		{"effort", func(r map[string]any, _ []requestMessage) { r["reasoning_effort"] = "none" }},
		{"tools", func(r map[string]any, _ []requestMessage) { r["tools"] = json.RawMessage("[" + lookupDefinition + "]") }},
		{"caller-supplied receipt", func(r map[string]any, _ []requestMessage) {
			r["continuation"] = map[string]any{"id": "caller-supplied", "turns": 1}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			branch := slices.Clone(history)
			request := receiptChat(branch)
			tc.alter(request, branch)
			response, body := g.sendChat(t, request)
			readCompletion(t, response, body)
			if g.continuation(t) != nil || !strings.Contains(g.prompt(t), "Earlier user task") {
				t.Fatal("modified branch selected a private conversation")
			}
		})
	}
	t.Run("busy account", func(t *testing.T) {
		driver, err := driverFromEnv()
		if err != nil {
			t.Fatal(err)
		}
		lease, err := driver.acquireAccount()
		if err != nil {
			t.Fatal(err)
		}
		defer lease.Close()
		runs := g.runs(t)
		response, body := g.sendChat(t, receiptChat(history))
		assertAPIError(t, response, body, http.StatusTooManyRequests, "browser_busy")
		assertRetryHeaders(t, response, "", "false")
		if g.runs(t) != runs {
			t.Fatal("busy account started the driver")
		}
	})
	g.replan(t, receiptPlan(2, "Done."))
	response, body = g.sendChat(t, receiptChat(history))
	readCompletion(t, response, body)
	if g.continuation(t) == nil {
		t.Fatal("an unrelated branch consumed the receipt")
	}
	g.replan(t, driverPlan{Reply: "Done."})
	response, body = g.sendChat(t, receiptChat(history))
	readCompletion(t, response, body)
	if g.continuation(t) != nil || !strings.Contains(g.prompt(t), "Earlier user task") {
		t.Fatal("a replay used the consumed receipt")
	}
}

func TestContinuationExpiresAtTenMinutes(t *testing.T) {
	clock := newTestClock()
	history := []requestMessage{{Role: "user", Content: "Earlier user task"}}
	g := launchTestGateway(t, receiptPlan(1, boundCall("read", `{"path":"index.html"}`)), clock.now)
	response, body := g.sendChat(t, receiptChat(history))
	issued := issuedCalls(t, response, body, 1)
	history = append(history, issued, requestMessage{Role: "tool", ToolCallID: issued.ToolCalls[0].ID, Content: "fixture result"})
	clock.advance(10 * time.Minute)
	g.replan(t, driverPlan{Reply: "Done."})
	response, body = g.sendChat(t, receiptChat(history))
	readCompletion(t, response, body)
	if g.continuation(t) != nil || !strings.Contains(g.prompt(t), "Earlier user task") {
		t.Fatal("expired receipt escaped full-history fallback")
	}
}

func TestContinuationMismatchClosesTheTurnWithoutRetry(t *testing.T) {
	history := []requestMessage{{Role: "user", Content: "Check the fixture"}}
	g := startTestGateway(t, receiptPlan(1, boundCall("read", `{"path":"index.html"}`)))
	response, body := g.sendChat(t, receiptChat(history))
	issued := issuedCalls(t, response, body, 1)
	history = append(history, issued, requestMessage{Role: "tool", ToolCallID: issued.ToolCalls[0].ID, Content: "fixture result"})
	g.replan(t, driverPlan{Reply: "Wrong chat", Conversation: &browserConversation{ID: "different-chat", Turns: 2}})
	response, body = g.sendChat(t, receiptChat(history))
	assertAPIError(t, response, body, http.StatusConflict, "conversation_mismatch")
	assertRetryHeaders(t, response, "", "false")
	if g.runs(t) != 2 || g.allowResend(t) != "false\nfalse\n" {
		t.Fatal("conversation mismatch allowed a resend or fallback")
	}
	g.replan(t, driverPlan{Reply: "Done."})
	response, body = g.sendChat(t, receiptChat(history))
	readCompletion(t, response, body)
	if g.continuation(t) != nil || !strings.Contains(g.prompt(t), "Check the fixture") {
		t.Fatal("failed continuation reused the stale receipt")
	}
}

func TestContinuationPreservesMixedToolRejection(t *testing.T) {
	const task = "Read both fixture files."
	history := []requestMessage{{Role: "user", Content: task}}
	reply := strings.Join([]string{
		boundCall("read", `{"path":"first.txt"}`),
		boundCall("write", `{"path":"secret-rejected-path"}`),
		boundCall("read", `{"path":"second.txt"}`),
	}, "\n\n")
	g := startTestGateway(t, receiptPlan(1, reply))
	response, body := g.sendChat(t, receiptChat(history))
	issued := issuedCalls(t, response, body, 2)
	note := issued.Content.(*string)
	if note == nil || !strings.Contains(*note, `did not run tool call "write"`) ||
		issued.ToolCalls[0].Function.Name != "read" || issued.ToolCalls[1].Function.Name != "read" {
		t.Fatalf("unexpected mixed completion: %s", body)
	}
	firstNonce := requestNonce(t, g)
	history = append(history, issued)
	first := requestMessage{Role: "tool", ToolCallID: issued.ToolCalls[0].ID, Content: "first result"}
	second := requestMessage{Role: "tool", ToolCallID: issued.ToolCalls[1].ID, Content: "second result"}
	followUp := requestMessage{Role: "user", Content: "Summarize both."}
	g.replan(t, driverPlan{Reply: "Done."})
	for _, tc := range []struct {
		name    string
		after   []requestMessage
		ordered []string
		reject  bool
	}{
		{"latest batch", []requestMessage{second, first}, []string{"first result", "second result"}, false},
		{
			"earlier batch", []requestMessage{second, first, {Role: "assistant", Content: "Done."}, followUp},
			[]string{"first result", "second result", "Done.", "Summarize both."},
			false,
		},
		{"partial batch", []requestMessage{second}, nil, true},
		{
			"interleaved batch", []requestMessage{second, followUp, first},
			nil,
			true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			runs := g.runs(t)
			response, body := g.sendChat(t, receiptChat(append(history, tc.after...)))
			if tc.reject {
				assertAPIError(t, response, body, http.StatusBadRequest, "invalid_request")
				if g.runs(t) != runs {
					t.Fatal("an incomplete or interleaved tool batch reached the browser")
				}
				return
			}
			readCompletion(t, response, body)
			prompt := g.prompt(t)
			prefix := []string{task, *note, `{"path":"first.txt"}`, `{"path":"second.txt"}`}
			assertOrderedPromptParts(t, prompt, append(prefix, tc.ordered...))
			if g.continuation(t) != nil {
				t.Fatal("mixed completion selected a private conversation")
			}
			for _, private := range []string{firstNonce, fixtureChatID, issued.ToolCalls[0].ID, issued.ToolCalls[1].ID, "secret-rejected-path"} {
				if strings.Contains(prompt, private) {
					t.Fatal("mixed completion replay exposed an identifier or rejected argument")
				}
			}
		})
	}
}

func TestContinuationReplaysPublicHistoryAfterToolTransform(t *testing.T) {
	const task = "Read the fixture with the public tool arguments."
	const definition = `{"type":"function","function":{"name":"read","parameters":{"type":"object","properties":{"path":{"type":"string"},"limit":{"type":"integer"}},"required":["path"],"additionalProperties":false}}}`
	for _, tc := range []struct {
		name      string
		reply     string
		forbidden string
	}{
		{
			"optional null normalized",
			boundCall("read", `{"path":"first.txt","limit":null}`),
			`"limit":null`,
		},
		{
			"sequential calls truncated",
			boundCall("read", `{"path":"first.txt"}`) + "\n\n" + boundCall("read", `{"path":"not-issued-second.txt"}`),
			"not-issued-second.txt",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			g := startTestGateway(t, receiptPlan(1, tc.reply))
			history := []requestMessage{{Role: "user", Content: task}}
			request := func(messages []requestMessage) map[string]any {
				body := receiptChat(messages)
				body["tools"] = json.RawMessage("[" + definition + "]")
				body["parallel_tool_calls"] = false
				return body
			}
			response, body := g.sendChat(t, request(history))
			issued := issuedCalls(t, response, body, 1)
			if issued.ToolCalls[0].Function.Arguments != `{"path":"first.txt"}` {
				t.Fatalf("public arguments = %q", issued.ToolCalls[0].Function.Arguments)
			}
			history = append(history, issued, requestMessage{Role: "tool", ToolCallID: issued.ToolCalls[0].ID, Content: "verified first result"})
			g.replan(t, driverPlan{Reply: "Done."})
			response, body = g.sendChat(t, request(history))
			readCompletion(t, response, body)
			if g.continuation(t) != nil || response.Header.Get("X-Gemination-Continuation") != "new" {
				t.Fatal("a transformed public tool turn reused the different native transcript")
			}
			prompt := g.prompt(t)
			assertOrderedPromptParts(t, prompt, []string{task, `{"path":"first.txt"}`, "verified first result"})
			if strings.Contains(prompt, tc.forbidden) {
				t.Fatalf("unissued native arguments leaked into replay: %s", prompt)
			}
		})
	}
}
