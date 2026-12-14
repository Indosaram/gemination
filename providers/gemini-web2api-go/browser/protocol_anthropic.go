package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/remorser58/gemination/providers/gemini-web2api-go/browser/internal/app"
)

type anthropicRequest struct {
	Model             string                  `json:"model"`
	System            json.RawMessage         `json:"system"`
	Messages          []anthropicMessage      `json:"messages"`
	Tools             []anthropicTool         `json:"tools"`
	ToolChoice        *anthropicToolChoice    `json:"tool_choice"`
	Thinking          *anthropicThinking      `json:"thinking"`
	OutputConfig      *anthropicOutputConfig  `json:"output_config"`
	MaxTokens         *int                    `json:"max_tokens"`
	Stream            bool                    `json:"stream"`
	Temperature       *float64                `json:"temperature"`
	TopP              *float64                `json:"top_p"`
	TopK              *int                    `json:"top_k"`
	StopSequences     []string                `json:"stop_sequences"`
	Metadata          json.RawMessage         `json:"metadata"`
	ContextManagement json.RawMessage         `json:"context_management"`
	Betas             json.RawMessage         `json:"betas"`
}

type anthropicMessage struct {
	Role    string          `json:"role"`
	Content json.RawMessage `json:"content"`
}

type anthropicTool struct {
	Type        string          `json:"type"`
	Name        string          `json:"name"`
	Description string          `json:"description"`
	InputSchema json.RawMessage `json:"input_schema"`
	Strict      bool            `json:"strict"`
}

type anthropicToolChoice struct {
	Type                   string `json:"type"`
	Name                   string `json:"name"`
	DisableParallelToolUse bool   `json:"disable_parallel_tool_use"`
}

type anthropicThinking struct {
	Type         string `json:"type"`
	BudgetTokens int    `json:"budget_tokens"`
}

type anthropicOutputConfig struct {
	Effort string           `json:"effort"`
	Format *responsesFormat `json:"format"`
}

func readAnthropicSubmission(w http.ResponseWriter, r *http.Request) (submission, *apiError) {
	data, problem := readBoundedRequestBody(w, r)
	if problem != nil {
		return submission{}, problem
	}
	sub, problem := parseAnthropicSubmission(data)
	if enabled, _ := r.Context().Value(managedContextKey{}).(bool); enabled {
		sub.preserveContext = true
	}
	return sub, problem
}

func parseAnthropicSubmission(data []byte) (submission, *apiError) {
	var req anthropicRequest
	if json.Unmarshal(data, &req) != nil {
		return submission{}, invalidRequest("Expected a JSON request object.")
	}
	if strings.TrimSpace(req.Model) == "" {
		return submission{}, invalidRequest("A model is required.")
	}
	if req.MaxTokens != nil && *req.MaxTokens < 1 {
		return submission{}, invalidRequest("max_tokens must be a positive integer.")
	}
	if len(req.Messages) == 0 {
		return submission{}, invalidRequest("messages must be a non-empty array.")
	}
	history, problem := parseAnthropicHistory(req.System, req.Messages)
	if problem != nil {
		return submission{}, problem
	}
	tools, problem := parseAnthropicTools(req.Tools, req.ToolChoice)
	if problem != nil {
		return submission{}, problem
	}
	effort, allowEffortFallback := parseAnthropicEffort(req.Thinking, req.OutputConfig)
	var rf *responseFormat
	if req.OutputConfig != nil && req.OutputConfig.Format != nil {
		rf, problem = parseResponsesFormat(&responsesTextOpts{Format: req.OutputConfig.Format})
		if problem != nil {
			return submission{}, problem
		}
	}
	scope, scopeOK := continuationScopeWithIgnored(data, "anthropic", nil, []string{
		"messages", "system", "stream", "max_tokens", "temperature",
		"top_p", "top_k", "stop_sequences", "metadata", "context_management", "betas",
	})
	return buildSubmissionFromMessages(
		req.Model,
		effort,
		allowEffortFallback,
		"anthropic",
		anthropicResponder{},
		req.Stream,
		true,
		scope,
		scopeOK,
		tools,
		rf,
		history,
	)
}

