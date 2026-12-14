package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/remorser58/gemination/providers/gemini-web2api-go/browser/internal/app"
)

func randProtocolHex(n int) string {
	b := make([]byte, (n+1)/2)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)[:n]
}

func setSSEHeaders(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
}

type responsesRequest struct {
	Model              string             `json:"model"`
	Input              json.RawMessage    `json:"input"`
	Instructions       string             `json:"instructions"`
	Tools              json.RawMessage    `json:"tools"`
	ToolChoice         json.RawMessage    `json:"tool_choice"`
	ParallelToolCalls  *bool              `json:"parallel_tool_calls"`
	Stream             bool               `json:"stream"`
	Reasoning          *responsesReason   `json:"reasoning"`
	Text               *responsesTextOpts `json:"text"`
	PreviousResponseID string             `json:"previous_response_id"`
	MaxOutputTokens    *int               `json:"max_output_tokens"`
	Temperature        *float64           `json:"temperature"`
	TopP               *float64           `json:"top_p"`
	Store              *bool              `json:"store"`
	Include            json.RawMessage    `json:"include"`
	Metadata           json.RawMessage    `json:"metadata"`
	PromptCacheKey     string             `json:"prompt_cache_key"`
	SafetyIdentifier   string             `json:"safety_identifier"`
	Truncation         string             `json:"truncation"`
	ServiceTier        string             `json:"service_tier"`
	StreamOptions      json.RawMessage    `json:"stream_options"`
}

type responsesReason struct {
	Effort string `json:"effort"`
}

type responsesTextOpts struct {
	Format *responsesFormat `json:"format"`
}

type responsesFormat struct {
	Type        string          `json:"type"`
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Schema      json.RawMessage `json:"schema"`
	Strict      *bool           `json:"strict"`
}

type responsesToolDef struct {
	Type        string           `json:"type"`
	Name        string           `json:"name"`
	Description string           `json:"description"`
	Parameters  json.RawMessage  `json:"parameters"`
	Strict      bool             `json:"strict"`
	Function    *requestFunction `json:"function"`
}

func readResponsesSubmission(w http.ResponseWriter, r *http.Request) (submission, *apiError) {
	data, problem := readBoundedRequestBody(w, r)
	if problem != nil {
		return submission{}, problem
	}
	sub, problem := parseResponsesSubmission(data)
	if enabled, _ := r.Context().Value(managedContextKey{}).(bool); enabled {
		sub.preserveContext = true
	}
	return sub, problem
}

func parseResponsesSubmission(data []byte) (submission, *apiError) {
	var req responsesRequest
	if json.Unmarshal(data, &req) != nil {
		return submission{}, invalidRequest("Expected a JSON request object.")
	}
	if strings.TrimSpace(req.Model) == "" {
		return submission{}, invalidRequest("A model is required.")
	}
	if strings.TrimSpace(req.PreviousResponseID) != "" {
		return submission{}, invalidRequest("previous_response_id is unsupported; send full input items instead.")
	}
	if req.MaxOutputTokens != nil && *req.MaxOutputTokens < 1 {
		return submission{}, invalidRequest("max_output_tokens must be a positive integer.")
	}
	if req.Temperature != nil && (*req.Temperature < 0 || *req.Temperature > 2) {
		return submission{}, invalidRequest("temperature must be between 0 and 2.")
	}
	if req.TopP != nil && (*req.TopP < 0 || *req.TopP > 1) {
		return submission{}, invalidRequest("top_p must be between 0 and 1.")
	}

	effort, allowEffortFallback, problem := parseResponsesEffort(req.Reasoning)
	if problem != nil {
		return submission{}, problem
	}
	rf, problem := parseResponsesFormat(req.Text)
	if problem != nil {
		return submission{}, problem
	}
	tools, problem := parseResponsesTools(req.Tools, req.ToolChoice, req.ParallelToolCalls)
	if problem != nil {
		return submission{}, problem
	}
	history, problem := parseResponsesHistory(req.Instructions, req.Input)
	if problem != nil {
		return submission{}, problem
	}
	scope, scopeOK := continuationScopeWithIgnored(data, "responses", nil, []string{
		"input", "instructions", "stream", "stream_options", "max_output_tokens",
		"temperature", "top_p", "store", "metadata", "include",
		"prompt_cache_key", "safety_identifier", "truncation", "service_tier",
	})
	return buildSubmissionFromMessages(
		req.Model,
		effort,
		allowEffortFallback,
		"",
		responsesResponder{},
		req.Stream,
		req.Stream,
		scope,
		scopeOK,
		tools,
		rf,
		history,
	)
}

