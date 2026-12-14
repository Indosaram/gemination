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
	// Accept up to 8 MiB transcripts so long multi-turn agent sessions can be
	// continued natively or compacted cleanly without 413 rejections.
	maxRequestBytes = 8 << 20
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
	Seed                *int            `json:"seed"`
	FrequencyPenalty    *float64        `json:"frequency_penalty"`
	PresencePenalty     *float64        `json:"presence_penalty"`
	ServiceTier         *string         `json:"service_tier"`
	Metadata            json.RawMessage `json:"metadata"`
}

type streamOptions struct {
	IncludeUsage bool `json:"include_usage"`
}

type submission struct {
	model               string
	prompt              string
	stream              bool
	includeUsage        bool
	trackConversation   bool
	tools               toolPolicy
	responseFormat      *responseFormat
	effort              string
	allowEffortFallback bool
	modelFamilyFallback string
	responder           protocolResponder
	history             []requestMessage
	formatted           []map[string]any
	scope               continuationKey
	results             []map[string]any
	preserveContext     bool
}

func (s submission) protocol() protocolResponder {
	if s.responder != nil {
		return s.responder
	}
	return openAIChatResponder{}
}

func readBoundedRequestBody(w http.ResponseWriter, r *http.Request) ([]byte, *apiError) {
	body := http.MaxBytesReader(w, r.Body, maxRequestBytes)
	defer body.Close()
	data, err := io.ReadAll(body)
	if err != nil {
		var sizeError *http.MaxBytesError
		if errors.As(err, &sizeError) {
			return nil, &apiError{http.StatusRequestEntityTooLarge, "invalid_request_error", "request_too_large", "Request body exceeds the byte limit."}
		}
		return nil, invalidRequest("Unable to read request body.")
	}
	return data, nil
}

func readSubmission(w http.ResponseWriter, r *http.Request) (submission, *apiError) {
	data, problem := readBoundedRequestBody(w, r)
	if problem != nil {
		return submission{}, problem
	}
	s, problem := parseSubmission(data)
	if enabled, _ := r.Context().Value(managedContextKey{}).(bool); enabled {
		s.preserveContext = true
	}
	return s, problem
}

func buildSubmissionFromMessages(
	model string,
	effort string,
	allowEffortFallback bool,
	modelFamilyFallback string,
	responder protocolResponder,
	stream bool,
	includeUsage bool,
	scope continuationKey,
	scopeOK bool,
	tools toolPolicy,
	rf *responseFormat,
	history []requestMessage,
) (submission, *apiError) {
	messages, problem := formatMessages(history)
	if problem != nil {
		return submission{}, problem
	}
	if len(tools.allowed) != 0 {
		tools.nonce = app.NewToolNonce()
	}
	results := orderToolResults(history, messages)
	prompt := appendResponseFormatPrompt(
		app.FormatPrompt(messages, tools.definitions, tools.choice, tools.nonce, tools.allowParallel),
		rf,
	)
	if strings.TrimSpace(prompt) == "" {
		return submission{}, invalidRequest("Messages must contain text or tool calls.")
	}
	return submission{
		model:               model,
		prompt:              prompt,
		stream:              stream,
		includeUsage:        includeUsage,
		trackConversation:   scopeOK && len(history) > 0,
		tools:               tools,
		responseFormat:      rf,
		effort:              effort,
		allowEffortFallback: allowEffortFallback,
		modelFamilyFallback: modelFamilyFallback,
		responder:           responder,
		history:             history,
		formatted:           messages,
		scope:               scope,
		results:             results,
	}, nil
}

func parseSubmission(data []byte) (submission, *apiError) {
	var request *chatRequest
	if !utf8.Valid(data) || json.Unmarshal(data, &request) != nil || request == nil {
		return submission{}, invalidRequest("Expected a JSON request object.")
	}
	if problem := request.checkOptions(); problem != nil {
		return submission{}, problem
	}
	var history []requestMessage
	if strictJSON(request.Messages, &history) != nil {
		return submission{}, invalidRequest("Messages must be a non-empty array of chat messages.")
	}
	tools, problem := parseTools(request)
	if problem != nil {
		return submission{}, problem
	}
	scope, scopeOK := continuationScope(data)
	return buildSubmissionFromMessages(
		request.Model,
		request.ReasoningEffort,
		false,
		"",
		openAIChatResponder{},
		request.Stream,
		request.StreamOptions != nil && request.StreamOptions.IncludeUsage,
		scope,
		scopeOK,
		tools,
		request.ResponseFormat,
		history,
	)
}

func (r chatRequest) checkOptions() *apiError {
	switch {
	case r.Model == "":
		return invalidRequest("A model is required.")
	case r.N != nil && *r.N != 1:
		return invalidRequest("Only one completion per request is supported.")
	case r.Modalities != nil && (len(r.Modalities) != 1 || r.Modalities[0] != "text"):
		return invalidRequest("Only the text modality is supported.")
	case validateResponseFormat(r.ResponseFormat) != nil:
		return validateResponseFormat(r.ResponseFormat)
	case r.EnableThinking:
		return reasoningUnavailable
	case r.StreamOptions != nil && !r.Stream:
		return invalidRequest("Stream options require stream to be true.")
	case r.Logprobs || r.TopLogprobs != 0:
		return invalidRequest("Log probability controls are unsupported.")
	case present(r.Audio) || present(r.Prediction) || present(r.WebSearchOptions):
		return invalidRequest("Audio, prediction, and web search request options are unsupported.")
	case !validStopSequences(r.Stop):
		return invalidRequest("Stop sequences must be a string or an array of at most 4 strings.")
	case present(r.Metadata) && !jsonObject(r.Metadata):
		return invalidRequest("Metadata must be a JSON object.")
	case present(r.FunctionCall) || present(r.Functions):
		return invalidRequest("Use tools and tool_choice for function calls.")
	case r.MaxTokens != nil && *r.MaxTokens < 1, r.MaxCompletionTokens != nil && *r.MaxCompletionTokens < 1:
		return invalidRequest("Token limit hints must be positive integers.")
	case r.Temperature != nil && (*r.Temperature < 0 || *r.Temperature > 2), r.TopP != nil && (*r.TopP < 0 || *r.TopP > 1):
		return invalidRequest("Sampling hints must be within the OpenAI ranges.")
	case r.FrequencyPenalty != nil && (*r.FrequencyPenalty < -2 || *r.FrequencyPenalty > 2),
		r.PresencePenalty != nil && (*r.PresencePenalty < -2 || *r.PresencePenalty > 2):
		return invalidRequest("Frequency and presence penalties must be between -2 and 2.")
	default:
		return nil
	}
}

func validStopSequences(raw json.RawMessage) bool {
	if !present(raw) {
		return true
	}
	var single string
	if strictJSON(raw, &single) == nil {
		return true
	}
	var multi []string
	return strictJSON(raw, &multi) == nil && len(multi) <= 4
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
