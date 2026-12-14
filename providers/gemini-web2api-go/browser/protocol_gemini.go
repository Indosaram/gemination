package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/remorser58/gemination/providers/gemini-web2api-go/browser/internal/app"
)

type geminiRequest struct {
	Contents           []geminiContent     `json:"contents"`
	SystemInstruction  *geminiContent      `json:"systemInstruction"`
	SystemInstructionS *geminiContent      `json:"system_instruction"`
	Tools              []geminiToolGroup   `json:"tools"`
	ToolConfig         *geminiToolConfig   `json:"toolConfig"`
	ToolConfigS        *geminiToolConfig   `json:"tool_config"`
	GenerationConfig   *geminiGenConfig    `json:"generationConfig"`
	GenerationConfigS  *geminiGenConfig    `json:"generation_config"`
	SafetySettings     json.RawMessage     `json:"safetySettings"`
	CachedContent      string              `json:"cachedContent"`
}

type geminiContent struct {
	Role  string       `json:"role"`
	Parts []geminiPart `json:"parts"`
}

type geminiPart struct {
	Text             string                  `json:"text"`
	Thought          bool                    `json:"thought"`
	FunctionCall     *geminiFunctionCall     `json:"functionCall"`
	FunctionCallS    *geminiFunctionCall     `json:"function_call"`
	FunctionResponse *geminiFunctionResponse `json:"functionResponse"`
	FunctionResponseS *geminiFunctionResponse `json:"function_response"`
	InlineData       json.RawMessage         `json:"inlineData"`
	InlineDataS      json.RawMessage         `json:"inline_data"`
	FileData         json.RawMessage         `json:"fileData"`
	FileDataS        json.RawMessage         `json:"file_data"`
}

type geminiFunctionCall struct {
	Name string          `json:"name"`
	Args json.RawMessage `json:"args"`
}

type geminiFunctionResponse struct {
	Name     string          `json:"name"`
	Response json.RawMessage `json:"response"`
}

type geminiToolGroup struct {
	FunctionDeclarations  []geminiFuncDecl `json:"functionDeclarations"`
	FunctionDeclarationsS []geminiFuncDecl `json:"function_declarations"`
}

type geminiFuncDecl struct {
	Name                  string          `json:"name"`
	Description           string          `json:"description"`
	Parameters            json.RawMessage `json:"parameters"`
	ParametersJsonSchema  json.RawMessage `json:"parametersJsonSchema"`
	ParametersJsonSchemaS json.RawMessage `json:"parameters_json_schema"`
}

type geminiToolConfig struct {
	FunctionCallingConfig  *geminiFuncCallingConfig `json:"functionCallingConfig"`
	FunctionCallingConfigS *geminiFuncCallingConfig `json:"function_calling_config"`
}

type geminiFuncCallingConfig struct {
	Mode                  string   `json:"mode"`
	AllowedFunctionNames  []string `json:"allowedFunctionNames"`
	AllowedFunctionNamesS []string `json:"allowed_function_names"`
}

type geminiGenConfig struct {
	ResponseMimeType    string                `json:"responseMimeType"`
	ResponseMimeTypeS   string                `json:"response_mime_type"`
	ResponseSchema      json.RawMessage       `json:"responseSchema"`
	ResponseSchemaS     json.RawMessage       `json:"response_schema"`
	ResponseJsonSchema  json.RawMessage       `json:"responseJsonSchema"`
	ResponseJsonSchemaS json.RawMessage       `json:"response_json_schema"`
	ThinkingConfig      *geminiThinkingConfig `json:"thinkingConfig"`
	ThinkingConfigS     *geminiThinkingConfig `json:"thinking_config"`
	Temperature         *float64              `json:"temperature"`
	TopP                *float64              `json:"topP"`
	MaxOutputTokens     *int                  `json:"maxOutputTokens"`
}

type geminiThinkingConfig struct {
	ThinkingBudget  *int   `json:"thinkingBudget"`
	ThinkingBudgetS *int   `json:"thinking_budget"`
	ThinkingLevel   string `json:"thinkingLevel"`
	ThinkingLevelS  string `json:"thinking_level"`
}

