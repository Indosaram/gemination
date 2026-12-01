package main

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/remorser58/gemination/providers/gemini-web2api-go/browser/internal/app"
)

const lookupDefinition = `{"type":"function","function":{"name":"lookup","description":"Find a fixture","parameters":{"type":"object","properties":{"query":{"type":"string"}}}}}`

func fencedCall(payload string) string {
	return "```tool_call\n" + payload + "\n```"
}

func TestChatPreservesRoleHistoryAndReturnsOnlySelectedTool(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: strings.Join([]string{
		fencedCall(`{"name":"alternate","arguments":{"query":"other"}}`),
		fencedCall(`{"name":"unregistered","arguments":{}}`),
		fencedCall(`{"name":"lookup","arguments":{"query":"rain"}}`),
	}, "\n")})
	input := `{
		"model":"gemini-web",
		"messages":[
			{"role":"system","content":"Fixture system instruction"},
			{"role":"developer","content":"Fixture developer instruction"},
			{"role":"user","content":[{"type":"text","text":"Earlier"},{"type":"input_text","text":"fixture question"}]},
			{"role":"assistant","content":null,"tool_calls":[{"type":"function","id":"call_previous","function":{"name":"previous_tool","arguments":"{\"count\":2}"}}]},
			{"role":"tool","tool_call_id":"call_previous","content":"Earlier fixture output"},
			{"role":"assistant","content":"Earlier fixture answer"},
			{"role":"user","content":"Final fixture question"}
		],
		"tools":[` + lookupDefinition + `,{"type":"function","function":{"name":"alternate"}}],
		"tool_choice":{"type":"function","function":{"name":"lookup"}}
	}`
	response, body := g.chat(t, input)
	choice := readCompletion(t, response, body)
	if choice.FinishReason != "tool_calls" || choice.Message.Content != nil || len(choice.Message.ToolCalls) != 1 {
		t.Fatalf("forced tool completion = %+v", choice)
	}
	assertLookupCall(t, choice.Message.ToolCalls[0], "rain")

	prompt := g.prompt(t)
	if !strings.Contains(prompt, `"name": "lookup"`) || strings.Contains(prompt, `"name": "alternate"`) {
		t.Fatal("forced tool definitions were not selected")
	}
	assertOrderedPromptParts(t, prompt, []string{
		"[System instruction]: Fixture system instruction",
		"[System instruction]: Fixture developer instruction",
		"Earlier fixture question",
		fencedCall(`{"name": "previous_tool", "arguments": {"count":2}}`),
		"[Tool result for previous_tool]: Earlier fixture output",
		"[Assistant]: Earlier fixture answer",
		"Final fixture question",
	})
}

func assertOrderedPromptParts(t *testing.T, prompt string, parts []string) {
	t.Helper()
	for _, part := range parts {
		index := strings.Index(prompt, part)
		if index < 0 {
			t.Fatalf("missing or reordered prompt part %q", part)
		}
		prompt = prompt[index+len(part):]
	}
}

func assertLookupCall(t *testing.T, call app.ToolCall, query string) {
	t.Helper()
	if !strings.HasPrefix(call.ID, "call_") || call.Type != "function" || call.Function.Name != "lookup" {
		t.Fatalf("tool call = %+v", call)
	}
	var arguments map[string]string
	if err := json.Unmarshal([]byte(call.Function.Arguments), &arguments); err != nil || len(arguments) != 1 || arguments["query"] != query {
		t.Fatalf("tool arguments = %q, error = %v", call.Function.Arguments, err)
	}
}

type streamChunk struct {
	ID      string `json:"id"`
	Created int64  `json:"created"`
	Object  string `json:"object"`
	Model   string `json:"model"`
	Choices []struct {
		Index int `json:"index"`
		Delta struct {
			Role      string `json:"role"`
			Content   string `json:"content"`
			ToolCalls []struct {
				Index *int `json:"index"`
				app.ToolCall
			} `json:"tool_calls"`
		} `json:"delta"`
		FinishReason *string `json:"finish_reason"`
	} `json:"choices"`
}

func TestSSEFramesCompletedTextAndAllowedToolCalls(t *testing.T) {
	const answer = "One completed reply.\nWith a second line."
	g := startTestGateway(t, driverPlan{Reply: strings.Join([]string{
		answer,
		fencedCall(`{"name":"unregistered","arguments":{}}`),
		fencedCall(`{"function":{"name":"lookup","arguments":"{\"query\":\"雪\"}"}}`),
	}, "\n")})
	input := `{"model":"gemini-web","messages":[{"role":"user","content":"Use the lookup tool."}],` +
		`"tools":[` + lookupDefinition + `],"stream":true,"stream_options":{"include_usage":true}}`
	response, body := g.chat(t, input)
	if response.StatusCode != http.StatusOK || response.Header.Get("Content-Type") != "text/event-stream" {
		t.Fatalf("stream response = %d %q", response.StatusCode, response.Header.Get("Content-Type"))
	}
	frames := strings.Split(string(body), "\n\n")
	if len(frames) != 6 || frames[4] != "data: [DONE]" || frames[5] != "" {
		t.Fatalf("SSE frames = %q", frames)
	}

	chunks := make([]streamChunk, 4)
	for index, frame := range frames[:4] {
		data, ok := strings.CutPrefix(frame, "data: ")
		if !ok || json.Unmarshal([]byte(data), &chunks[index]) != nil {
			t.Fatalf("invalid SSE frame = %q", frame)
		}
		chunk := chunks[index]
		if !strings.HasPrefix(chunk.ID, "chatcmpl-") || chunk.ID != chunks[0].ID || chunk.Created < 1 || chunk.Created != chunks[0].Created ||
			chunk.Object != "chat.completion.chunk" || chunk.Model != "gemini-web" || len(chunk.Choices) != 1 || chunk.Choices[0].Index != 0 {
			t.Fatalf("invalid chunk envelope = %+v", chunk)
		}
		if index < 3 && chunk.Choices[0].FinishReason != nil {
			t.Fatalf("stream finished early in frame %d", index)
		}
	}
	if chunks[0].Choices[0].Delta.Role != "assistant" || chunks[1].Choices[0].Delta.Content != answer {
		t.Fatalf("expected the assistant role followed by the completed answer, got %q", frames[:2])
	}
	calls := chunks[2].Choices[0].Delta.ToolCalls
	if len(calls) != 1 || calls[0].Index == nil || *calls[0].Index != 0 {
		t.Fatalf("stream tool calls = %+v", calls)
	}
	assertLookupCall(t, calls[0].ToolCall, "雪")
	if reason := chunks[3].Choices[0].FinishReason; reason == nil || *reason != "tool_calls" {
		t.Fatalf("stream finish frame = %q", frames[3])
	}
}
