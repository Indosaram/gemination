// Package app exposes the OpenAI message and SSE helpers from
// gemini-web2api-go v4.33.0, commit 928cacefeed35ad0990d8649d598dd2929c8a7a3.
// https://github.com/zexadev/gemini-web2api-go/tree/928cacefeed35ad0990d8649d598dd2929c8a7a3/internal/app
// The copied helpers retain their MIT license. messages.go ends before the
// upstream PromptTooLongError, which is specific to its Google transport.
// Gemination binds tool calls to a per-request nonce instead of the upstream
// fence label, which Gemini Web drops when it renders a reply.
package app

import "net/http"

func FormatPrompt(messages, tools []map[string]any, toolChoice any, nonce string, allowParallel bool) string {
	return buildPrompt(messages, tools, toolChoice, nonce, allowParallel)
}

// FormatContinuationPrompt sends only the delta messages for a verified native
// conversation turn, omitting tool instructions on tool-free turns.
func FormatContinuationPrompt(messages []map[string]any, toolChoice any, nonce string, allowParallel bool) string {
	mode, forced := parseToolChoice(toolChoice)
	results := buildPrompt(messages, nil, nil, "", false)
	if nonce == "" {
		return results
	}
	return results + "\n\n" + toolCallInstructions(mode, forced, nonce, allowParallel)
}

// ParseToolCalls returns the reply text without the tool calls bound to nonce.
func ParseToolCalls(text, nonce string) (string, []ToolCall) {
	return parseToolCalls(text, nonce)
}

// NewToolNonce returns a fresh value that marks one request's tool calls.
func NewToolNonce() string {
	return "gm-" + randHex(32)
}

func NewCompletionID() string {
	return "chatcmpl-" + randHex(24)
}

func NewSSEWriter(w http.ResponseWriter, id string, created int64, model string) *sseWriter {
	return newSSEWriter(w, id, created, model)
}