func parseAnthropicHistory(rawSystem json.RawMessage, messages []anthropicMessage) ([]requestMessage, *apiError) {
	var history []requestMessage
	if present(rawSystem) {
		systemText, ok := parseAnthropicTextPayload(rawSystem)
		if !ok {
			return nil, invalidRequest("system must be a string or an array of text blocks.")
		}
		if systemText != "" {
			history = append(history, requestMessage{Role: "system", Content: systemText})
		}
	}
	for _, msg := range messages {
		switch msg.Role {
		case "assistant":
			parsed, problem := parseAnthropicAssistantMessage(msg.Content)
			if problem != nil {
				return nil, problem
			}
			history = append(history, parsed)
		case "user":
			msgs, problem := parseAnthropicUserMessage(msg.Content)
			if problem != nil {
				return nil, problem
			}
			history = append(history, msgs...)
		default:
			return nil, invalidRequest(fmt.Sprintf("Unsupported Anthropic message role %q.", msg.Role))
		}
	}
	if len(history) == 0 {
		return nil, invalidRequest("messages must contain at least one non-empty turn.")
	}
	return history, nil
}

func parseAnthropicTextPayload(raw json.RawMessage) (string, bool) {
	var str string
	if json.Unmarshal(raw, &str) == nil {
		return str, true
	}
	var blocks []map[string]any
	if json.Unmarshal(raw, &blocks) != nil {
		return "", false
	}
	parts := make([]string, 0, len(blocks))
	for _, block := range blocks {
		blockType, _ := block["type"].(string)
		if blockType != "text" {
			return "", false
		}
		text, ok := block["text"].(string)
		if !ok {
			return "", false
		}
		parts = append(parts, text)
	}
	return strings.Join(parts, "\n"), true
}

func parseAnthropicAssistantMessage(raw json.RawMessage) (requestMessage, *apiError) {
	var text string
	if json.Unmarshal(raw, &text) == nil {
		return requestMessage{Role: "assistant", Content: text}, nil
	}
	var blocks []json.RawMessage
	if json.Unmarshal(raw, &blocks) != nil {
		return requestMessage{}, invalidRequest("Assistant content must be a string or array of content blocks.")
	}
	var texts []string
	var calls []app.ToolCall
	for _, rawBlock := range blocks {
		var block struct {
			Type  string          `json:"type"`
			Text  string          `json:"text"`
			ID    string          `json:"id"`
			Name  string          `json:"name"`
			Input json.RawMessage `json:"input"`
		}
		if json.Unmarshal(rawBlock, &block) != nil {
			return requestMessage{}, invalidRequest("Each assistant content block must be a JSON object.")
		}
		switch block.Type {
		case "text":
			texts = append(texts, block.Text)
		case "thinking", "redacted_thinking":
			// Thinking signatures from earlier turns stay internal and are ignored cleanly.
		case "tool_use":
			args := strings.TrimSpace(string(block.Input))
			if args == "" || args == "null" {
				args = "{}"
			}
			calls = append(calls, app.ToolCall{
				ID:       block.ID,
				Type:     "function",
				Function: app.ToolCallFunction{Name: block.Name, Arguments: args},
			})
		default:
			return requestMessage{}, invalidRequest(fmt.Sprintf("Unsupported assistant content block type %q.", block.Type))
		}
	}
	return requestMessage{
		Role:      "assistant",
		Content:   strings.Join(texts, "\n"),
		ToolCalls: calls,
	}, nil
}

