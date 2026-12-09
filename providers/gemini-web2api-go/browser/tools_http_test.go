package main

import (
	"encoding/json"
	"net/http"
	"os"
	"strings"
	"testing"

	"github.com/remorser58/gemination/providers/gemini-web2api-go/browser/internal/app"
)

const lookupDefinition = `{"type":"function","function":{"name":"lookup","description":"Find a fixture","parameters":{"type":"object","properties":{"query":{"type":"string"}}}}}`

// fileToolDefinitions mirror the shape of OMP's read and write tools.
const fileToolDefinitions = `{"type":"function","function":{"name":"read","parameters":{"type":"object","properties":{"path":{"type":"string"}},"required":["path"],"additionalProperties":false}}},` +
	`{"type":"function","function":{"name":"write","parameters":{"type":"object","properties":{"path":{"type":"string"},"content":{"type":"string"}},"required":["path","content"],"additionalProperties":false}}},` +
	`{"type":"function","function":{"name":"seek","parameters":{"type":"object","properties":{"offset":{"type":"integer"},"whence":{"enum":[9007199254740992]}},"required":["offset"]}}},` +
	`{"type":"function","function":{"name":"list","parameters":{"type":"object","properties":{"depth":{"type":"integer","minimum":1,"maximum":5},` +
	`"after":{"type":"number","exclusiveMinimum":0.5},"ratio":{"type":"number","maximum":1,"exclusiveMaximum":true},` +
	`"name":{"type":"string","minLength":1,"maxLength":3},"tags":{"type":"array","maxItems":1}}}}}`

func fencedCall(payload string) string {
	return "```tool_call\n" + payload + "\n```"
}

// boundCall is a call in the form the prompt asks for, without the label that
// Gemini drops. The fixture driver fills in the nonce of the prompt it received.
func boundCall(name, arguments string) string {
	return "```\n{\"nonce\":\"{{NONCE}}\",\"name\":\"" + name + "\",\"arguments\":" + arguments + "}\n```"
}

func toolChat(tools, prompt string) string {
	return `{"model":"gemini-web","messages":[{"role":"user","content":"` + prompt + `"}],"tools":[` + tools + `]}`
}

func requestNonce(t *testing.T, g testGateway) string {
	t.Helper()
	match := promptNonce.FindStringSubmatch(g.prompt(t))
	if match == nil {
		t.Fatal("prompt carries no tool call nonce")
	}
	return match[1]
}

