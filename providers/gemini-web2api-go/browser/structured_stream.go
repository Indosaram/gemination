package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/remorser58/gemination/providers/gemini-web2api-go/browser/internal/app"
)

type responseFormat struct {
	Type       string                `json:"type"`
	JSONSchema *responseFormatSchema `json:"json_schema"`
}

type responseFormatSchema struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Schema      json.RawMessage `json:"schema"`
	Strict      *bool           `json:"strict"`
}

type sseStreamWriter interface {
	Started() bool
	SendContent(delta string)
	SendToolCalls(tcs []app.ToolCall)
	Finish(reason string, usage map[string]int)
	Fail(err error)
	Ping()
}

type driverOutcome struct {
	reply driverReply
	err   error
}

func validateResponseFormat(rf *responseFormat) *apiError {
	if rf == nil {
		return nil
	}
	switch rf.Type {
	case "text", "json_object":
		if rf.JSONSchema != nil {
			return invalidRequest("json_schema is only allowed when response_format.type is json_schema.")
		}
		return nil
	case "json_schema":
		if rf.JSONSchema == nil || strings.TrimSpace(rf.JSONSchema.Name) == "" {
			return invalidRequest("response_format.json_schema.name is required.")
		}
		if !present(rf.JSONSchema.Schema) || !jsonObject(rf.JSONSchema.Schema) || !validToolSchema(rf.JSONSchema.Schema) {
			return invalidRequest("response_format.json_schema.schema must be a valid JSON object schema.")
		}
		if problem := validateSchemaContract(rf.JSONSchema.Schema, rf.JSONSchema.Strict != nil && *rf.JSONSchema.Strict); problem != "" {
			return invalidRequest("response_format.json_schema.schema: " + problem)
		}
		return nil
	default:
		return invalidRequest("Only text, json_object, and json_schema response_format values are supported.")
	}
}

func appendResponseFormatPrompt(prompt string, rf *responseFormat) string {
	if rf == nil || rf.Type == "" || rf.Type == "text" {
		return prompt
	}
	switch rf.Type {
	case "json_object":
		return prompt + "\n\n[Output constraint]: Reply ONLY with a single valid JSON object matching the user's request. Do not include markdown fences or commentary outside the JSON object."
	case "json_schema":
		if rf.JSONSchema == nil {
			return prompt
		}
		var compact bytes.Buffer
		schemaText := strings.TrimSpace(string(rf.JSONSchema.Schema))
		if json.Compact(&compact, rf.JSONSchema.Schema) == nil {
			schemaText = compact.String()
		}
		desc := ""
		if trimmed := strings.TrimSpace(rf.JSONSchema.Description); trimmed != "" {
			desc = " (" + trimmed + ")"
		}
		return prompt + fmt.Sprintf(
			"\n\n[Output constraint]: Reply ONLY with a single valid JSON value conforming strictly to JSON Schema %q%s: %s. Do not include markdown fences or commentary.",
			strings.TrimSpace(rf.JSONSchema.Name), desc, schemaText,
		)
	default:
		return prompt
	}
}

func validateStructuredReply(text string, rf *responseFormat) (string, *apiError) {
	if rf == nil || rf.Type == "" || rf.Type == "text" {
		return text, nil
	}
	candidate := unwrapJSONReply(text)
	var doc any
	if err := decodeExact([]byte(candidate), &doc); err != nil {
		return "", browserJSONError("Browser returned malformed JSON for structured response: " + err.Error())
	}
	if rf.Type == "json_object" {
		if _, ok := doc.(map[string]any); !ok {
			return "", browserJSONError("Browser structured response must be a JSON object.")
		}
		return candidate, nil
	}
	if rf.Type == "json_schema" && rf.JSONSchema != nil {
		var rules any
		if err := decodeExact(rf.JSONSchema.Schema, &rules); err != nil {
			return "", invalidRequest("response_format.json_schema.schema must be valid JSON.")
		}
		if problem := checkValue(rules, doc, "$"); problem != "" {
			return "", browserJSONError("Browser JSON reply failed schema validation: " + problem)
		}
	}
	return candidate, nil
}

func unwrapJSONReply(text string) string {
	trimmed := strings.TrimSpace(text)
	var probe any
	if decodeExact([]byte(trimmed), &probe) == nil {
		return trimmed
	}
	if !strings.HasPrefix(trimmed, "```") || !strings.HasSuffix(trimmed, "```") {
		return trimmed
	}
	nl := strings.IndexByte(trimmed, '\n')
	if nl < 0 || nl >= len(trimmed)-3 {
		return trimmed
	}
	tag := strings.TrimSpace(trimmed[3:nl])
	if tag != "" && !strings.EqualFold(tag, "json") && !strings.EqualFold(tag, "application/json") {
		return trimmed
	}
	inner := strings.TrimSpace(trimmed[nl+1 : len(trimmed)-3])
	if inner != "" && decodeExact([]byte(inner), &probe) == nil {
		return inner
	}
	return trimmed
}

func browserJSONError(message string) *apiError {
	return &apiError{status: http.StatusBadGateway, kind: "server_error", code: "invalid_browser_json_reply", message: message}
}

func sseStarted(sse sseStreamWriter) bool { return sse != nil && sse.Started() }

func setGatewayResponseHeaders(w http.ResponseWriter, sse sseStreamWriter, continuationHit bool, compactedTurns int) {
	if sseStarted(sse) {
		return
	}
	if continuationHit {
		w.Header().Set("X-Gemination-Continuation", "hit")
	} else {
		w.Header().Set("X-Gemination-Continuation", "new")
	}
	if compactedTurns > 0 {
		w.Header().Set("X-Gemination-Compacted-Turns", strconv.Itoa(compactedTurns))
	}
}

func failTurnResponse(w http.ResponseWriter, sse sseStreamWriter, noRetry bool, problem *apiError) {
	if sseStarted(sse) {
		sse.Fail(errors.New(problem.message))
		return
	}
	if noRetry {
		refuseRetry(w, 0)
	}
	writeAPIError(w, problem)
}

func (g *gateway) runDriverWithKeepalive(
	ctx context.Context, w http.ResponseWriter, stream bool, model string,
	continuationHit bool, compactedTurns int, input driverInput, lease *os.File, responder protocolResponder,
) (driverReply, sseStreamWriter, error) {
	done := make(chan driverOutcome, 1)
	go func() {
		reply, err := g.driver.run(ctx, input, lease)
		done <- driverOutcome{reply: reply, err: err}
	}()
	if !stream || g.streamKeepalive <= 0 || isJournalResponse(w) {
		out := <-done
		return out.reply, nil, out.err
	}
	if responder == nil {
		responder = openAIChatResponder{}
	}
	sse := responder.newSSE(w, model, g.now())
	ticker := time.NewTicker(g.streamKeepalive)
	defer ticker.Stop()
	for {
		select {
		case out := <-done:
			return out.reply, sse, out.err
		case <-ticker.C:
			setGatewayResponseHeaders(w, sse, continuationHit, compactedTurns)
			sse.Ping()
		}
	}
}