func parseResponsesEffort(r *responsesReason) (string, bool, *apiError) {
	if r == nil || strings.TrimSpace(r.Effort) == "" {
		return "", false, nil
	}
	switch strings.ToLower(strings.TrimSpace(r.Effort)) {
	case "none":
		return "none", false, nil
	case "minimal":
		return "low", true, nil
	case "low":
		return "low", false, nil
	case "medium":
		return "medium", false, nil
	case "high":
		return "high", false, nil
	case "xhigh":
		return "high", true, nil
	default:
		return "", false, invalidRequest("reasoning.effort must be none, minimal, low, medium, high, or xhigh.")
	}
}

func parseResponsesFormat(t *responsesTextOpts) (*responseFormat, *apiError) {
	if t == nil || t.Format == nil || strings.TrimSpace(t.Format.Type) == "" {
		return nil, nil
	}
	rf := &responseFormat{Type: t.Format.Type}
	if t.Format.Type == "json_schema" {
		rf.JSONSchema = &responseFormatSchema{
			Name:        t.Format.Name,
			Description: t.Format.Description,
			Schema:      t.Format.Schema,
			Strict:      t.Format.Strict,
		}
	}
	if problem := validateResponseFormat(rf); problem != nil {
		return nil, problem
	}
	return rf, nil
}

func parseResponsesTools(rawTools, rawChoice json.RawMessage, parallel *bool) (toolPolicy, *apiError) {
	var defs []responsesToolDef
	if present(rawTools) && strictJSON(rawTools, &defs) != nil {
		return toolPolicy{}, invalidRequest("tools must be an array of function tool definitions.")
	}
	inputs := make([]toolDefinitionInput, 0, len(defs))
	for _, def := range defs {
		if def.Type != "function" {
			return toolPolicy{}, invalidRequest("Only function tools are supported on /v1/responses.")
		}
		if def.Function != nil {
			inputs = append(inputs, toolDefinitionInput{
				Name:        def.Function.Name,
				Description: def.Function.Description,
				Parameters:  def.Function.Parameters,
				Strict:      def.Function.Strict,
			})
		} else {
			inputs = append(inputs, toolDefinitionInput{
				Name:        def.Name,
				Description: def.Description,
				Parameters:  def.Parameters,
				Strict:      def.Strict,
			})
		}
	}
	normalizedChoice, problem := normalizeResponsesToolChoice(rawChoice)
	if problem != nil {
		return toolPolicy{}, problem
	}
	allowParallel := parallel == nil || *parallel
	return buildToolPolicy(inputs, normalizedChoice, allowParallel)
}

func normalizeResponsesToolChoice(raw json.RawMessage) (json.RawMessage, *apiError) {
	if !present(raw) {
		return nil, nil
	}
	var mode string
	if json.Unmarshal(raw, &mode) == nil {
		return raw, nil
	}
	var flat struct {
		Type     string `json:"type"`
		Name     string `json:"name"`
		Function *struct {
			Name string `json:"name"`
		} `json:"function"`
	}
	if json.Unmarshal(raw, &flat) != nil {
		return nil, invalidRequest("Unsupported tool_choice format.")
	}
	name := flat.Name
	if flat.Function != nil && flat.Function.Name != "" {
		name = flat.Function.Name
	}
	if flat.Type != "function" || name == "" {
		return raw, nil
	}
	encoded, err := json.Marshal(map[string]any{
		"type":     "function",
		"function": map[string]string{"name": name},
	})
	if err != nil {
		return nil, invalidRequest("Unable to encode tool_choice.")
	}
	return encoded, nil
}