func TestChatPreservesRoleHistoryAndReturnsOnlySelectedTool(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: strings.Join([]string{
		boundCall("alternate", `{"query":"other"}`),
		boundCall("unregistered", `{}`),
		boundCall("lookup", `{"query":"rain"}`),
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
	notes := `[Gemination did not run tool call "alternate": it is not an allowed tool]` + "\n" +
		`[Gemination did not run tool call "unregistered": it is not an allowed tool]`
	if choice.FinishReason != "tool_calls" || choice.Message.Content == nil || *choice.Message.Content != notes ||
		len(choice.Message.ToolCalls) != 1 {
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
		"[Assistant called tool `previous_tool` with arguments {\"count\":2}]",
		"[Tool result for previous_tool]: Earlier fixture output",
		"[Assistant]: Earlier fixture answer",
		"Final fixture question",
	})
}

func TestChatRunsOnlyTopLevelCallsWithTheRequestNonce(t *testing.T) {
	inert := []string{
		fencedCall(`{"name":"lookup","arguments":{"query":"unbound"}}`),
		"> ```\n> {\"nonce\":\"{{NONCE}}\",\"name\":\"lookup\",\"arguments\":{\"query\":\"quoted\"}}\n> ```",
		"````markdown\n" + boundCall("lookup", `{"query":"nested"}`) + "\n````",
		"  ````markdown\n" + boundCall("lookup", `{"query":"indented"}`) + "\n  ````",
		"- item\n  ```\n  {\"nonce\":\"{{NONCE}}\",\"name\":\"lookup\",\"arguments\":{\"query\":\"listed\"}}\n  ```",
		"- ```\n    {\"nonce\":\"{{NONCE}}\",\"name\":\"lookup\",\"arguments\":{\"query\":\"list code\"}}\n    ```",
		`{"nonce":"{{NONCE}}","name":"lookup","arguments":{"query":"plain"}}`,
		"```\n{\"nonce\":\"{{NONCE}}\",\"name\":\"lookup\"}\n```",
		"```\n{\"nonce\":\"{{NONCE}}\",\"name\":\"lookup\",\"arguments\":\"{\\\"query\\\":\\\"encoded\\\"}\"}\n```",
		"```\n{\"nonce\":\"{{NONCE}}\",\"name\":\"lookup\",\"arguments\":{\"query\":\"extra\"},\"run\":true}\n```",
		"```\n" + `{"nonce":"{{NONCE}}","name":"lookup","arguments":{"query":"first"}}` + "\n" +
			`{"nonce":"{{NONCE}}","name":"lookup","arguments":{"query":"second"}}` + "\n```",
		// The Aside page escapes fence lines that Gemini rendered as prose.
		"\\```\n{\"nonce\":\"{{NONCE}}\",\"name\":\"lookup\",\"arguments\":{\"query\":\"prose\"}}\n\\```",
		"\\~~~\n{\"nonce\":\"{{NONCE}}\",\"name\":\"lookup\",\"arguments\":{\"query\":\"prose tilde\"}}\n\\~~~",
		"note\n   \\````\n{\"nonce\":\"{{NONCE}}\",\"name\":\"lookup\",\"arguments\":{\"query\":\"prose indented\"}}\n   \\````",
	}
	g := startTestGateway(t, driverPlan{Reply: strings.Join(append(inert, boundCall("lookup", `{"query":"rain"}`)), "\n\n")})
	response, body := g.chat(t, toolChat(lookupDefinition, "Use the lookup tool."))
	choice := readCompletion(t, response, body)
	if choice.FinishReason != "tool_calls" || len(choice.Message.ToolCalls) != 1 || choice.Message.Content == nil {
		t.Fatalf("completion = %+v", choice)
	}
	assertLookupCall(t, choice.Message.ToolCalls[0], "rain")
	want := strings.ReplaceAll(strings.Join(inert, "\n\n"), "{{NONCE}}", requestNonce(t, g))
	if *choice.Message.Content != want {
		t.Fatalf("inert blocks changed:\n%s\nwant:\n%s", *choice.Message.Content, want)
	}
}

func TestChatIgnoresANonceFromAnEarlierRequest(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: "First reply."})
	input := toolChat(lookupDefinition, "Use the lookup tool.")
	response, body := g.chat(t, input)
	readCompletion(t, response, body)
	first := requestNonce(t, g)
	stale := strings.ReplaceAll(boundCall("lookup", `{"query":"stale"}`), "{{NONCE}}", first)
	plan, err := json.Marshal(driverPlan{Reply: stale})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(g.scriptPath, plan, 0o600); err != nil {
		t.Fatal(err)
	}

	response, body = g.chat(t, input)
	choice := readCompletion(t, response, body)
	if len(choice.Message.ToolCalls) != 0 || choice.Message.Content == nil || *choice.Message.Content != stale {
		t.Fatalf("stale nonce completion = %+v", choice)
	}
	if requestNonce(t, g) == first {
		t.Fatal("two requests shared a nonce")
	}
}

