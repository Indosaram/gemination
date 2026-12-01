// Package app exposes the OpenAI message and SSE helpers from
// gemini-web2api-go v4.33.0, commit 928cacefeed35ad0990d8649d598dd2929c8a7a3.
// https://github.com/zexadev/gemini-web2api-go/tree/928cacefeed35ad0990d8649d598dd2929c8a7a3/internal/app
// The copied helpers retain their MIT license. messages.go ends before the
// upstream PromptTooLongError, which is specific to its Google transport.
package app

import "net/http"

func FormatPrompt(messages, tools []map[string]any, toolChoice any) string {
	return buildPrompt(messages, tools, toolChoice)
}

func ParseToolCalls(text string) (string, []ToolCall) {
	return parseToolCalls(text)
}

func NewCompletionID() string {
	return "chatcmpl-" + randHex(24)
}

func NewSSEWriter(w http.ResponseWriter, id string, created int64, model string) *sseWriter {
	return newSSEWriter(w, id, created, model)
}
