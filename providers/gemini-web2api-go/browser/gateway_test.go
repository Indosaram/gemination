package main

import (
	"encoding/json"
	"net/http"
	"os"
	"strings"
	"testing"

	"github.com/remorser58/gemination/providers/gemini-web2api-go/browser/internal/app"
)

const validChat = `{"model":"gemini-web","messages":[{"role":"user","content":"What is next?"}]}`

func TestHealthAndAuthenticatedModelDiscovery(t *testing.T) {
	g := startTestGateway(t, driverPlan{})
	health, _ := g.request(t, httpRequest{method: http.MethodGet, path: "/"})
	if health.StatusCode != http.StatusOK {
		t.Fatalf("health status = %d", health.StatusCode)
	}
	unauthorized, denied := g.request(t, httpRequest{method: http.MethodGet, path: "/v1/models"})
	if unauthorized.Header.Get("WWW-Authenticate") != "Bearer" {
		t.Fatal("missing Bearer challenge")
	}
	assertAPIError(t, unauthorized, denied, http.StatusUnauthorized, "invalid_api_key")

	response, body := g.request(t, httpRequest{method: http.MethodGet, path: "/v1/models", key: testAPIKey})
	if response.StatusCode != http.StatusOK {
		t.Fatalf("model list status = %d", response.StatusCode)
	}
	var list struct {
		Object string `json:"object"`
		Data   []struct {
			ID               string   `json:"id"`
			Context          int      `json:"max_model_len"`
			Output           int      `json:"max_output_tokens"`
			Reasoning        *bool    `json:"reasoning"`
			InputModalities  []string `json:"input_modalities"`
			OutputModalities []string `json:"output_modalities"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &list); err != nil || list.Object != "list" || len(list.Data) != 1 {
		t.Fatalf("model list = %s, error = %v", body, err)
	}
	model := list.Data[0]
	if model.ID != "gemini-web" || model.Context != 16384 || model.Output != 4096 || model.Reasoning == nil || *model.Reasoning ||
		strings.Join(model.InputModalities, ",") != "text" || strings.Join(model.OutputModalities, ",") != "text" {
		t.Fatalf("model metadata = %+v", model)
	}
	g.assertNoDriver(t)
}

func TestChatRequiresBearerAndReturnsText(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: "One answer.\nSecond line."})
	for _, key := range []string{"", "invalid"} {
		response, body := g.request(t, httpRequest{method: http.MethodPost, path: chatPath, key: key, body: validChat})
		assertAPIError(t, response, body, http.StatusUnauthorized, "invalid_api_key")
	}
	g.assertNoDriver(t)

	input := `{"model":"gemini-web","messages":[{"role":"user","content":"A fixture question"}],"temperature":0.3,"top_p":0.95,"max_completion_tokens":512,"store":false}`
	response, body := g.chat(t, input)
	choice := readCompletion(t, response, body)
	if choice.Message.Content == nil || *choice.Message.Content != "One answer.\nSecond line." ||
		choice.Message.Role != "assistant" || choice.FinishReason != "stop" || len(choice.Message.ToolCalls) != 0 {
		t.Fatalf("text completion = %+v", choice)
	}
	if actual := g.prompt(t); actual != "A fixture question" {
		t.Fatalf("driver prompt = %q", actual)
	}
}

// Gemini Web shows these sentences in place of an answer when it fails a turn.
var geminiErrorSentences = []string{
	"I encountered an error doing what you asked. Could you try again?",
	"Sorry, something went wrong. Please try your request again.",
}

func TestGeminiErrorSentenceIsARetryableUpstreamError(t *testing.T) {
	for _, sentence := range geminiErrorSentences {
		for _, input := range []string{validChat, strings.TrimSuffix(validChat, "}") + `,"stream":true}`} {
			g := startTestGateway(t, driverPlan{Reply: sentence + "\n"})
			response, body := g.chat(t, input)
			assertAPIError(t, response, body, http.StatusBadGateway, "gemini_error_reply")
			if response.Header.Get("Content-Type") != "application/json" || !strings.Contains(string(body), `"type":"upstream_error"`) {
				t.Fatalf("error reply response = %q", body)
			}
		}
	}

	tests := []struct {
		name, reply, tools string
		calls              int
	}{
		{"longer reply", geminiErrorSentences[1] + " Here is the answer anyway.", "", 0},
		{"quoted sentence", "Gemini sometimes says \"" + geminiErrorSentences[0] + "\"", "", 0},
		{"sentence with a tool call", geminiErrorSentences[0] + "\n\n" + boundCall("lookup", `{"query":"rain"}`), lookupDefinition, 1},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			g := startTestGateway(t, driverPlan{Reply: test.reply})
			input := validChat
			if test.tools != "" {
				input = toolChat(test.tools, "Use the lookup tool.")
			}
			response, body := g.chat(t, input)
			choice := readCompletion(t, response, body)
			if len(choice.Message.ToolCalls) != test.calls || choice.Message.Content == nil {
				t.Fatalf("completion = %+v", choice)
			}
			if test.calls == 0 && *choice.Message.Content != test.reply ||
				test.calls == 1 && *choice.Message.Content != geminiErrorSentences[0] {
				t.Fatalf("content = %q", *choice.Message.Content)
			}
		})
	}
}

func TestChatSendsTheSamePromptAgainAfterAGeminiErrorSentence(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: geminiErrorSentences[1]})
	response, body := g.chat(t, validChat)
	assertAPIError(t, response, body, http.StatusBadGateway, "gemini_error_reply")

	plan, err := json.Marshal(driverPlan{Reply: "Recovered answer."})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(g.scriptPath, plan, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(g.scriptPath + ".started"); err != nil {
		t.Fatal(err)
	}
	response, body = g.chat(t, validChat)
	choice := readCompletion(t, response, body)
	if choice.Message.Content == nil || *choice.Message.Content != "Recovered answer." || choice.FinishReason != "stop" {
		t.Fatalf("retry completion = %+v", choice)
	}
	if _, err := os.Stat(g.scriptPath + ".started"); err != nil {
		t.Fatalf("retry did not reach the driver: %v", err)
	}
	if prompt := g.prompt(t); prompt != "What is next?" {
		t.Fatalf("retry prompt = %q", prompt)
	}
}

func TestChatRejectsInvalidRequestsBeforeDriverStart(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: "unexpected submission"})
	tests := []struct {
		name string
		body string
		want int
		code string
	}{
		{"unknown model", strings.Replace(validChat, "gemini-web", "unknown-model", 1), 404, "model_not_found"},
		{"malformed JSON", `{"model":"gemini-web"`, 400, "invalid_request"},
		{"trailing JSON", validChat + ` {}`, 400, "invalid_request"},
		{"missing messages", `{"model":"gemini-web"}`, 400, "invalid_request"},
		{"image content", `{"model":"gemini-web","messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"https://example.invalid/image"}}]}]}`, 400, "invalid_request"},
		{"multiple choices", `{"model":"gemini-web","n":2,"messages":[{"role":"user","content":"A question"}]}`, 400, "invalid_request"},
		{"unsupported output", `{"model":"gemini-web","modalities":["text","audio"],"messages":[{"role":"user","content":"A question"}]}`, 400, "invalid_request"},
		{"orphan tool result", `{"model":"gemini-web","messages":[{"role":"tool","tool_call_id":"unknown","content":"result"}]}`, 400, "invalid_request"},
		{"unknown tool choice", `{"model":"gemini-web","messages":[{"role":"user","content":"A question"}],"tool_choice":{"type":"function","function":{"name":"missing"}}}`, 400, "invalid_request"},
		{"overlong body", strings.Repeat(" ", maxRequestBytes) + validChat, 413, "request_too_large"},
		{"overlong prompt", strings.Replace(validChat, "What is next?", strings.Repeat("x", maxPromptBytes+1), 1), 400, "context_length_exceeded"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			response, body := g.chat(t, test.body)
			assertAPIError(t, response, body, test.want, test.code)
			g.assertNoDriver(t)
		})
	}
}

func assertAPIError(t *testing.T, response *http.Response, body []byte, status int, code string) {
	t.Helper()
	var result struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.Unmarshal(body, &result); err != nil || result.Error.Code != code || response.StatusCode != status {
		t.Fatalf("HTTP status = %d, body = %q, JSON error = %v, want %d %s", response.StatusCode, body, err, status, code)
	}
}

type responseChoice struct {
	Index   int `json:"index"`
	Message struct {
		Role      string         `json:"role"`
		Content   *string        `json:"content"`
		ToolCalls []app.ToolCall `json:"tool_calls"`
	} `json:"message"`
	FinishReason string `json:"finish_reason"`
}

func readCompletion(t *testing.T, response *http.Response, body []byte) responseChoice {
	t.Helper()
	var result struct {
		ID      string           `json:"id"`
		Model   string           `json:"model"`
		Object  string           `json:"object"`
		Choices []responseChoice `json:"choices"`
	}
	if err := json.Unmarshal(body, &result); err != nil || response.StatusCode != http.StatusOK ||
		result.Object != "chat.completion" || result.Model != "gemini-web" || !strings.HasPrefix(result.ID, "chatcmpl-") || len(result.Choices) != 1 {
		t.Fatalf("HTTP status = %d, body = %q, JSON error = %v", response.StatusCode, body, err)
	}
	return result.Choices[0]
}