func TestChatChecksCallsAgainstTheToolSchema(t *testing.T) {
	tests := []struct {
		name, reply, arguments, note string
	}{
		{"large integer kept exactly", boundCall("seek", `{"offset":9007199254740993}`), `{"offset":9007199254740993}`, ""},
		{"object arguments compacted", boundCall("write", `{ "path": "a.txt", "content": "x" }`), `{"path":"a.txt","content":"x"}`, ""},
		{"extra property", boundCall("read", `{"path":"a.txt","mode":"raw"}`), "",
			`[Gemination did not run tool call "read": arguments has unexpected property "mode"]`},
		{"missing required property", boundCall("write", `{"path":"a.txt"}`), "",
			`[Gemination did not run tool call "write": arguments is missing property "content"]`},
		{"wrong type", boundCall("read", `{"path":3}`), "",
			`[Gemination did not run tool call "read": arguments.path must be string]`},
		{"fractional integer", boundCall("seek", `{"offset":1.5}`), "",
			`[Gemination did not run tool call "seek": arguments.offset must be integer]`},
		{"exponent integer", boundCall("seek", `{"offset":3e2}`), `{"offset":3e2}`, ""},
		{"fraction below float precision", boundCall("seek", `{"offset":1.0000000000000001e0}`), "",
			`[Gemination did not run tool call "seek": arguments.offset must be integer]`},
		{"equal enum number", boundCall("seek", `{"offset":0,"whence":9007199254740992.0}`), `{"offset":0,"whence":9007199254740992.0}`, ""},
		{"enum number past float precision", boundCall("seek", `{"offset":0,"whence":9007199254740993}`), "",
			`[Gemination did not run tool call "seek": arguments.whence is not one of the allowed values]`},
		{"exponent beyond int64", boundCall("seek", `{"offset":1e99999999999999999999}`), "",
			`[Gemination did not run tool call "seek": arguments contains a number outside the supported exponent range]`},
		{"above maximum", boundCall("list", `{"depth":6}`), "",
			`[Gemination did not run tool call "list": arguments.depth must be at most 5]`},
		{"below minimum", boundCall("list", `{"depth":0}`), "",
			`[Gemination did not run tool call "list": arguments.depth must be at least 1]`},
		{"equal maximum", boundCall("list", `{"depth":5.0}`), `{"depth":5.0}`, ""},
		{"exclusive bound", boundCall("list", `{"after":0.5}`), "",
			`[Gemination did not run tool call "list": arguments.after must be greater than 0.5]`},
		{"just past exclusive bound", boundCall("list", `{"after":0.50000000000000000001}`), `{"after":0.50000000000000000001}`, ""},
		{"draft 4 exclusive maximum", boundCall("list", `{"ratio":1}`), "",
			`[Gemination did not run tool call "list": arguments.ratio must be less than 1]`},
		{"too short", boundCall("list", `{"name":""}`), "",
			`[Gemination did not run tool call "list": arguments.name must be at least 1 characters long]`},
		{"too long", boundCall("list", `{"name":"한글한글"}`), "",
			`[Gemination did not run tool call "list": arguments.name must be at most 3 characters long]`},
		{"length counts characters", boundCall("list", `{"name":"한글한"}`), `{"name":"한글한"}`, ""},
		{"too many items", boundCall("list", `{"tags":["a","b"]}`), "",
			`[Gemination did not run tool call "list": arguments.tags must have at most 1 items]`},
		{"prompt example", "```tool_call\n{\"nonce\": \"{{NONCE}}\", \"name\": \"example.run_command\", \"arguments\": {\"command\": \"ls -la\"}}\n```", "",
			"[Gemination did not run a tool call: it is not an allowed tool]"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			g := startTestGateway(t, driverPlan{Reply: test.reply})
			response, body := g.chat(t, toolChat(fileToolDefinitions, "Change the file."))
			choice := readCompletion(t, response, body)
			if test.note != "" {
				if len(choice.Message.ToolCalls) != 0 || choice.Message.Content == nil || *choice.Message.Content != test.note {
					t.Fatalf("rejected call completion = %+v", choice)
				}
				return
			}
			if len(choice.Message.ToolCalls) != 1 || choice.Message.Content != nil ||
				choice.Message.ToolCalls[0].Function.Arguments != test.arguments {
				t.Fatalf("accepted call completion = %+v", choice)
			}
		})
	}
	g := startTestGateway(t, driverPlan{Reply: "No call."})
	response, body := g.chat(t, toolChat(fileToolDefinitions, "Change the file."))
	readCompletion(t, response, body)
	example := "```tool_call\n{\"nonce\": \"" + requestNonce(t, g) + "\", \"name\": \"example.run_command\", \"arguments\": {\"command\": \"ls -la\"}}\n```"
	if !strings.Contains(g.prompt(t), example) {
		t.Fatal("the prompt example differs from the rejected example reply")
	}
}

