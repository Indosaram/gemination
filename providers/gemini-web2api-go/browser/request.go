package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/remorser58/gemination/providers/gemini-web2api-go/browser/internal/app"
)

const (
	maxRequestBytes = 1 << 20
	maxPromptBytes  = 96 << 10
)

type chatRequest struct {
	Model               string          `json:"model"`
	Messages            json.RawMessage `json:"messages"`
	Tools               json.RawMessage `json:"tools"`
	ToolChoice          json.RawMessage `json:"tool_choice"`
	ParallelToolCalls   *bool           `json:"parallel_tool_calls"`
	Stream              bool            `json:"stream"`
	StreamOptions       *streamOptions  `json:"stream_options"`
	N                   *int            `json:"n"`
	Modalities          []string        `json:"modalities"`
	ResponseFormat      *responseFormat `json:"response_format"`
	ReasoningEffort     string          `json:"reasoning_effort"`
	EnableThinking      bool            `json:"enable_thinking"`
	Store               bool            `json:"store"`
	Logprobs            bool            `json:"logprobs"`
	TopLogprobs         int             `json:"top_logprobs"`
	Audio               json.RawMessage `json:"audio"`
	Stop                json.RawMessage `json:"stop"`
	FunctionCall        json.RawMessage `json:"function_call"`
	Functions           json.RawMessage `json:"functions"`
	Prediction          json.RawMessage `json:"prediction"`
	WebSearchOptions    json.RawMessage `json:"web_search_options"`
	MaxTokens           *int            `json:"max_tokens"`
	MaxCompletionTokens *int            `json:"max_completion_tokens"`
	Temperature         *float64        `json:"temperature"`
	TopP                *float64        `json:"top_p"`
}

type streamOptions struct {
	IncludeUsage bool `json:"include_usage"`
}

type responseFormat struct {
	Type string `json:"type"`
}

type submission struct {
	prompt string
	stream bool
	tools  toolPolicy
}

func readSubmission(w http.ResponseWriter, r *http.Request) (submission, *apiError) {
	body := http.MaxBytesReader(w, r.Body, maxRequestBytes)
	defer body.Close()
	data, err := io.ReadAll(body)
	if err != nil {
		var sizeError *http.MaxBytesError
		if errors.As(err, &sizeError) {
			return submission{}, &apiError{http.StatusRequestEntityTooLarge, "invalid_request_error", "request_too_large", "Request body exceeds the byte limit."}
		}
		return submission{}, invalidRequest("Unable to read request body.")
	}
	var request *chatRequest
	if !utf8.Valid(data) || json.Unmarshal(data, &request) != nil || request == nil {
		return submission{}, invalidRequest("Expected a JSON request object.")
	}
	if problem := request.checkOptions(); problem != nil {
		return submission{}, problem
	}
	messages, problem := parseMessages(request.Messages)
	if problem != nil {
		return submission{}, problem
	}
	tools, problem := parseTools(request)
	if problem != nil {
		return submission{}, problem
	}
	tools.nonce = app.NewToolNonce()
	prompt := app.FormatPrompt(messages, tools.definitions, tools.choice, tools.nonce)
	if strings.TrimSpace(prompt) == "" {
		return submission{}, invalidRequest("Messages must contain text or tool calls.")
	}
	if len(prompt) > maxPromptBytes {
		return submission{}, &apiError{http.StatusBadRequest, "invalid_request_error", "context_length_exceeded", "Formatted prompt exceeds the 96 KiB byte limit."}
	}
	return submission{prompt: prompt, stream: request.Stream, tools: tools}, nil
}

func (r chatRequest) checkOptions() *apiError {
	switch {
	case r.Model == "":
		return invalidRequest("A model is required.")
	case r.Model != modelID:
		return &apiError{http.StatusNotFound, "invalid_request_error", "model_not_found", "The requested model is unavailable."}
	case r.N != nil && *r.N != 1:
		return invalidRequest("Only one completion per request is supported.")
	case r.Modalities != nil && (len(r.Modalities) != 1 || r.Modalities[0] != "text"):
		return invalidRequest("Only the text modality is supported.")
	case r.ResponseFormat != nil && r.ResponseFormat.Type != "text":
		return invalidRequest("Only the text response format is supported.")
	case (r.ReasoningEffort != "" && r.ReasoningEffort != "none") || r.EnableThinking:
		return invalidRequest("Reasoning controls are unavailable for this model.")
	case r.StreamOptions != nil && !r.Stream:
		return invalidRequest("Stream options require stream to be true.")
	case r.Store || r.Logprobs || r.TopLogprobs != 0:
		return invalidRequest("Store and log probability controls are unsupported.")
	case present(r.Audio) || present(r.Stop) || present(r.Prediction) || present(r.WebSearchOptions):
		return invalidRequest("Audio, stop, prediction, and web search request options are unsupported.")
	case present(r.FunctionCall) || present(r.Functions):
		return invalidRequest("Use tools and tool_choice for function calls.")
	case r.MaxTokens != nil && *r.MaxTokens < 1, r.MaxCompletionTokens != nil && *r.MaxCompletionTokens < 1:
		return invalidRequest("Token limit hints must be positive integers.")
	case r.Temperature != nil && (*r.Temperature < 0 || *r.Temperature > 2), r.TopP != nil && (*r.TopP < 0 || *r.TopP > 1):
		return invalidRequest("Sampling hints must be within the OpenAI ranges.")
	default:
		return nil
	}
}

func present(raw json.RawMessage) bool {
	return len(raw) != 0 && !bytes.Equal(raw, []byte("null"))
}

func strictJSON(data []byte, value any) error {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(value); err != nil {
		return fmt.Errorf("decode JSON: %w", err)
	}
	if err := decoder.Decode(new(json.RawMessage)); !errors.Is(err, io.EOF) {
		return errors.New("expected one JSON value")
	}
	return nil
}