func parseGeminiActionTail(tail string) (model, action string, ok bool) {
	idx := strings.LastIndexByte(tail, ':')
	if idx <= 0 || idx >= len(tail)-1 {
		return "", "", false
	}
	model = strings.TrimSpace(tail[:idx])
	action = strings.TrimSpace(tail[idx+1:])
	switch action {
	case "generateContent", "streamGenerateContent", "countTokens":
		return model, action, true
	default:
		return "", "", false
	}
}

func readGeminiSubmission(w http.ResponseWriter, r *http.Request, model string, stream, sseMode bool) (submission, *apiError) {
	data, problem := readBoundedRequestBody(w, r)
	if problem != nil {
		return submission{}, problem
	}
	sub, problem := parseGeminiSubmission(model, data, stream, sseMode)
	if enabled, _ := r.Context().Value(managedContextKey{}).(bool); enabled {
		sub.preserveContext = true
	}
	return sub, problem
}

func parseGeminiSubmission(model string, data []byte, stream, sseMode bool) (submission, *apiError) {
	var req geminiRequest
	if json.Unmarshal(data, &req) != nil {
		return submission{}, invalidRequest("Expected a JSON request object.")
	}
	if strings.TrimSpace(model) == "" {
		return submission{}, invalidRequest("A model is required.")
	}
	if len(req.Contents) == 0 {
		return submission{}, invalidRequest("contents must be a non-empty array.")
	}
	sys := req.SystemInstruction
	if sys == nil {
		sys = req.SystemInstructionS
	}
	history, modelTurns, problem := parseGeminiHistory(sys, req.Contents)
	if problem != nil {
		return submission{}, problem
	}
	tc := req.ToolConfig
	if tc == nil {
		tc = req.ToolConfigS
	}
	tools, problem := parseGeminiTools(req.Tools, tc)
	if problem != nil {
		return submission{}, problem
	}
	gc := req.GenerationConfig
	if gc == nil {
		gc = req.GenerationConfigS
	}
	effort, allowEffortFallback, rf, problem := parseGeminiGenConfig(gc)
	if problem != nil {
		return submission{}, problem
	}
	scope, scopeOK := continuationScopeWithIgnored(
		data,
		"gemini",
		map[string]any{"_model": stripGeminiModelPrefix(model)},
		[]string{"contents", "systemInstruction", "system_instruction", "safetySettings", "cachedContent"},
	)
	return buildSubmissionFromMessages(
		model,
		effort,
		allowEffortFallback,
		"gemini",
		geminiResponder{sseMode: sseMode, modelTurnIdx: modelTurns},
		stream,
		true,
		scope,
		scopeOK,
		tools,
		rf,
		history,
	)
}

