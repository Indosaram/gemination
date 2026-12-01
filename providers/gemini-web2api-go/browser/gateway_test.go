package main

import (
	"encoding/json"
	"net/http"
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
