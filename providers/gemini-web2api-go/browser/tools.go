package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"regexp"

	"github.com/remorser58/gemination/providers/gemini-web2api-go/browser/internal/app"
)

const maxSchemaDepth = 32

var toolNamePattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

type requestTool struct {
	Type     string          `json:"type"`
	Function requestFunction `json:"function"`
}

type requestFunction struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Parameters  json.RawMessage `json:"parameters"`
	Strict      bool            `json:"strict"`
}

type namedToolChoice struct {
	Type     string `json:"type"`
	Function struct {
		Name string `json:"name"`
	} `json:"function"`
}

type toolPolicy struct {
	definitions   []map[string]any
	choice        any
	allowed       map[string]struct{}
	requireCall   bool
	allowParallel bool
}

func parseTools(request *chatRequest) (toolPolicy, *apiError) {
	var tools []requestTool
	if present(request.Tools) && strictJSON(request.Tools, &tools) != nil {
		return toolPolicy{}, invalidRequest("Tools must be an array of function definitions.")
	}
	policy := toolPolicy{
		definitions:   make([]map[string]any, 0, len(tools)),
		allowed:       make(map[string]struct{}, len(tools)),
		allowParallel: request.ParallelToolCalls == nil || *request.ParallelToolCalls,
	}
	for _, tool := range tools {
		fn := tool.Function
		if tool.Type != "function" || !toolNamePattern.MatchString(fn.Name) || !validToolSchema(fn.Parameters) {
			return toolPolicy{}, invalidRequest("Tools need a function name and bounded JSON object parameters.")
		}
		if fn.Strict {
			return toolPolicy{}, invalidRequest("Strict tool schemas are unsupported.")
		}
		if _, duplicate := policy.allowed[fn.Name]; duplicate {
			return toolPolicy{}, invalidRequest("Tool names must be unique.")
		}
		policy.allowed[fn.Name] = struct{}{}
		policy.definitions = append(policy.definitions, map[string]any{
			"type": "function",
			"function": map[string]any{
				"name": fn.Name, "description": fn.Description, "parameters": fn.Parameters,
			},
		})
	}
	if problem := policy.setChoice(request.ToolChoice); problem != nil {
		return toolPolicy{}, problem
	}
	return policy, nil
}

func (policy *toolPolicy) setChoice(raw json.RawMessage) *apiError {
	if !present(raw) {
		return nil
	}
	var mode string
	if json.Unmarshal(raw, &mode) == nil {
		policy.choice = mode
		switch mode {
		case "auto":
			return nil
		case "none":
			policy.allowed = nil
			return nil
		case "required":
			if len(policy.allowed) == 0 {
				return invalidRequest("Required tool choice needs at least one declared tool.")
			}
			policy.requireCall = true
			return nil
		default:
			return invalidRequest("Unsupported tool choice.")
		}
	}
	var choice namedToolChoice
	if strictJSON(raw, &choice) != nil || choice.Type != "function" {
		return invalidRequest("Tool choice must be auto, none, required, or a named function.")
	}
	name := choice.Function.Name
	if _, found := policy.allowed[name]; !found {
		return invalidRequest("The chosen function must be a declared tool.")
	}
	policy.choice = map[string]any{"type": "function", "function": map[string]any{"name": name}}
	policy.allowed = map[string]struct{}{name: {}}
	policy.requireCall = true
	return nil
}

func validToolSchema(raw json.RawMessage) bool {
	if !present(raw) {
		return true
	}
	if !jsonObject(raw) {
		return false
	}
	// The upstream formatter pretty-prints schemas. Bound indentation expansion.
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	depth := 0
	for {
		token, err := decoder.Token()
		if err != nil {
			return errors.Is(err, io.EOF)
		}
		switch token {
		case json.Delim('{'), json.Delim('['):
			depth++
			if depth > maxSchemaDepth {
				return false
			}
		case json.Delim('}'), json.Delim(']'):
			depth--
		}
	}
}

func (policy toolPolicy) parseReply(text string) (string, []app.ToolCall, bool) {
	if len(policy.allowed) == 0 {
		return text, nil, true
	}
	clean, calls := app.ParseToolCalls(text)
	permitted := calls[:0]
	for _, call := range calls {
		if _, ok := policy.allowed[call.Function.Name]; ok {
			permitted = append(permitted, call)
		}
	}
	if len(permitted) == 0 && (policy.requireCall || clean == "") || len(permitted) > 1 && !policy.allowParallel {
		return "", nil, false
	}
	return clean, permitted, true
}