func parseGeminiHistory(sys *geminiContent, contents []geminiContent) ([]requestMessage, int, *apiError) {
	var history []requestMessage
	if sys != nil && len(sys.Parts) > 0 {
		var sysParts []string
		for _, part := range sys.Parts {
			if part.Text != "" {
				sysParts = append(sysParts, part.Text)
			}
		}
		if len(sysParts) > 0 {
			history = append(history, requestMessage{Role: "system", Content: strings.Join(sysParts, "\n")})
		}
	}
	type pendingCall struct {
		id   string
		name string
	}
	var pending []pendingCall
	modelTurns := 0
	for _, item := range contents {
		role := strings.ToLower(strings.TrimSpace(item.Role))
		if role == "" {
			role = "user"
		}
		switch role {
		case "model":
			if len(pending) > 0 {
				return nil, 0, invalidRequest("Model function calls must be followed by matching function responses.")
			}
			var texts []string
			var calls []app.ToolCall
			for _, part := range item.Parts {
				if present(part.InlineData) || present(part.InlineDataS) || present(part.FileData) || present(part.FileDataS) {
					return nil, 0, invalidRequest("Only text, functionCall, and functionResponse parts are supported.")
				}
				if part.Thought {
					continue
				}
				fc := part.FunctionCall
				if fc == nil {
					fc = part.FunctionCallS
				}
				if fc != nil {
					args := strings.TrimSpace(string(fc.Args))
					if args == "" || args == "null" {
						args = "{}"
					}
					id := fmt.Sprintf("call_gemini_%d_%d", modelTurns, len(calls))
					calls = append(calls, app.ToolCall{
						ID:       id,
						Type:     "function",
						Function: app.ToolCallFunction{Name: fc.Name, Arguments: args},
					})
					pending = append(pending, pendingCall{id: id, name: fc.Name})
					continue
				}
				if part.Text != "" {
					texts = append(texts, part.Text)
				}
			}
			modelTurns++
			history = append(history, requestMessage{
				Role:      "assistant",
				Content:   strings.Join(texts, "\n"),
				ToolCalls: calls,
			})
		case "user":
			var texts []string
			var toolMsgs []requestMessage
			for _, part := range item.Parts {
				if present(part.InlineData) || present(part.InlineDataS) || present(part.FileData) || present(part.FileDataS) {
					return nil, 0, invalidRequest("Only text, functionCall, and functionResponse parts are supported.")
				}
				fr := part.FunctionResponse
				if fr == nil {
					fr = part.FunctionResponseS
				}
				if fr != nil {
					matchedIdx := -1
					for idx, p := range pending {
						if p.name == fr.Name {
							matchedIdx = idx
							break
						}
					}
					if matchedIdx < 0 {
						return nil, 0, invalidRequest(fmt.Sprintf("functionResponse for %q does not match a pending functionCall.", fr.Name))
					}
					matched := pending[matchedIdx]
					pending = append(pending[:matchedIdx], pending[matchedIdx+1:]...)
					respBody := strings.TrimSpace(string(fr.Response))
					if respBody == "" || respBody == "null" {
						respBody = "{}"
					}
					toolMsgs = append(toolMsgs, requestMessage{
						Role:       "tool",
						ToolCallID: matched.id,
						Name:       fr.Name,
						Content:    respBody,
					})
					continue
				}
				if part.Text != "" {
					texts = append(texts, part.Text)
				}
			}
			if len(pending) > 0 {
				return nil, 0, invalidRequest("Every pending functionCall must receive a matching functionResponse.")
			}
			history = append(history, toolMsgs...)
			if len(texts) > 0 || len(toolMsgs) == 0 {
				history = append(history, requestMessage{Role: "user", Content: strings.Join(texts, "\n")})
			}
		default:
			return nil, 0, invalidRequest(fmt.Sprintf("Unsupported Gemini content role %q.", item.Role))
		}
	}
	if len(pending) > 0 {
		return nil, 0, invalidRequest("Every pending functionCall must receive a matching functionResponse.")
	}
	if len(history) == 0 {
		return nil, 0, invalidRequest("contents must contain at least one part.")
	}
	return history, modelTurns, nil
}

func parseGeminiTools(groups []geminiToolGroup, cfg *geminiToolConfig) (toolPolicy, *apiError) {
	var inputs []toolDefinitionInput
	for _, group := range groups {
		decls := group.FunctionDeclarations
		if len(decls) == 0 {
			decls = group.FunctionDeclarationsS
		}
		for _, decl := range decls {
			params := decl.Parameters
			if !present(params) {
				params = decl.ParametersJsonSchema
			}
			if !present(params) {
				params = decl.ParametersJsonSchemaS
			}
			inputs = append(inputs, toolDefinitionInput{
				Name:        decl.Name,
				Description: decl.Description,
				Parameters:  params,
			})
		}
	}
	var rawChoice json.RawMessage
	if cfg != nil {
		fcc := cfg.FunctionCallingConfig
		if fcc == nil {
			fcc = cfg.FunctionCallingConfigS
		}
		if fcc != nil {
			allowed := fcc.AllowedFunctionNames
			if len(allowed) == 0 {
				allowed = fcc.AllowedFunctionNamesS
			}
			switch strings.ToUpper(strings.TrimSpace(fcc.Mode)) {
			case "", "AUTO":
				rawChoice = json.RawMessage(`"auto"`)
			case "NONE":
				rawChoice = json.RawMessage(`"none"`)
			case "ANY":
				if len(allowed) == 1 {
					encoded, _ := json.Marshal(map[string]any{
						"type":     "function",
						"function": map[string]string{"name": allowed[0]},
					})
					rawChoice = encoded
				} else {
					rawChoice = json.RawMessage(`"required"`)
				}
			default:
				return toolPolicy{}, invalidRequest(fmt.Sprintf("Unsupported functionCallingConfig.mode %q.", fcc.Mode))
			}
		}
	}
	return buildToolPolicy(inputs, rawChoice, true)
}