func parseResponsesHistory(instructions string, rawInput json.RawMessage) ([]requestMessage, *apiError) {
	var history []requestMessage
	if strings.TrimSpace(instructions) != "" {
		history = append(history, requestMessage{Role: "system", Content: instructions})
	}
	if !present(rawInput) {
		return nil, invalidRequest("input is required on /v1/responses.")
	}
	var textInput string
	if json.Unmarshal(rawInput, &textInput) == nil {
		history = append(history, requestMessage{Role: "user", Content: textInput})
		return history, nil
	}
	var items []json.RawMessage
	if json.Unmarshal(rawInput, &items) != nil || len(items) == 0 {
		return nil, invalidRequest("input must be a string or a non-empty array of response items.")
	}
	var pendingCalls []app.ToolCall
	flushCalls := func() {
		if len(pendingCalls) == 0 {
			return
		}
		if len(history) > 0 && history[len(history)-1].Role == "assistant" && len(history[len(history)-1].ToolCalls) == 0 {
			history[len(history)-1].ToolCalls = pendingCalls
		} else {
			history = append(history, requestMessage{Role: "assistant", Content: "", ToolCalls: pendingCalls})
		}
		pendingCalls = nil
	}
	for _, rawItem := range items {
		var meta struct {
			Type      string          `json:"type"`
			Role      string          `json:"role"`
			Content   any             `json:"content"`
			ID        string          `json:"id"`
			CallID    string          `json:"call_id"`
			Name      string          `json:"name"`
			Arguments string          `json:"arguments"`
			Output    any             `json:"output"`
			Status    json.RawMessage `json:"status"`
		}
		if json.Unmarshal(rawItem, &meta) != nil {
			return nil, invalidRequest("Each input item must be a JSON object.")
		}
		itemType := meta.Type
		if itemType == "" && meta.Role != "" {
			itemType = "message"
		}
		switch itemType {
		case "message":
			flushCalls()
			if meta.Role == "" {
				return nil, invalidRequest("Message input items require a role.")
			}
			history = append(history, requestMessage{Role: meta.Role, Content: meta.Content})
		case "function_call":
			callID := strings.TrimSpace(meta.CallID)
			if callID == "" {
				callID = strings.TrimSpace(meta.ID)
			}
			args := meta.Arguments
			if strings.TrimSpace(args) == "" {
				args = "{}"
			}
			pendingCalls = append(pendingCalls, app.ToolCall{
				ID:       callID,
				Type:     "function",
				Function: app.ToolCallFunction{Name: meta.Name, Arguments: args},
			})
		case "function_call_output":
			flushCalls()
			callID := strings.TrimSpace(meta.CallID)
			outText, ok := extractResponsesOutputText(meta.Output)
			if !ok {
				return nil, invalidRequest("function_call_output.output must be text or text parts.")
			}
			history = append(history, requestMessage{Role: "tool", ToolCallID: callID, Content: outText})
		case "reasoning", "item_reference":
			// Reasoning items and stateless references are ignored across turns.
		default:
			return nil, invalidRequest(fmt.Sprintf("Unsupported input item type %q.", itemType))
		}
	}
	flushCalls()
	if len(history) == 0 {
		return nil, invalidRequest("input must contain at least one message or tool item.")
	}
	return history, nil
}

func extractResponsesOutputText(raw any) (string, bool) {
	switch v := raw.(type) {
	case nil:
		return "", true
	case string:
		return v, true
	case []any:
		return textContent(v)
	default:
		return "", false
	}
}

type responsesResponder struct{}

func (responsesResponder) writeError(w http.ResponseWriter, problem *apiError) {
	writeOpenAIError(w, problem)
}

func (responsesResponder) prepareMessage(message completionMessage) completionMessage {
	return message
}

