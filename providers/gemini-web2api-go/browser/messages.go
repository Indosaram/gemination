package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/remorser58/gemination/providers/gemini-web2api-go/browser/internal/app"
)

type requestMessage struct {
	Role                   string          `json:"role"`
	Content                any             `json:"content"`
	Name                   string          `json:"name"`
	Refusal                *string         `json:"refusal"`
	Annotations            json.RawMessage `json:"annotations"`
	Reasoning              *string         `json:"reasoning"`
	ReasoningContent       *string         `json:"reasoning_content"`
	CacheControl           json.RawMessage `json:"cache_control"`
	ThinkingBlocks         json.RawMessage `json:"thinking_blocks"`
	ProviderSpecificFields json.RawMessage `json:"provider_specific_fields"`
	ProviderOptions        json.RawMessage `json:"providerOptions"`
	Audio                  json.RawMessage `json:"audio"`
	FunctionCall           json.RawMessage `json:"function_call"`
	ToolCalls              []app.ToolCall  `json:"tool_calls"`
	ToolCallID             string          `json:"tool_call_id"`
}

func formatMessages(messages []requestMessage) ([]map[string]any, *apiError) {
	if len(messages) == 0 {
		return nil, invalidRequest("Messages must be a non-empty array of chat messages.")
	}
	formatted := make([]map[string]any, 0, len(messages))
	pending := make(map[string]string)
	seenCalls := make(map[string]struct{})
	hasInput := false
	for i, message := range messages {
		if len(pending) > 0 && message.Role != "tool" {
			return nil, invalidRequest("Each assistant tool-call batch must be followed immediately by one result for every call before any other message.")
		}
		if present(message.Audio) {
			return nil, invalidRequest("Audio message payloads are unsupported.")
		}
		if present(message.FunctionCall) {
			return nil, invalidRequest("Use tool_calls instead of deprecated function_call.")
		}
		text, ok := textContent(message.Content)
		if !ok || (message.Content == nil && message.Refusal == nil && message.Role != "tool" && (message.Role != "assistant" || len(message.ToolCalls) == 0)) {
			return nil, invalidRequest("Message content must be text or text parts. Tool-calling assistants may omit it.")
		}
		if text == "" && message.Refusal != nil {
			text = *message.Refusal
		}
		if message.Name != "" && !toolNamePattern.MatchString(message.Name) {
			return nil, invalidRequest("Invalid message participant name.")
		}
		if len(message.ToolCalls) > 0 && message.Role != "assistant" || message.ToolCallID != "" && message.Role != "tool" {
			return nil, invalidRequest("Only assistant messages can contain tool calls, and only tool results can cite tool call IDs.")
		}
		if strings.TrimSpace(text) != "" || len(message.ToolCalls) > 0 || message.Role == "tool" {
			hasInput = true
		}
		entry := map[string]any{"role": message.Role, "content": text}
		switch message.Role {
		case "developer":
			entry["role"] = "system"
		case "system", "user":
		case "assistant":
			calls, problem := formatHistoryCalls(message.ToolCalls, pending, seenCalls)
			if problem != nil {
				return nil, problem
			}
			entry["tool_calls"] = calls
		case "tool":
			name, found := pending[message.ToolCallID]
			if !found || (message.Name != "" && message.Name != name) {
				return nil, invalidRequest("Tool results must match an earlier assistant tool call.")
			}
			delete(pending, message.ToolCallID)
			entry["name"] = name
		default:
			return nil, invalidRequest("Unsupported message role.")
		}
		if message.Name != "" && message.Role != "tool" {
			entry["content"] = message.Name + ": " + text
		}
		// Keep the client role, name and IDs for receipt identity, before the formatter folds them.
		messages[i].Content = text
		messages[i].Refusal = nil
		messages[i].Annotations = nil
		messages[i].Reasoning = nil
		messages[i].ReasoningContent = nil
		messages[i].CacheControl = nil
		messages[i].ThinkingBlocks = nil
		messages[i].ProviderSpecificFields = nil
		messages[i].ProviderOptions = nil
		messages[i].Audio = nil
		messages[i].FunctionCall = nil
		formatted = append(formatted, entry)
	}
	if len(pending) > 0 {
		return nil, invalidRequest("Every assistant tool call must have one tool result before requesting another completion.")
	}
	if !hasInput {
		return nil, invalidRequest("Messages must contain text or tool calls.")
	}
	if last := messages[len(messages)-1]; last.Role == "user" {
		if text, ok := last.Content.(string); !ok || strings.TrimSpace(text) == "" {
			return nil, invalidRequest("Trailing user message must contain non-whitespace text.")
		}
	}
	return formatted, nil
}