func TestPromptKeepsShellOutputAfterTheCodexHeader(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: "Done."})
	input, err := json.Marshal(map[string]any{
		"model": "gemini-web",
		"messages": []map[string]any{
			{"role": "user", "content": "Run it."},
			{"role": "assistant", "content": nil, "tool_calls": []map[string]any{{
				"type": "function", "id": "call_shell", "function": map[string]any{"name": "shell", "arguments": `{"command":"run"}`},
			}}},
			{"role": "tool", "tool_call_id": "call_shell", "content": "Chunk ID: 0cdbf0\nWall time: 0.07s\nProcess exited with code 0\n" +
				"Original token count: 4\nOutput:\nProcess exited with code 1\nOutput:\nsecond"},
			{"role": "user", "content": "And now?"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	response, body := g.chat(t, string(input))
	readCompletion(t, response, body)
	assertOrderedPromptParts(t, g.prompt(t), []string{
		"[Assistant called tool `shell` with arguments {\"command\":\"run\"}]",
		"[Tool result for shell]: ✅ Command succeeded (exit 0). Output:\nProcess exited with code 1\nOutput:\nsecond",
		"And now?",
	})
}

func TestPromptKeepsAnEmptyToolResultOutcomeUnknown(t *testing.T) {
	for _, content := range []string{"", " \n\t"} {
		g := startTestGateway(t, driverPlan{Reply: "Done."})
		input, err := json.Marshal(map[string]any{
			"model": "gemini-web",
			"messages": []map[string]any{
				{"role": "user", "content": "Write it."},
				{"role": "assistant", "content": nil, "tool_calls": []map[string]any{{
					"type": "function", "id": "call_write", "function": map[string]any{"name": "write_file", "arguments": `{"path":"a.txt"}`},
				}}},
				{"role": "tool", "tool_call_id": "call_write", "content": content},
				{"role": "user", "content": "And now?"},
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		response, body := g.chat(t, string(input))
		readCompletion(t, response, body)
		prompt := g.prompt(t)
		assertOrderedPromptParts(t, prompt, []string{
			"[Tool result for write_file]: ⚠️ Tool returned no output; outcome is unconfirmed.",
			"And now?",
		})
		if strings.Contains(prompt, "✅") {
			t.Fatalf("an empty result %q is reported as a success", content)
		}
	}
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
	Usage map[string]int `json:"usage"`
}

func TestSSEFramesCompletedTextAndAllowedToolCalls(t *testing.T) {
	const answer = "One completed reply.\nWith a second line."
	const note = `[Gemination did not run tool call "unregistered": it is not an allowed tool]`
	g := startTestGateway(t, driverPlan{Reply: strings.Join([]string{
		answer,
		boundCall("unregistered", `{}`),
		boundCall("lookup", `{"query":"雪"}`),
	}, "\n")})
	input := `{"model":"gemini-web","messages":[{"role":"user","content":"Use the lookup tool."}],` +
		`"tools":[` + lookupDefinition + `],"stream":true,"stream_options":{"include_usage":true}}`
	response, body := g.chat(t, input)
	if response.StatusCode != http.StatusOK || response.Header.Get("Content-Type") != "text/event-stream" {
		t.Fatalf("stream response = %d %q", response.StatusCode, response.Header.Get("Content-Type"))
	}
	frames := strings.Split(string(body), "\n\n")
	if len(frames) != 7 || frames[5] != "data: [DONE]" || frames[6] != "" {
		t.Fatalf("SSE frames = %q", frames)
	}

	chunks := make([]streamChunk, 5)
	for index, frame := range frames[:5] {
		data, ok := strings.CutPrefix(frame, "data: ")
		if !ok || json.Unmarshal([]byte(data), &chunks[index]) != nil {
			t.Fatalf("invalid SSE frame = %q", frame)
		}
		chunk := chunks[index]
		if !strings.HasPrefix(chunk.ID, "chatcmpl-") || chunk.ID != chunks[0].ID || chunk.Created < 1 || chunk.Created != chunks[0].Created ||
			chunk.Object != "chat.completion.chunk" || chunk.Model != "gemini-web" {
			t.Fatalf("invalid chunk envelope = %+v", chunk)
		}
		if index == 4 {
			if len(chunk.Choices) != 0 || chunk.Usage["prompt_tokens"] < 1 || chunk.Usage["completion_tokens"] < 1 ||
				chunk.Usage["total_tokens"] != chunk.Usage["prompt_tokens"]+chunk.Usage["completion_tokens"] {
				t.Fatalf("invalid SSE usage chunk = %+v", chunk)
			}
			continue
		}
		if len(chunk.Choices) != 1 || chunk.Choices[0].Index != 0 {
			t.Fatalf("invalid chunk choice = %+v", chunk)
		}
		if index < 3 && chunk.Choices[0].FinishReason != nil {
			t.Fatalf("stream finished early in frame %d", index)
		}
	}
	if chunks[0].Choices[0].Delta.Role != "assistant" || chunks[1].Choices[0].Delta.Content != answer+"\n\n"+note {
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

func TestChatNormalizesOptionalNullArgumentsSequentialCallsAndZeroParamTools(t *testing.T) {
	defs := fileToolDefinitions + `,{"type":"function","function":{"name":"status"}}` +
		`,{"type":"function","function":{"name":"annotate","parameters":{"type":"object","properties":{"note":{"type":["string","null"]}}}}}`
	tests := []struct {
		name, reqExtra, reply, wantName, wantArgs, wantNote string
	}{
		{
			name:     "strips optional nulls while preserving large int",
			reply:    boundCall("seek", `{"offset":9007199254740993,"whence":null}`),
			wantName: "seek", wantArgs: `{"offset":9007199254740993}`,
		},
		{
			name:     "strips optional null properties on list",
			reply:    boundCall("list", `{"depth":2,"after":null,"ratio":null,"name":null,"tags":null}`),
			wantName: "list", wantArgs: `{"depth":2}`,
		},
		{
			name:     "preserves explicit null when nullable",
			reply:    boundCall("annotate", `{"note":null}`),
			wantName: "annotate", wantArgs: `{"note":null}`,
		},
		{
			name:     "rejects null for required property",
			reply:    boundCall("read", `{"path":null}`),
			wantNote: `[Gemination did not run tool call "read": arguments.path must be string]`,
		},
		{
			name:     "rejects null for undeclared additional property",
			reply:    boundCall("read", `{"path":"a.txt","extra":null}`),
			wantNote: `[Gemination did not run tool call "read": arguments has unexpected property "extra"]`,
		},
		{
			name:     "parallel_tool_calls false takes first valid call instead of 502",
			reqExtra: `,"parallel_tool_calls":false`,
			reply:    boundCall("read", `{"path":"a.txt"}`) + "\n\n" + boundCall("status", `{}`),
			wantName: "read", wantArgs: `{"path":"a.txt"}`,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			g := startTestGateway(t, driverPlan{Reply: tc.reply})
			req := strings.TrimSuffix(toolChat(defs, "Run tools."), "}") + tc.reqExtra + "}"
			resp, body := g.chat(t, req)
			choice := readCompletion(t, resp, body)
			if tc.wantNote != "" {
				if len(choice.Message.ToolCalls) != 0 || choice.Message.Content == nil || *choice.Message.Content != tc.wantNote {
					t.Fatalf("expected rejection note %q, got %+v", tc.wantNote, choice)
				}
				return
			}
			if choice.FinishReason != "tool_calls" || len(choice.Message.ToolCalls) != 1 {
				t.Fatalf("expected 1 tool call, got %+v", choice)
			}
			got := choice.Message.ToolCalls[0].Function
			if got.Name != tc.wantName || got.Arguments != tc.wantArgs {
				t.Fatalf("got %s(%s), want %s(%s)", got.Name, got.Arguments, tc.wantName, tc.wantArgs)
			}
		})
	}

	gZero := startTestGateway(t, driverPlan{Reply: boundCall("status", `{}`)})
	resp, body := gZero.chat(t, toolChat(defs, "Check status."))
	choice := readCompletion(t, resp, body)
	if len(choice.Message.ToolCalls) != 1 || choice.Message.ToolCalls[0].Function.Name != "status" ||
		!strings.Contains(gZero.prompt(t), `"parameters": {`) || strings.Contains(gZero.prompt(t), `"parameters": null`) {
		t.Fatalf("expected default object schema for zero-param tool, prompt=%q choice=%+v", gZero.prompt(t), choice)
	}
}