func (responsesResponder) newSSE(w http.ResponseWriter, model string, now time.Time) sseStreamWriter {
	flusher, _ := w.(http.Flusher)
	return &responsesSSEWriter{
		w:       w,
		flusher: flusher,
		id:      "resp_" + randProtocolHex(24),
		created: now.Unix(),
		model:   model,
	}
}

func (responsesResponder) writeCompletion(w http.ResponseWriter, sse sseStreamWriter, stream, _ bool, model string, message completionMessage, usage map[string]int) {
	if stream {
		if sse == nil {
			sse = responsesResponder{}.newSSE(w, model, time.Now())
		}
		if message.Content != "" {
			sse.SendContent(message.Content)
		}
		if len(message.ToolCalls) > 0 {
			sse.SendToolCalls(message.ToolCalls)
		}
		reason := "stop"
		if len(message.ToolCalls) > 0 {
			reason = "tool_calls"
		}
		sse.Finish(reason, usage)
		return
	}
	id := "resp_" + randProtocolHex(24)
	payload := buildResponsesPayload(id, time.Now().Unix(), model, "completed", message, usage)
	writeJSON(w, http.StatusOK, payload)
}

func buildResponsesOutputItems(message completionMessage) ([]map[string]any, string) {
	items := make([]map[string]any, 0, len(message.ToolCalls)+1)
	if message.Content != "" || len(message.ToolCalls) == 0 {
		items = append(items, map[string]any{
			"id":     "msg_" + randProtocolHex(20),
			"type":   "message",
			"status": "completed",
			"role":   "assistant",
			"content": []map[string]any{{
				"type":        "output_text",
				"text":        message.Content,
				"annotations": []any{},
			}},
		})
	}
	for _, call := range message.ToolCalls {
		items = append(items, map[string]any{
			"id":        "fc_" + randProtocolHex(20),
			"type":      "function_call",
			"status":    "completed",
			"call_id":   call.ID,
			"name":      call.Function.Name,
			"arguments": call.Function.Arguments,
		})
	}
	return items, message.Content
}

func responsesUsagePayload(usage map[string]int) map[string]any {
	promptTokens := usage["prompt_tokens"]
	completionTokens := usage["completion_tokens"]
	totalTokens := usage["total_tokens"]
	if totalTokens == 0 {
		totalTokens = promptTokens + completionTokens
	}
	return map[string]any{
		"input_tokens":  promptTokens,
		"output_tokens": completionTokens,
		"total_tokens":  totalTokens,
	}
}

func buildResponsesPayload(id string, created int64, model, status string, message completionMessage, usage map[string]int) map[string]any {
	items, outputText := buildResponsesOutputItems(message)
	payload := map[string]any{
		"id":          id,
		"object":      "response",
		"created_at":  created,
		"status":      status,
		"model":       model,
		"output":      items,
		"output_text": outputText,
	}
	if usage != nil {
		payload["usage"] = responsesUsagePayload(usage)
	}
	return payload
}

type responsesSSEWriter struct {
	w          http.ResponseWriter
	flusher    http.Flusher
	id         string
	created    int64
	model      string
	started    bool
	seq        int
	nextOutIdx int
	sentText   string
	toolCalls  []app.ToolCall
}

func (s *responsesSSEWriter) Started() bool { return s.started }

func (s *responsesSSEWriter) emit(eventName string, payload map[string]any) {
	payload["type"] = eventName
	payload["sequence_number"] = s.seq
	s.seq++
	encoded, _ := json.Marshal(payload)
	fmt.Fprintf(s.w, "event: %s\ndata: %s\n\n", eventName, encoded)
	if s.flusher != nil {
		s.flusher.Flush()
	}
}

func (s *responsesSSEWriter) start() {
	if s.started {
		return
	}
	s.started = true
	setSSEHeaders(s.w)
	s.w.WriteHeader(http.StatusOK)
	base := map[string]any{
		"id":         s.id,
		"object":     "response",
		"created_at": s.created,
		"status":     "in_progress",
		"model":      s.model,
		"output":     []any{},
	}
	s.emit("response.created", map[string]any{"response": base})
	s.emit("response.in_progress", map[string]any{"response": base})
}