func parseGeminiGenConfig(cfg *geminiGenConfig) (string, bool, *responseFormat, *apiError) {
	if cfg == nil {
		return "", true, nil, nil
	}
	effort, allowFallback := "", true
	tc := cfg.ThinkingConfig
	if tc == nil {
		tc = cfg.ThinkingConfigS
	}
	if tc != nil {
		level := tc.ThinkingLevel
		if level == "" {
			level = tc.ThinkingLevelS
		}
		budget := tc.ThinkingBudget
		if budget == nil {
			budget = tc.ThinkingBudgetS
		}
		if level != "" {
			switch strings.ToLower(strings.TrimSpace(level)) {
			case "minimal", "low":
				effort = "low"
			case "medium":
				effort = "medium"
			case "high":
				effort = "high"
			}
		} else if budget != nil {
			switch {
			case *budget == 0:
				effort = "none"
				allowFallback = false
			case *budget >= 16384:
				effort = "high"
			case *budget >= 4096:
				effort = "medium"
			case *budget > 0:
				effort = "low"
			}
		}
	}
	mime := cfg.ResponseMimeType
	if mime == "" {
		mime = cfg.ResponseMimeTypeS
	}
	schema := cfg.ResponseJsonSchema
	if !present(schema) {
		schema = cfg.ResponseJsonSchemaS
	}
	if !present(schema) {
		schema = cfg.ResponseSchema
	}
	if !present(schema) {
		schema = cfg.ResponseSchemaS
	}
	var rf *responseFormat
	switch strings.ToLower(strings.TrimSpace(mime)) {
	case "", "text/plain":
		if present(schema) {
			return "", false, nil, invalidRequest("responseSchema requires responseMimeType to be application/json.")
		}
	case "application/json":
		if present(schema) {
			rf = &responseFormat{
				Type: "json_schema",
				JSONSchema: &responseFormatSchema{
					Name:   "gemini_response",
					Schema: schema,
				},
			}
		} else {
			rf = &responseFormat{Type: "json_object"}
		}
		if problem := validateResponseFormat(rf); problem != nil {
			return "", false, nil, problem
		}
	default:
		return "", false, nil, invalidRequest(fmt.Sprintf("Unsupported responseMimeType %q.", mime))
	}
	return effort, allowFallback, rf, nil
}

func geminiModelMetadata(id string) map[string]any {
	return map[string]any{
		"name":                       "models/" + id,
		"baseModelId":                id,
		"version":                    "001",
		"displayName":                id,
		"supportedGenerationMethods": []string{"generateContent", "streamGenerateContent", "countTokens"},
	}
}

func (g *gateway) listGeminiModels(w http.ResponseWriter, _ *http.Request) {
	g.webModelsMu.Lock()
	models := g.webModels
	g.webModelsMu.Unlock()
	out := make([]map[string]any, 0, len(models)+1)
	out = append(out, geminiModelMetadata(modelID))
	for _, m := range models {
		out = append(out, geminiModelMetadata(m.id))
	}
	writeJSON(w, http.StatusOK, map[string]any{"models": out})
}