func parseAnthropicUserMessage(raw json.RawMessage) ([]requestMessage, *apiError) {
	var text string
	if json.Unmarshal(raw, &text) == nil {
		return []requestMessage{{Role: "user", Content: text}}, nil
	}
	var blocks []json.RawMessage
	if json.Unmarshal(raw, &blocks) != nil {
		return nil, invalidRequest("User content must be a string or array of content blocks.")
	}
	var toolMsgs []requestMessage
	var texts []string
	for _, rawBlock := range blocks {
		var block struct {
			Type      string          `json:"type"`
			Text      string          `json:"text"`
			ToolUseID string          `json:"tool_use_id"`
			Content   json.RawMessage `json:"content"`
			IsError   bool            `json:"is_error"`
			Source    *struct {
				Type      string `json:"type"`
				MediaType string `json:"media_type"`
				Data      string `json:"data"`
			} `json:"source"`
		}
		if json.Unmarshal(rawBlock, &block) != nil {
			return nil, invalidRequest("Each user content block must be a JSON object.")
		}
		switch block.Type {
		case "text":
			texts = append(texts, block.Text)
		case "document":
			if block.Source != nil && block.Source.Type == "text" {
				texts = append(texts, block.Source.Data)
			} else {
				return nil, invalidRequest("Only plain-text document blocks are supported.")
			}
		case "tool_result":
			contentStr := ""
			if present(block.Content) {
				parsed, ok := parseAnthropicTextPayload(block.Content)
				if !ok {
					return nil, invalidRequest("tool_result.content must be text or text blocks.")
				}
				contentStr = parsed
			}
			if block.IsError {
				if contentStr != "" {
					contentStr = "[Error]: " + contentStr
				} else {
					contentStr = "[Error]"
				}
			}
			toolMsgs = append(toolMsgs, requestMessage{
				Role:       "tool",
				ToolCallID: block.ToolUseID,
				Content:    contentStr,
			})
		default:
			return nil, invalidRequest(fmt.Sprintf("Unsupported user content block type %q.", block.Type))
		}
	}
	var out []requestMessage
	out = append(out, toolMsgs...)
	if len(texts) > 0 || len(toolMsgs) == 0 {
		out = append(out, requestMessage{Role: "user", Content: strings.Join(texts, "\n")})
	}
	return out, nil
}

func parseAnthropicTools(tools []anthropicTool, choice *anthropicToolChoice) (toolPolicy, *apiError) {
	inputs := make([]toolDefinitionInput, 0, len(tools))
	for _, t := range tools {
		if t.Type != "" && t.Type != "custom" {
			return toolPolicy{}, invalidRequest(fmt.Sprintf("Unsupported Anthropic tool type %q.", t.Type))
		}
		inputs = append(inputs, toolDefinitionInput{
			Name:        t.Name,
			Description: t.Description,
			Parameters:  t.InputSchema,
			Strict:      t.Strict,
		})
	}
	allowParallel := true
	var rawChoice json.RawMessage
	if choice != nil {
		if choice.DisableParallelToolUse {
			allowParallel = false
		}
		switch choice.Type {
		case "", "auto":
			rawChoice = json.RawMessage(`"auto"`)
		case "any":
			rawChoice = json.RawMessage(`"required"`)
		case "none":
			rawChoice = json.RawMessage(`"none"`)
		case "tool":
			if strings.TrimSpace(choice.Name) == "" {
				return toolPolicy{}, invalidRequest("tool_choice.name is required when type is tool.")
			}
			encoded, _ := json.Marshal(map[string]any{
				"type":     "function",
				"function": map[string]string{"name": choice.Name},
			})
			rawChoice = encoded
		default:
			return toolPolicy{}, invalidRequest(fmt.Sprintf("Unsupported tool_choice.type %q.", choice.Type))
		}
	}
	return buildToolPolicy(inputs, rawChoice, allowParallel)
}

func parseAnthropicEffort(thinking *anthropicThinking, outCfg *anthropicOutputConfig) (string, bool) {
	if outCfg != nil && outCfg.Effort != "" {
		switch strings.ToLower(strings.TrimSpace(outCfg.Effort)) {
		case "low":
			return "low", true
		case "medium":
			return "medium", true
		case "high", "max":
			return "high", true
		}
	}
	if thinking == nil {
		return "", true
	}
	switch strings.ToLower(strings.TrimSpace(thinking.Type)) {
	case "disabled":
		return "none", false
	case "enabled", "adaptive":
		switch {
		case thinking.BudgetTokens >= 16384:
			return "high", true
		case thinking.BudgetTokens >= 4096:
			return "medium", true
		case thinking.BudgetTokens > 0:
			return "low", true
		default:
			return "medium", true
		}
	default:
		return "", true
	}
}

func (g *gateway) anthropicCountTokens(w http.ResponseWriter, r *http.Request) {
	request, problem := readAnthropicSubmission(w, r)
	if problem != nil {
		anthropicResponder{}.writeError(w, problem)
		return
	}
	if _, _, listed := g.webModelForSubmission(request); !listed {
		anthropicResponder{}.writeError(w, modelNotFound)
		return
	}
	writeJSON(w, http.StatusOK, map[string]int{
		"input_tokens": estimateBytesTokens(len(request.prompt)),
	})
}

