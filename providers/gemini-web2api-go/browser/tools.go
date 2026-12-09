package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strings"

	"github.com/remorser58/gemination/providers/gemini-web2api-go/browser/internal/app"
)

const maxSchemaDepth = 32

var toolNamePattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

type requestTool struct {
	Type         string          `json:"type"`
	Function     requestFunction `json:"function"`
	CacheControl json.RawMessage `json:"cache_control"`
}

type requestFunction struct {
	Name         string          `json:"name"`
	Description  string          `json:"description"`
	Parameters   json.RawMessage `json:"parameters"`
	Strict       bool            `json:"strict"`
	CacheControl json.RawMessage `json:"cache_control"`
}

type namedToolChoice struct {
	Type     string `json:"type"`
	Function struct {
		Name string `json:"name"`
	} `json:"function"`
}

type toolPolicy struct {
	definitions []map[string]any
	choice      any
	// allowed maps each callable tool name to its parameters schema.
	allowed       map[string]json.RawMessage
	nonce         string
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
		allowed:       make(map[string]json.RawMessage, len(tools)),
		allowParallel: request.ParallelToolCalls == nil || *request.ParallelToolCalls,
	}
	for _, tool := range tools {
		fn := tool.Function
		if tool.Type != "function" || !toolNamePattern.MatchString(fn.Name) || !validToolSchema(fn.Parameters) {
			return toolPolicy{}, invalidRequest("Tools need a function name and bounded JSON object parameters.")
		}
		if _, duplicate := policy.allowed[fn.Name]; duplicate {
			return toolPolicy{}, invalidRequest("Tool names must be unique.")
		}
		params := fn.Parameters
		if !present(params) {
			params = json.RawMessage(`{"type":"object","properties":{}}`)
		}
		policy.allowed[fn.Name] = fn.Parameters
		policy.definitions = append(policy.definitions, map[string]any{
			"type": "function",
			"function": map[string]any{
				"name": fn.Name, "description": fn.Description, "parameters": params,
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
	policy.allowed = map[string]json.RawMessage{name: policy.allowed[name]}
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

type parsedToolReply struct {
	text             string
	calls            []app.ToolCall
	hasRejectionNote bool
}

// parseReply returns the reply text and the calls that may run. Calls that
// name another tool or break its parameters schema are replaced by a note in
// the text, so the client and the next turn see why nothing ran.
func (policy toolPolicy) parseReply(text string) (parsedToolReply, bool) {
	if len(policy.allowed) == 0 {
		return parsedToolReply{text: text}, true
	}
	clean, calls := app.ParseToolCalls(text, policy.nonce)
	permitted := calls[:0]
	var notes []string
	for _, call := range calls {
		problem := "it is not an allowed tool"
		if schema, ok := policy.allowed[call.Function.Name]; ok {
			call.Function.Arguments = normalizeArguments(schema, call.Function.Arguments)
			problem = checkArguments(schema, call.Function.Arguments)
		}
		if problem == "" {
			permitted = append(permitted, call)
		} else if toolNamePattern.MatchString(call.Function.Name) {
			notes = append(notes, fmt.Sprintf("[Gemination did not run tool call %q: %s]", call.Function.Name, problem))
		} else {
			notes = append(notes, "[Gemination did not run a tool call: "+problem+"]")
		}
	}
	if len(notes) > 0 {
		clean = strings.TrimSpace(clean + "\n\n" + strings.Join(notes, "\n"))
	}
	if len(permitted) > 1 && !policy.allowParallel {
		permitted = permitted[:1]
	}
	if len(permitted) == 0 && (policy.requireCall || clean == "") {
		return parsedToolReply{}, false
	}
	return parsedToolReply{text: clean, calls: permitted, hasRejectionNote: len(notes) > 0}, true
}