func (g *gateway) getGeminiModel(w http.ResponseWriter, r *http.Request) {
	rawID := stripGeminiModelPrefix(r.PathValue("id"))
	probe := submission{model: rawID, modelFamilyFallback: "gemini"}
	if _, _, listed := g.webModelForSubmission(probe); !listed {
		geminiResponder{}.writeError(w, modelNotFound)
		return
	}
	writeJSON(w, http.StatusOK, geminiModelMetadata(rawID))
}

func (p *gatewayPool) listGeminiModels(w http.ResponseWriter, _ *http.Request) {
	seen := map[string]struct{}{modelID: {}}
	out := []map[string]any{geminiModelMetadata(modelID)}
	p.mu.Lock()
	for _, acc := range p.accounts {
		acc.gateway.webModelsMu.Lock()
		for _, m := range acc.gateway.webModels {
			if _, ok := seen[m.id]; ok {
				continue
			}
			seen[m.id] = struct{}{}
			out = append(out, geminiModelMetadata(m.id))
		}
		acc.gateway.webModelsMu.Unlock()
	}
	p.mu.Unlock()
	writeJSON(w, http.StatusOK, map[string]any{"models": out})
}

func (p *gatewayPool) getGeminiModel(w http.ResponseWriter, r *http.Request) {
	rawID := stripGeminiModelPrefix(r.PathValue("id"))
	probe := submission{model: rawID, modelFamilyFallback: "gemini"}
	p.mu.Lock()
	listed := false
	for _, acc := range p.accounts {
		if _, _, ok := acc.gateway.webModelForSubmission(probe); ok {
			listed = true
			break
		}
	}
	p.mu.Unlock()
	if !listed {
		geminiResponder{}.writeError(w, modelNotFound)
		return
	}
	writeJSON(w, http.StatusOK, geminiModelMetadata(rawID))
}

func (g *gateway) handleGeminiTail(w http.ResponseWriter, r *http.Request) {
	tail := r.PathValue("tail")
	model, action, ok := parseGeminiActionTail(tail)
	if !ok {
		geminiResponder{}.writeError(w, invalidRequest("Expected /models/{model}:{generateContent|streamGenerateContent|countTokens}."))
		return
	}
	switch action {
	case "countTokens":
		sub, problem := readGeminiSubmission(w, r, model, false, false)
		if problem != nil {
			geminiResponder{}.writeError(w, problem)
			return
		}
		if _, _, listed := g.webModelForSubmission(sub); !listed {
			geminiResponder{}.writeError(w, modelNotFound)
			return
		}
		writeJSON(w, http.StatusOK, map[string]int{"totalTokens": estimateBytesTokens(len(sub.prompt))})
	case "generateContent":
		g.completeGeminiAction(w, r, model, false, false)
	case "streamGenerateContent":
		sseMode := strings.EqualFold(r.URL.Query().Get("alt"), "sse")
		g.completeGeminiAction(w, r, model, true, sseMode)
	}
}

func (g *gateway) completeGeminiAction(w http.ResponseWriter, r *http.Request, model string, stream, sseMode bool) {
	responder := geminiResponder{sseMode: sseMode}
	g.withProtocolIdempotency(w, r, responder, func(w http.ResponseWriter, r *http.Request) {
		g.completeWithParser(w, r, responder, func(w http.ResponseWriter, r *http.Request) (submission, *apiError) {
			return readGeminiSubmission(w, r, model, stream, sseMode)
		})
	}, "")
}