func (p *gatewayPool) anthropicCountTokens(w http.ResponseWriter, r *http.Request) {
	request, problem := readAnthropicSubmission(w, r)
	if problem != nil {
		anthropicResponder{}.writeError(w, problem)
		return
	}
	p.mu.Lock()
	listedAny := false
	for _, acc := range p.accounts {
		if _, _, ok := acc.gateway.webModelForSubmission(request); ok {
			listedAny = true
			break
		}
	}
	p.mu.Unlock()
	if !listedAny {
		anthropicResponder{}.writeError(w, modelNotFound)
		return
	}
	writeJSON(w, http.StatusOK, map[string]int{
		"input_tokens": estimateBytesTokens(len(request.prompt)),
	})
}

type anthropicResponder struct{}

func anthropicErrorType(status int) string {
	switch status {
	case http.StatusUnauthorized:
		return "authentication_error"
	case http.StatusNotFound:
		return "not_found_error"
	case http.StatusTooManyRequests:
		return "rate_limit_error"
	default:
		if status >= 500 {
			return "api_error"
		}
		return "invalid_request_error"
	}
}

func (anthropicResponder) writeError(w http.ResponseWriter, problem *apiError) {
	writeJSON(w, problem.status, map[string]any{
		"type": "error",
		"error": map[string]string{
			"type":    anthropicErrorType(problem.status),
			"message": problem.message,
		},
	})
}

func (anthropicResponder) prepareMessage(message completionMessage) completionMessage {
	if len(message.ToolCalls) == 0 {
		return message
	}
	calls := make([]app.ToolCall, len(message.ToolCalls))
	copy(calls, message.ToolCalls)
	for i := range calls {
		id := calls[i].ID
		switch {
		case strings.HasPrefix(id, "toolu_"):
		case strings.HasPrefix(id, "call_"):
			calls[i].ID = "toolu_" + strings.TrimPrefix(id, "call_")
		case id == "":
			calls[i].ID = "toolu_" + randProtocolHex(24)
		default:
			calls[i].ID = "toolu_" + id
		}
	}
	message.ToolCalls = calls
	return message
}

func (anthropicResponder) newSSE(w http.ResponseWriter, model string, _ time.Time) sseStreamWriter {
	flusher, _ := w.(http.Flusher)
	return &anthropicSSEWriter{
		w:       w,
		flusher: flusher,
		id:      "msg_" + randProtocolHex(24),
		model:   model,
	}
}

func (anthropicResponder) writeCompletion(w http.ResponseWriter, sse sseStreamWriter, stream, _ bool, model string, message completionMessage, usage map[string]int) {
	if stream {
		if sse == nil {
			sse = anthropicResponder{}.newSSE(w, model, time.Now())
		}
		if message.Content != "" {
			sse.SendContent(message.Content)
		}
		if len(message.ToolCalls) > 0 {
			sse.SendToolCalls(message.ToolCalls)
		}
		stopReason := "end_turn"
		if len(message.ToolCalls) > 0 {
			stopReason = "tool_use"
		}
		sse.Finish(stopReason, usage)
		return
	}
	blocks := make([]map[string]any, 0, len(message.ToolCalls)+1)
	if message.Content != "" || len(message.ToolCalls) == 0 {
		blocks = append(blocks, map[string]any{"type": "text", "text": message.Content})
	}
	for _, tc := range message.ToolCalls {
		input := map[string]any{}
		if json.Unmarshal([]byte(tc.Function.Arguments), &input) != nil || input == nil {
			input = map[string]any{}
		}
		blocks = append(blocks, map[string]any{
			"type":  "tool_use",
			"id":    tc.ID,
			"name":  tc.Function.Name,
			"input": input,
		})
	}
	stopReason := "end_turn"
	if len(message.ToolCalls) > 0 {
		stopReason = "tool_use"
	}
	payload := map[string]any{
		"id":            "msg_" + randProtocolHex(24),
		"type":          "message",
		"role":          "assistant",
		"model":         model,
		"content":       blocks,
		"stop_reason":   stopReason,
		"stop_sequence": nil,
		"usage": map[string]int{
			"input_tokens":  usage["prompt_tokens"],
			"output_tokens": usage["completion_tokens"],
		},
	}
	writeJSON(w, http.StatusOK, payload)
}

