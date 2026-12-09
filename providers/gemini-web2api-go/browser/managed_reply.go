package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"sort"
	"strings"

	"github.com/remorser58/gemination/providers/gemini-web2api-go/browser/internal/app"
)

// Parse only the gateway's already validated, journaled public response. This
// does not execute archived calls or interpret raw browser output.
func managedReplyMessage(response *storedHTTPResponse) (json.RawMessage, error) {
	if !strings.Contains(response.Header.Get("Content-Type"), "text/event-stream") {
		var payload struct {
			Choices []struct {
				Message json.RawMessage `json:"message"`
			} `json:"choices"`
		}
		if json.Unmarshal(response.Body, &payload) != nil || len(payload.Choices) != 1 || len(payload.Choices[0].Message) == 0 {
			return nil, errors.New("invalid committed completion")
		}
		return payload.Choices[0].Message, nil
	}
	var text strings.Builder
	calls := make(map[int]*app.ToolCall)
	finished := false
	for _, line := range bytes.Split(response.Body, []byte("\n")) {
		if !bytes.HasPrefix(line, []byte("data:")) {
			continue
		}
		data := bytes.TrimSpace(bytes.TrimPrefix(line, []byte("data:")))
		if bytes.Equal(data, []byte("[DONE]")) {
			finished = true
			continue
		}
		var chunk struct {
			Choices []struct {
				Delta struct {
					Content   string         `json:"content"`
					ToolCalls []app.ToolCall `json:"tool_calls"`
				} `json:"delta"`
			} `json:"choices"`
		}
		if json.Unmarshal(data, &chunk) != nil {
			return nil, errors.New("invalid committed SSE")
		}
		for _, choice := range chunk.Choices {
			text.WriteString(choice.Delta.Content)
			for _, call := range choice.Delta.ToolCalls {
				if call.Index == nil {
					return nil, errors.New("missing committed tool index")
				}
				index := *call.Index
				old := calls[index]
				if old == nil {
					old = &app.ToolCall{Type: "function"}
					calls[index] = old
				}
				if call.ID != "" {
					old.ID = call.ID
				}
				if call.Function.Name != "" {
					old.Function.Name += call.Function.Name
				}
				old.Function.Arguments += call.Function.Arguments
			}
		}
	}
	if !finished {
		return nil, errors.New("incomplete committed SSE")
	}
	message := map[string]any{"role": "assistant", "content": text.String()}
	if len(calls) > 0 {
		indices := make([]int, 0, len(calls))
		for index := range calls {
			indices = append(indices, index)
		}
		sort.Ints(indices)
		ordered := make([]app.ToolCall, 0, len(calls))
		for _, index := range indices {
			ordered = append(ordered, *calls[index])
		}
		message["tool_calls"] = ordered
	}
	return json.Marshal(message)
}