func (p *gatewayPool) handleGeminiTail(w http.ResponseWriter, r *http.Request) {
	tail := r.PathValue("tail")
	model, action, ok := parseGeminiActionTail(tail)
	if !ok {
		geminiResponder{}.writeError(w, invalidRequest("Expected /models/{model}:{generateContent|streamGenerateContent|countTokens}."))
		return
	}
	switch action {
	case "countTokens":
		sub, problem := readGeminiSubmission(w, r, model, false, false)
		if problem != nil {
			geminiResponder{}.writeError(w, problem)
			return
		}
		p.mu.Lock()
		listed := false
		for _, acc := range p.accounts {
			if _, _, found := acc.gateway.webModelForSubmission(sub); found {
				listed = true
				break
			}
		}
		p.mu.Unlock()
		if !listed {
			geminiResponder{}.writeError(w, modelNotFound)
			return
		}
		writeJSON(w, http.StatusOK, map[string]int{"totalTokens": estimateBytesTokens(len(sub.prompt))})
	case "generateContent":
		p.idempotentProtocolCompletion(geminiResponder{}, func(w http.ResponseWriter, r *http.Request) (submission, *apiError) {
			return readGeminiSubmission(w, r, model, false, false)
		})(w, r)
	case "streamGenerateContent":
		sseMode := strings.EqualFold(r.URL.Query().Get("alt"), "sse")
		p.idempotentProtocolCompletion(geminiResponder{sseMode: sseMode}, func(w http.ResponseWriter, r *http.Request) (submission, *apiError) {
			return readGeminiSubmission(w, r, model, true, sseMode)
		})(w, r)
	}
}

type geminiResponder struct {
	sseMode      bool
	modelTurnIdx int
}

func googleRPCStatus(status int) string {
	switch status {
	case http.StatusUnauthorized:
		return "UNAUTHENTICATED"
	case http.StatusForbidden:
		return "PERMISSION_DENIED"
	case http.StatusNotFound:
		return "NOT_FOUND"
	case http.StatusConflict:
		return "ABORTED"
	case http.StatusTooManyRequests:
		return "RESOURCE_EXHAUSTED"
	case http.StatusGatewayTimeout:
		return "DEADLINE_EXCEEDED"
	case http.StatusServiceUnavailable:
		return "UNAVAILABLE"
	default:
		if status >= 500 {
			return "INTERNAL"
		}
		return "INVALID_ARGUMENT"
	}
}

func (geminiResponder) writeError(w http.ResponseWriter, problem *apiError) {
	writeJSON(w, problem.status, map[string]any{
		"error": map[string]any{
			"code":    problem.status,
			"status":  googleRPCStatus(problem.status),
			"message": problem.message,
		},
	})
}

func (gr geminiResponder) prepareMessage(message completionMessage) completionMessage {
	if len(message.ToolCalls) == 0 {
		return message
	}
	calls := make([]app.ToolCall, len(message.ToolCalls))
	copy(calls, message.ToolCalls)
	for i := range calls {
		calls[i].ID = fmt.Sprintf("call_gemini_%d_%d", gr.modelTurnIdx, i)
	}
	message.ToolCalls = calls
	return message
}

func (gr geminiResponder) newSSE(w http.ResponseWriter, model string, _ time.Time) sseStreamWriter {
	flusher, _ := w.(http.Flusher)
	return &geminiSSEWriter{
		w:       w,
		flusher: flusher,
		model:   stripGeminiModelPrefix(model),
		sseMode: gr.sseMode,
	}
}

func buildGeminiGeneratePayload(model string, message completionMessage, usage map[string]int, includeFinish bool) map[string]any {
	parts := make([]map[string]any, 0, len(message.ToolCalls)+1)
	if message.Content != "" || len(message.ToolCalls) == 0 {
		parts = append(parts, map[string]any{"text": message.Content})
	}
	for _, tc := range message.ToolCalls {
		args := map[string]any{}
		if json.Unmarshal([]byte(tc.Function.Arguments), &args) != nil || args == nil {
			args = map[string]any{}
		}
		parts = append(parts, map[string]any{
			"functionCall": map[string]any{
				"name": tc.Function.Name,
				"args": args,
			},
		})
	}
	candidate := map[string]any{
		"content": map[string]any{
			"role":  "model",
			"parts": parts,
		},
		"index": 0,
	}
	if includeFinish {
		candidate["finishReason"] = "STOP"
	}
	payload := map[string]any{
		"candidates":   []map[string]any{candidate},
		"modelVersion": stripGeminiModelPrefix(model),
	}
	if usage != nil {
		total := usage["total_tokens"]
		if total == 0 {
			total = usage["prompt_tokens"] + usage["completion_tokens"]
		}
		payload["usageMetadata"] = map[string]int{
			"promptTokenCount":     usage["prompt_tokens"],
			"candidatesTokenCount": usage["completion_tokens"],
			"totalTokenCount":      total,
		}
	}
	return payload
}