type anthropicSSEWriter struct {
	w         http.ResponseWriter
	flusher   http.Flusher
	id        string
	model     string
	started   bool
	nextIndex int
	hasBlocks bool
}

func (s *anthropicSSEWriter) Started() bool { return s.started }

func (s *anthropicSSEWriter) emit(eventName string, payload map[string]any) {
	encoded, _ := json.Marshal(payload)
	fmt.Fprintf(s.w, "event: %s\ndata: %s\n\n", eventName, encoded)
	if s.flusher != nil {
		s.flusher.Flush()
	}
}

func (s *anthropicSSEWriter) start() {
	if s.started {
		return
	}
	s.started = true
	setSSEHeaders(s.w)
	s.w.WriteHeader(http.StatusOK)
	s.emit("message_start", map[string]any{
		"type": "message_start",
		"message": map[string]any{
			"id":            s.id,
			"type":          "message",
			"role":          "assistant",
			"model":         s.model,
			"content":       []any{},
			"stop_reason":   nil,
			"stop_sequence": nil,
			"usage":         map[string]int{"input_tokens": 0, "output_tokens": 0},
		},
	})
	s.emit("ping", map[string]any{"type": "ping"})
}

func (s *anthropicSSEWriter) Ping() {
	s.start()
	s.emit("ping", map[string]any{"type": "ping"})
}

func (s *anthropicSSEWriter) SendContent(delta string) {
	if delta == "" {
		return
	}
	s.start()
	idx := s.nextIndex
	s.nextIndex++
	s.hasBlocks = true
	s.emit("content_block_start", map[string]any{
		"type":          "content_block_start",
		"index":         idx,
		"content_block": map[string]any{"type": "text", "text": ""},
	})
	s.emit("content_block_delta", map[string]any{
		"type":  "content_block_delta",
		"index": idx,
		"delta": map[string]any{"type": "text_delta", "text": delta},
	})
	s.emit("content_block_stop", map[string]any{
		"type":  "content_block_stop",
		"index": idx,
	})
}

func (s *anthropicSSEWriter) SendToolCalls(tcs []app.ToolCall) {
	s.start()
	for _, tc := range tcs {
		idx := s.nextIndex
		s.nextIndex++
		s.hasBlocks = true
		s.emit("content_block_start", map[string]any{
			"type":  "content_block_start",
			"index": idx,
			"content_block": map[string]any{
				"type":  "tool_use",
				"id":    tc.ID,
				"name":  tc.Function.Name,
				"input": map[string]any{},
			},
		})
		s.emit("content_block_delta", map[string]any{
			"type":  "content_block_delta",
			"index": idx,
			"delta": map[string]any{"type": "input_json_delta", "partial_json": tc.Function.Arguments},
		})
		s.emit("content_block_stop", map[string]any{
			"type":  "content_block_stop",
			"index": idx,
		})
	}
}

func (s *anthropicSSEWriter) Finish(reason string, usage map[string]int) {
	s.start()
	if !s.hasBlocks {
		idx := s.nextIndex
		s.nextIndex++
		s.hasBlocks = true
		s.emit("content_block_start", map[string]any{
			"type":          "content_block_start",
			"index":         idx,
			"content_block": map[string]any{"type": "text", "text": ""},
		})
		s.emit("content_block_stop", map[string]any{
			"type":  "content_block_stop",
			"index": idx,
		})
	}
	stopReason := "end_turn"
	if reason == "tool_use" || reason == "tool_calls" {
		stopReason = "tool_use"
	}
	s.emit("message_delta", map[string]any{
		"type": "message_delta",
		"delta": map[string]any{
			"stop_reason":   stopReason,
			"stop_sequence": nil,
		},
		"usage": map[string]int{
			"input_tokens":  usage["prompt_tokens"],
			"output_tokens": usage["completion_tokens"],
		},
	})
	s.emit("message_stop", map[string]any{"type": "message_stop"})
}

func (s *anthropicSSEWriter) Fail(err error) {
	s.start()
	s.emit("error", map[string]any{
		"type": "error",
		"error": map[string]string{
			"type":    "api_error",
			"message": err.Error(),
		},
	})
}