func (s *responsesSSEWriter) Ping() {
	s.start()
	fmt.Fprint(s.w, ": ping\n\n")
	if s.flusher != nil {
		s.flusher.Flush()
	}
}

func (s *responsesSSEWriter) SendContent(delta string) {
	if delta == "" {
		return
	}
	s.start()
	outIdx := s.nextOutIdx
	s.nextOutIdx++
	msgID := "msg_" + randProtocolHex(20)
	s.sentText += delta
	s.emit("response.output_item.added", map[string]any{
		"output_index": outIdx,
		"item": map[string]any{
			"id":      msgID,
			"type":    "message",
			"status":  "in_progress",
			"role":    "assistant",
			"content": []any{},
		},
	})
	s.emit("response.content_part.added", map[string]any{
		"item_id":       msgID,
		"output_index":  outIdx,
		"content_index": 0,
		"part": map[string]any{
			"type":        "output_text",
			"text":        "",
			"annotations": []any{},
		},
	})
	s.emit("response.output_text.delta", map[string]any{
		"item_id":       msgID,
		"output_index":  outIdx,
		"content_index": 0,
		"delta":         delta,
	})
	s.emit("response.output_text.done", map[string]any{
		"item_id":       msgID,
		"output_index":  outIdx,
		"content_index": 0,
		"text":          delta,
	})
	s.emit("response.content_part.done", map[string]any{
		"item_id":       msgID,
		"output_index":  outIdx,
		"content_index": 0,
		"part": map[string]any{
			"type":        "output_text",
			"text":        delta,
			"annotations": []any{},
		},
	})
	s.emit("response.output_item.done", map[string]any{
		"output_index": outIdx,
		"item": map[string]any{
			"id":     msgID,
			"type":   "message",
			"status": "completed",
			"role":   "assistant",
			"content": []map[string]any{{
				"type":        "output_text",
				"text":        delta,
				"annotations": []any{},
			}},
		},
	})
}

func (s *responsesSSEWriter) SendToolCalls(tcs []app.ToolCall) {
	s.start()
	s.toolCalls = append(s.toolCalls, tcs...)
	for _, tc := range tcs {
		outIdx := s.nextOutIdx
		s.nextOutIdx++
		itemID := "fc_" + randProtocolHex(20)
		s.emit("response.output_item.added", map[string]any{
			"output_index": outIdx,
			"item": map[string]any{
				"id":        itemID,
				"type":      "function_call",
				"status":    "in_progress",
				"call_id":   tc.ID,
				"name":      tc.Function.Name,
				"arguments": "",
			},
		})
		s.emit("response.function_call_arguments.delta", map[string]any{
			"item_id":      itemID,
			"output_index": outIdx,
			"delta":        tc.Function.Arguments,
		})
		s.emit("response.function_call_arguments.done", map[string]any{
			"item_id":      itemID,
			"output_index": outIdx,
			"arguments":    tc.Function.Arguments,
		})
		s.emit("response.output_item.done", map[string]any{
			"output_index": outIdx,
			"item": map[string]any{
				"id":        itemID,
				"type":      "function_call",
				"status":    "completed",
				"call_id":   tc.ID,
				"name":      tc.Function.Name,
				"arguments": tc.Function.Arguments,
			},
		})
	}
}

func (s *responsesSSEWriter) Finish(_ string, usage map[string]int) {
	s.start()
	completed := buildResponsesPayload(
		s.id,
		s.created,
		s.model,
		"completed",
		completionMessage{Role: "assistant", Content: s.sentText, ToolCalls: s.toolCalls},
		usage,
	)
	s.emit("response.completed", map[string]any{"response": completed})
}

func (s *responsesSSEWriter) Fail(err error) {
	s.start()
	failed := map[string]any{
		"id":         s.id,
		"object":     "response",
		"created_at": s.created,
		"status":     "failed",
		"model":      s.model,
		"error":      map[string]string{"code": "upstream_error", "message": err.Error()},
	}
	s.emit("response.failed", map[string]any{"response": failed})
}