// Order complete batches for replay and return the trailing one, if any, for
// native continuation. Receipt identity still uses history in arrival order.
func orderToolResults(history []requestMessage, formatted []map[string]any) []map[string]any {
	pending := make(map[string]string)
	for i := 0; i < len(history); i++ {
		message := history[i]
		if message.Role == "tool" {
			formatted[i]["name"] = pending[message.ToolCallID]
			delete(pending, message.ToolCallID)
			continue
		}
		if len(message.ToolCalls) == 0 {
			continue
		}
		start := i + 1
		if ordered := completedToolResults(message.ToolCalls, history[start:], formatted[start:]); ordered != nil {
			end := start + len(ordered)
			copy(formatted[start:end], ordered)
			if end == len(history) {
				return formatted[start:end]
			}
			i = end - 1
			continue
		}

		// A partial or interleaved batch can't rely on position alone. Mark the
		// assistant and its results without exposing client-controlled IDs.
		formatted[i]["content"] = fmt.Sprintf("%s\n[Tool call batch %d]", formatted[i]["content"], start)
		for j, call := range message.ToolCalls {
			pending[call.ID] = fmt.Sprintf("%s (batch %d, call %d)", call.Function.Name, start, j+1)
		}
	}
	return nil
}

func completedToolResults(calls []app.ToolCall, history []requestMessage, formatted []map[string]any) []map[string]any {
	if len(history) < len(calls) {
		return nil
	}
	byID := make(map[string]map[string]any, len(calls))
	for i, result := range history[:len(calls)] {
		if result.Role != "tool" {
			return nil
		}
		byID[result.ToolCallID] = formatted[i]
	}
	ordered := make([]map[string]any, 0, len(calls))
	for _, call := range calls {
		result, found := byID[call.ID]
		if !found {
			return nil
		}
		ordered = append(ordered, result)
	}
	return ordered
}

func textContent(content any) (string, bool) {
	switch value := content.(type) {
	case nil:
		return "", true
	case string:
		return value, true
	case []any:
		parts := make([]string, 0, len(value))
		for _, value := range value {
			part, ok := value.(map[string]any)
			if !ok {
				return "", false
			}
			partType, _ := part["type"].(string)
			if partType != "text" && partType != "input_text" && partType != "output_text" {
				return "", false
			}
			text, ok := part["text"].(string)
			if !ok {
				return "", false
			}
			parts = append(parts, text)
		}
		return strings.Join(parts, " "), true
	default:
		return "", false
	}
}

func formatHistoryCalls(calls []app.ToolCall, pending map[string]string, seen map[string]struct{}) ([]any, *apiError) {
	formatted := make([]any, 0, len(calls))
	for _, call := range calls {
		_, duplicate := seen[call.ID]
		if duplicate || strings.TrimSpace(call.ID) == "" || call.Type != "function" ||
			!toolNamePattern.MatchString(call.Function.Name) || !jsonObject([]byte(call.Function.Arguments)) {
			return nil, invalidRequest("Assistant tool calls need unique IDs across the entire history, function names, and JSON object arguments.")
		}
		seen[call.ID] = struct{}{}
		pending[call.ID] = call.Function.Name
		formatted = append(formatted, map[string]any{
			"function": map[string]any{"name": call.Function.Name, "arguments": call.Function.Arguments},
		})
	}
	return formatted, nil
}

func jsonObject(raw []byte) bool {
	return bytes.HasPrefix(bytes.TrimSpace(raw), []byte("{")) && json.Valid(raw)
}