func (gr geminiResponder) writeCompletion(w http.ResponseWriter, sse sseStreamWriter, stream, _ bool, model string, message completionMessage, usage map[string]int) {
	if stream {
		if sse == nil {
			sse = gr.newSSE(w, model, time.Now())
		}
		if message.Content != "" {
			sse.SendContent(message.Content)
		}
		if len(message.ToolCalls) > 0 {
			sse.SendToolCalls(message.ToolCalls)
		}
		sse.Finish("STOP", usage)
		return
	}
	writeJSON(w, http.StatusOK, buildGeminiGeneratePayload(model, message, usage, true))
}

type geminiSSEWriter struct {
	w       http.ResponseWriter
	flusher http.Flusher
	model   string
	sseMode bool
	started bool
	wroteEl bool
}

func (s *geminiSSEWriter) Started() bool { return s.started }

func (s *geminiSSEWriter) start() {
	if s.started {
		return
	}
	s.started = true
	if s.sseMode {
		setSSEHeaders(s.w)
		s.w.WriteHeader(http.StatusOK)
		return
	}
	s.w.Header().Set("Content-Type", "application/json")
	s.w.Header().Set("Cache-Control", "no-store")
	s.w.WriteHeader(http.StatusOK)
	fmt.Fprint(s.w, "[")
	if s.flusher != nil {
		s.flusher.Flush()
	}
}

func (s *geminiSSEWriter) writeChunk(payload map[string]any) {
	s.start()
	encoded, _ := json.Marshal(payload)
	if s.sseMode {
		fmt.Fprintf(s.w, "data: %s\n\n", encoded)
	} else {
		if s.wroteEl {
			fmt.Fprint(s.w, ",")
		}
		s.wroteEl = true
		fmt.Fprintf(s.w, "%s", encoded)
	}
	if s.flusher != nil {
		s.flusher.Flush()
	}
}

func (s *geminiSSEWriter) Ping() {
	if !s.sseMode {
		// Never emit SSE comments when streaming a JSON array response.
		return
	}
	s.start()
	fmt.Fprint(s.w, ": ping\n\n")
	if s.flusher != nil {
		s.flusher.Flush()
	}
}

func (s *geminiSSEWriter) SendContent(delta string) {
	if delta == "" {
		return
	}
	s.writeChunk(buildGeminiGeneratePayload(s.model, completionMessage{Role: "assistant", Content: delta}, nil, false))
}

func (s *geminiSSEWriter) SendToolCalls(tcs []app.ToolCall) {
	if len(tcs) == 0 {
		return
	}
	s.writeChunk(buildGeminiGeneratePayload(s.model, completionMessage{Role: "assistant", ToolCalls: tcs}, nil, false))
}

func (s *geminiSSEWriter) Finish(_ string, usage map[string]int) {
	s.writeChunk(map[string]any{
		"candidates": []map[string]any{{
			"content":      map[string]any{"role": "model", "parts": []map[string]any{{"text": ""}}},
			"finishReason": "STOP",
			"index":        0,
		}},
		"usageMetadata": map[string]int{
			"promptTokenCount":     usage["prompt_tokens"],
			"candidatesTokenCount": usage["completion_tokens"],
			"totalTokenCount":      usage["total_tokens"],
		},
		"modelVersion": s.model,
	})
	if !s.sseMode {
		fmt.Fprint(s.w, "]")
		if s.flusher != nil {
			s.flusher.Flush()
		}
	}
}

func (s *geminiSSEWriter) Fail(err error) {
	s.writeChunk(map[string]any{
		"error": map[string]any{
			"code":    http.StatusBadGateway,
			"status":  "INTERNAL",
			"message": err.Error(),
		},
	})
	if !s.sseMode {
		fmt.Fprint(s.w, "]")
		if s.flusher != nil {
			s.flusher.Flush()
		}
	}
}
