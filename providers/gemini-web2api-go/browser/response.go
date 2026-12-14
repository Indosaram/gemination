package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"time"

	"github.com/remorser58/gemination/providers/gemini-web2api-go/browser/internal/app"
)

type completionMessage struct {
	Role      string
	Content   string
	ToolCalls []app.ToolCall
}

func writeCompletion(w http.ResponseWriter, sse sseStreamWriter, stream, includeUsage bool, model string, message completionMessage, usage map[string]int) {
	id, created := app.NewCompletionID(), time.Now().Unix()
	finishReason := "stop"
	if len(message.ToolCalls) > 0 {
		finishReason = "tool_calls"
	}
	if stream {
		if sse == nil {
			sse = app.NewSSEWriter(w, id, created, model)
		}
		sse.SendContent(message.Content)
		if len(message.ToolCalls) > 0 {
			sse.SendToolCalls(message.ToolCalls)
		}
		var streamUsage map[string]int
		if includeUsage {
			streamUsage = usage
		}
		sse.Finish(finishReason, streamUsage)
		return
	}
	responseMessage := map[string]any{"role": message.Role, "content": nil}
	if message.Content != "" {
		responseMessage["content"] = message.Content
	}
	if len(message.ToolCalls) > 0 {
		responseMessage["tool_calls"] = message.ToolCalls
	}
	payload := map[string]any{
		"id": id, "object": "chat.completion", "created": created, "model": model,
		"choices": []map[string]any{{"index": 0, "message": responseMessage, "finish_reason": finishReason}},
	}
	if usage != nil {
		payload["usage"] = usage
	}
	writeJSON(w, http.StatusOK, payload)
}

type apiError struct {
	status  int
	kind    string
	code    string
	message string
}

func invalidRequest(message string) *apiError {
	return &apiError{http.StatusBadRequest, "invalid_request_error", "invalid_request", message}
}

func promptTooLongError(limitBytes int) *apiError {
	return &apiError{
		http.StatusBadRequest,
		"invalid_request_error",
		"context_length_exceeded",
		fmt.Sprintf("Formatted prompt exceeds the %d KiB byte limit.", limitBytes>>10),
	}
}

var modelNotFound = &apiError{http.StatusNotFound, "invalid_request_error", "model_not_found", "The requested model is unavailable."}
var browserBusy = &apiError{http.StatusTooManyRequests, "rate_limit_error", "browser_busy", "The browser is processing another request."}

func browserError(err error) *apiError {
	switch {
	case errors.Is(err, errDriverBusy):
		return browserBusy
	case errors.Is(err, errDriverLaunch):
		return &apiError{http.StatusServiceUnavailable, "upstream_error", "browser_launch_failed", "Cannot launch the dedicated browser. Check its executable, then quit its dedicated login window and try again."}
	case errors.Is(err, errDriverProfile):
		return &apiError{http.StatusServiceUnavailable, "upstream_error", "browser_profile_refused", "The dedicated browser profile failed its ownership and privacy check, and nothing was sent. Restart the gateway to see the reason, or use a new dedicated directory and sign in there once."}
	case errors.Is(err, errDriverLogin):
		return &apiError{http.StatusForbidden, "upstream_error", "browser_login_required", "Google requires sign-in or verification. Open the dedicated profile in a window and sign in manually; do not retry in headless mode."}
	case errors.Is(err, errDriverConversationMismatch):
		return &apiError{http.StatusConflict, "upstream_error", "conversation_mismatch", "The browser could not verify the previous conversation turn."}
	case errors.Is(err, errDriverScriptsBlocked):
		return &apiError{http.StatusBadGateway, "upstream_error", "aside_scripts_blocked", "Aside blocked page scripts. The browser could not verify this turn; do not automatically resend the request."}
	case errors.Is(err, errDriverModelMismatch):
		return &apiError{http.StatusUnprocessableEntity, "upstream_error", "web_model_mismatch", "The selected Gemini web model does not match the requested model."}
	case errors.Is(err, context.DeadlineExceeded):
		return &apiError{http.StatusGatewayTimeout, "upstream_error", "browser_timeout", "The browser request timed out."}
	case errors.Is(err, context.Canceled):
		return &apiError{http.StatusServiceUnavailable, "upstream_error", "browser_canceled", "The browser request was canceled."}
	default:
		return &apiError{http.StatusBadGateway, "upstream_error", "browser_failed", "The browser driver did not return a valid reply."}
	}
}

type protocolResponder interface {
	writeError(w http.ResponseWriter, problem *apiError)
	newSSE(w http.ResponseWriter, model string, now time.Time) sseStreamWriter
	writeCompletion(w http.ResponseWriter, sse sseStreamWriter, stream, includeUsage bool, model string, message completionMessage, usage map[string]int)
	prepareMessage(message completionMessage) completionMessage
}

type protocolResponseWriter struct {
	http.ResponseWriter
	responder protocolResponder
}

func (w *protocolResponseWriter) Flush() {
	if flusher, ok := w.ResponseWriter.(http.Flusher); ok {
		flusher.Flush()
	}
}

type openAIChatResponder struct{}

func (openAIChatResponder) writeError(w http.ResponseWriter, problem *apiError) {
	writeOpenAIError(w, problem)
}

func (openAIChatResponder) newSSE(w http.ResponseWriter, model string, now time.Time) sseStreamWriter {
	return app.NewSSEWriter(w, app.NewCompletionID(), now.Unix(), model)
}

func (openAIChatResponder) writeCompletion(w http.ResponseWriter, sse sseStreamWriter, stream, includeUsage bool, model string, message completionMessage, usage map[string]int) {
	writeCompletion(w, sse, stream, includeUsage, model, message, usage)
}

func (openAIChatResponder) prepareMessage(message completionMessage) completionMessage {
	return message
}

func writeAPIError(w http.ResponseWriter, problem *apiError) {
	if recorder, ok := w.(*journalResponseWriter); ok {
		recorder.errorCode = problem.code
		if recorder.responder != nil {
			recorder.responder.writeError(w, problem)
			return
		}
	}
	if custom, ok := w.(*protocolResponseWriter); ok && custom.responder != nil {
		custom.responder.writeError(custom.ResponseWriter, problem)
		return
	}
	writeOpenAIError(w, problem)
}

func writeOpenAIError(w http.ResponseWriter, problem *apiError) {
	writeJSON(w, problem.status, map[string]any{"error": map[string]string{
		"type": problem.kind, "code": problem.code, "message": problem.message,
	}})
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(body); err != nil {
		slog.Debug("HTTP response write failed")
	}
}
