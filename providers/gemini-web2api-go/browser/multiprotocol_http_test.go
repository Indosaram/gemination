package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestResponsesProtocolAndContinuations(t *testing.T) {
	plan := driverPlan{
		Reply: "Sure, checking now.\n\n" + boundCall("get_weather", `{"city":"Seoul"}`),
		Conversation: &browserConversation{ID: "conv-resp-1", Turns: 1},
		Models: []webMode{
			{ID: "1111111111111111", Label: "Fast"},
			{ID: "2222222222222222", Label: "Thinking", Thinking: []string{"Low", "Medium", "High"}},
		},
	}
	g := startTestGateway(t, plan)

	// Unauthenticated request must fail with 401 OpenAI error.
	unauth, unauthBody := g.request(t, httpRequest{
		method: http.MethodPost,
		path:   "/v1/responses",
		body:   `{"model":"gemini-web","input":"hello"}`,
	})
	assertAPIError(t, unauth, unauthBody, http.StatusUnauthorized, "invalid_api_key")

	// Reject previous_response_id before dispatch.
	prevResp, prevBody := g.request(t, httpRequest{
		method: http.MethodPost,
		path:   "/v1/responses",
		key:    testAPIKey,
		body:   `{"model":"gemini-web","input":"hi","previous_response_id":"resp_123"}`,
	})
	assertAPIError(t, prevResp, prevBody, http.StatusBadRequest, "invalid_request")
	g.assertNoDriver(t)

	// Reject unknown reasoning effort cleanly.
	badEffort, badEffortBody := g.request(t, httpRequest{
		method: http.MethodPost,
		path:   "/v1/responses",
		key:    testAPIKey,
		body:   `{"model":"gemini-web","input":"hi","reasoning":{"effort":"bogus"}}`,
	})
	assertAPIError(t, badEffort, badEffortBody, http.StatusBadRequest, "invalid_request")
	g.assertNoDriver(t)

	// Turn 1: minimal effort maps with fallback on plain model, flat tool + instructions.
	turn1Req := `{
		"model":"gemini-web",
		"instructions":"Be concise.",
		"input":"Weather in Seoul?",
		"reasoning":{"effort":"minimal"},
		"tools":[{"type":"function","name":"get_weather","description":"Get weather","parameters":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}}],
		"tool_choice":"auto"
	}`
	r1, b1 := g.request(t, httpRequest{method: http.MethodPost, path: "/v1/responses", key: testAPIKey, body: turn1Req})
	if r1.StatusCode != http.StatusOK {
		t.Fatalf("responses turn1 status = %d: %s", r1.StatusCode, b1)
	}
	if got := r1.Header.Get("X-Gemination-Continuation"); got != "new" {
		t.Fatalf("turn1 continuation header = %q, want new", got)
	}
	var resp1 struct {
		ID         string `json:"id"`
		Object     string `json:"object"`
		Status     string `json:"status"`
		OutputText string `json:"output_text"`
		Output     []struct {
			Type      string `json:"type"`
			CallID    string `json:"call_id"`
			Name      string `json:"name"`
			Arguments string `json:"arguments"`
		} `json:"output"`
		Usage struct {
			InputTokens  int `json:"input_tokens"`
			OutputTokens int `json:"output_tokens"`
			TotalTokens  int `json:"total_tokens"`
		} `json:"usage"`
	}
	if err := json.Unmarshal(b1, &resp1); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(resp1.ID, "resp_") || resp1.Object != "response" || resp1.Status != "completed" {
		t.Fatalf("unexpected response header: %+v", resp1)
	}
	var callID string
	for _, item := range resp1.Output {
		if item.Type == "function_call" && item.Name == "get_weather" {
			callID = item.CallID
		}
	}
	if callID == "" {
		t.Fatalf("expected function_call in output, got: %s", b1)
	}

	// Turn 2: function_call + function_call_output should hit native continuation!
	g.replan(t, driverPlan{
		Reply:        `{"summary":"Sunny 20C"}`,
		Conversation: &browserConversation{ID: "conv-resp-1", Turns: 2},
	})
	turn2Req := fmt.Sprintf(`{
		"model":"gemini-web",
		"instructions":"Be concise.",
		"input":[
			{"type":"message","role":"user","content":"Weather in Seoul?"},
			{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Sure, checking now."}]},
			{"type":"function_call","call_id":%q,"name":"get_weather","arguments":"{\"city\":\"Seoul\"}"},
			{"type":"function_call_output","call_id":%q,"output":"20C sunny"},
			{"type":"reasoning","id":"rs_ignore"}
		],
		"reasoning":{"effort":"minimal"},
		"tools":[{"type":"function","name":"get_weather","description":"Get weather","parameters":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}}],
		"tool_choice":"auto"
	}`, callID, callID)
	r2, b2 := g.request(t, httpRequest{method: http.MethodPost, path: "/v1/responses", key: testAPIKey, body: turn2Req})
	if r2.StatusCode != http.StatusOK {
		t.Fatalf("responses turn2 status = %d: %s", r2.StatusCode, b2)
	}
	if got := r2.Header.Get("X-Gemination-Continuation"); got != "hit" {
		t.Fatalf("responses turn2 continuation header = %q, want hit", got)
	}
	if !strings.Contains(string(b2), "Sunny 20C") {
		t.Fatalf("unexpected turn2 body: %s", b2)
	}

	// Stream + text.format json_schema + Idempotency-Key replay.
	g.replan(t, driverPlan{Reply: `{"ok":true}`})
	runsBefore := g.runs(t)
	streamBody := `{
		"model":"gemini-web",
		"input":"Return JSON",
		"stream":true,
		"text":{"format":{"type":"json_schema","name":"status_obj","schema":{"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"],"additionalProperties":false}}}
	}`
	req := g.makeRequest(t, httpRequest{method: http.MethodPost, path: "/v1/responses", key: testAPIKey, body: streamBody})
	req.Header.Set(idempotencyHeader, "resp-stream-key-1")
	rs, err := g.server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	streamBytes, _ := io.ReadAll(rs.Body)
	rs.Body.Close()
	if rs.StatusCode != http.StatusOK || !strings.Contains(string(streamBytes), "event: response.created") ||
		!strings.Contains(string(streamBytes), "event: response.output_text.delta") ||
		!strings.Contains(string(streamBytes), "event: response.completed") {
		t.Fatalf("responses SSE mismatch status=%d body=%s", rs.StatusCode, streamBytes)
	}
	reqReplay := g.makeRequest(t, httpRequest{method: http.MethodPost, path: "/v1/responses", key: testAPIKey, body: streamBody})
	reqReplay.Header.Set(idempotencyHeader, "resp-stream-key-1")
	rsReplay, err := g.server.Client().Do(reqReplay)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.ReadAll(rsReplay.Body)
	rsReplay.Body.Close()
	if g.runs(t) != runsBefore+1 {
		t.Fatalf("expected idempotent replay without second driver run: got %d runs", g.runs(t)-runsBefore)
	}
}

func TestAnthropicMessagesCountTokensToolsAndFallback(t *testing.T) {
	plan := driverPlan{
		Reply: "I will inspect that.\n\n" + boundCall("read_file", `{"path":"README.md"}`),
		Conversation: &browserConversation{ID: "conv-anth-1", Turns: 1},
		Models: []webMode{
			{ID: "1111111111111111", Label: "Fast"},
			{ID: "2222222222222222", Label: "Thinking", Thinking: []string{"Low", "Medium", "High"}},
		},
	}
	g := startTestGateway(t, plan)

	// count_tokens uses x-api-key and never spawns the driver.
	ctReq := g.makeRequest(t, httpRequest{
		method: http.MethodPost,
		path:   "/v1/messages/count_tokens",
		body:   `{"model":"claude-sonnet-4-6","system":"Sys","messages":[{"role":"user","content":"Count these tokens"}]}`,
	})
	ctReq.Header.Set("x-api-key", testAPIKey)
	ctResp, err := g.server.Client().Do(ctReq)
	if err != nil {
		t.Fatal(err)
	}
	ctBody, _ := io.ReadAll(ctResp.Body)
	ctResp.Body.Close()
	if ctResp.StatusCode != http.StatusOK || !strings.Contains(string(ctBody), `"input_tokens":`) {
		t.Fatalf("count_tokens status=%d body=%s", ctResp.StatusCode, ctBody)
	}
	g.assertNoDriver(t)

	// Explicit unlisted gemini-web-* must still return 404 Anthropic error even with fallback logic.
	missingReq := g.makeRequest(t, httpRequest{
		method: http.MethodPost,
		path:   "/v1/messages",
		body:   `{"model":"gemini-web-nonexistent","max_tokens":256,"messages":[{"role":"user","content":"hi"}]}`,
	})
	missingReq.Header.Set("x-api-key", testAPIKey)
	missingResp, err := g.server.Client().Do(missingReq)
	if err != nil {
		t.Fatal(err)
	}
	missingBody, _ := io.ReadAll(missingResp.Body)
	missingResp.Body.Close()
	if missingResp.StatusCode != http.StatusNotFound || !strings.Contains(string(missingBody), `"not_found_error"`) {
		t.Fatalf("expected 404 Anthropic error, got %d: %s", missingResp.StatusCode, missingBody)
	}

	// Warm picker modes before Turn 1 so claude-sonnet-4-6 keeps a stable webMode across turns.
	g.replan(t, driverPlan{Reply: "Warm.", Models: plan.Models})
	warmResp, warmBody := g.chat(t, validChat)
	readCompletion(t, warmResp, warmBody)
	g.replan(t, plan)

	// Turn 1 via x-api-key with claude-sonnet-4-6 fallback + tool definition.
	t1Req := g.makeRequest(t, httpRequest{
		method: http.MethodPost,
		path:   "/v1/messages",
		body: `{
			"model":"claude-sonnet-4-6",
			"max_tokens":512,
			"thinking":{"type":"enabled","budget_tokens":8192},
			"messages":[{"role":"user","content":[{"type":"text","text":"Read README"}]}],
			"tools":[{"name":"read_file","description":"Read","input_schema":{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}}],
			"tool_choice":{"type":"auto","disable_parallel_tool_use":true}
		}`,
	})
	t1Req.Header.Set("x-api-key", testAPIKey)
	r1, err := g.server.Client().Do(t1Req)
	if err != nil {
		t.Fatal(err)
	}
	b1, _ := io.ReadAll(r1.Body)
	r1.Body.Close()
	if r1.StatusCode != http.StatusOK || r1.Header.Get("X-Gemination-Continuation") != "new" {
		t.Fatalf("anthropic turn1 failed status=%d cont=%q body=%s", r1.StatusCode, r1.Header.Get("X-Gemination-Continuation"), b1)
	}
	var msg1 struct {
		ID         string `json:"id"`
		Type       string `json:"type"`
		StopReason string `json:"stop_reason"`
		Content    []struct {
			Type  string         `json:"type"`
			Text  string         `json:"text"`
			ID    string         `json:"id"`
			Name  string         `json:"name"`
			Input map[string]any `json:"input"`
		} `json:"content"`
	}
	if err := json.Unmarshal(b1, &msg1); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(msg1.ID, "msg_") || msg1.Type != "message" || msg1.StopReason != "tool_use" {
		t.Fatalf("unexpected anthropic message: %+v", msg1)
	}
	var tooluID string
	for _, block := range msg1.Content {
		if block.Type == "tool_use" {
			tooluID = block.ID
		}
	}
	if !strings.HasPrefix(tooluID, "toolu_") {
		t.Fatalf("expected toolu_ ID prefix, got %q in %s", tooluID, b1)
	}

	// Turn 2: client returns assistant thinking + tool_use block + user tool_result -> native continuation hit!
	g.replan(t, driverPlan{
		Reply:        "README checked.",
		Conversation: &browserConversation{ID: "conv-anth-1", Turns: 2},
		Models: []webMode{
			{ID: "1111111111111111", Label: "Fast"},
			{ID: "2222222222222222", Label: "Thinking", Thinking: []string{"Low", "Medium", "High"}},
		},
	})
	t2Payload := fmt.Sprintf(`{
		"model":"claude-sonnet-4-6",
		"max_tokens":512,
		"thinking":{"type":"enabled","budget_tokens":8192},
		"messages":[
			{"role":"user","content":[{"type":"text","text":"Read README"}]},
			{"role":"assistant","content":[
				{"type":"thinking","thinking":"internal","signature":"sig"},
				{"type":"text","text":"I will inspect that."},
				{"type":"tool_use","id":%q,"name":"read_file","input":{"path":"README.md"}}
			]},
			{"role":"user","content":[
				{"type":"tool_result","tool_use_id":%q,"content":"Gemination docs"}
			]}
		],
		"tools":[{"name":"read_file","description":"Read","input_schema":{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}}],
		"tool_choice":{"type":"auto","disable_parallel_tool_use":true}
	}`, tooluID, tooluID)
	t2Req := g.makeRequest(t, httpRequest{method: http.MethodPost, path: "/v1/messages", body: t2Payload})
	t2Req.Header.Set("x-api-key", testAPIKey)
	r2, err := g.server.Client().Do(t2Req)
	if err != nil {
		t.Fatal(err)
	}
	b2, _ := io.ReadAll(r2.Body)
	r2.Body.Close()
	if r2.StatusCode != http.StatusOK || r2.Header.Get("X-Gemination-Continuation") != "hit" {
		t.Fatalf("anthropic turn2 expected hit status=%d cont=%q body=%s", r2.StatusCode, r2.Header.Get("X-Gemination-Continuation"), b2)
	}

	// Streaming check.
	g.replan(t, driverPlan{Reply: "Streamed ok", Models: plan.Models})
	stReq := g.makeRequest(t, httpRequest{
		method: http.MethodPost,
		path:   "/v1/messages",
		key:    testAPIKey,
		body:   `{"model":"claude-haiku-4-5","max_tokens":128,"stream":true,"messages":[{"role":"user","content":"Stream please"}]}`,
	})
	stResp, err := g.server.Client().Do(stReq)
	if err != nil {
		t.Fatal(err)
	}
	stBody, _ := io.ReadAll(stResp.Body)
	stResp.Body.Close()
	for _, needle := range []string{"event: message_start", "event: ping", "event: content_block_delta", "event: message_delta", "event: message_stop"} {
		if !strings.Contains(string(stBody), needle) {
			t.Fatalf("missing %q in anthropic SSE: %s", needle, stBody)
		}
	}
}

func TestGeminiAndVertexProtocolsAuthStreamingAndTools(t *testing.T) {
	plan := driverPlan{
		Reply: "Running lookup.\n\n" + boundCall("search_docs", `{"q":"gemination"}`),
		Conversation: &browserConversation{ID: "conv-gem-1", Turns: 1},
		Models: []webMode{
			{ID: "1111111111111111", Label: "Fast"},
			{ID: "3333333333333333", Label: "Pro", Thinking: []string{"Low", "Medium", "High"}},
		},
	}
	g := startTestGateway(t, plan)

	// Strictly reject ?key= query parameter authentication.
	qResp, qBody := g.request(t, httpRequest{
		method: http.MethodPost,
		path:   "/v1beta/models/gemini-2.5-flash:generateContent?key=" + testAPIKey,
		body:   `{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}`,
	})
	if qResp.StatusCode != http.StatusUnauthorized || !strings.Contains(string(qBody), "UNAUTHENTICATED") {
		t.Fatalf("query key should be rejected with 401 UNATHENTICATED, got %d: %s", qResp.StatusCode, qBody)
	}
	g.assertNoDriver(t)

	// countTokens with x-goog-api-key requires no driver call.
	ctReq := g.makeRequest(t, httpRequest{
		method: http.MethodPost,
		path:   "/v1beta/models/gemini-2.5-pro:countTokens",
		body:   `{"contents":[{"role":"user","parts":[{"text":"Hello Gemini"}]}]}`,
	})
	ctReq.Header.Set("x-goog-api-key", testAPIKey)
	ctResp, err := g.server.Client().Do(ctReq)
	if err != nil {
		t.Fatal(err)
	}
	ctBody, _ := io.ReadAll(ctResp.Body)
	ctResp.Body.Close()
	if ctResp.StatusCode != http.StatusOK || !strings.Contains(string(ctBody), `"totalTokens":`) {
		t.Fatalf("gemini countTokens failed %d: %s", ctResp.StatusCode, ctBody)
	}
	g.assertNoDriver(t)

	// Warm picker modes before Turn 1 so gemini-2.5-pro keeps a stable webMode across turns.
	g.replan(t, driverPlan{Reply: "Warm.", Models: plan.Models})
	warmResp, warmBody := g.chat(t, validChat)
	readCompletion(t, warmResp, warmBody)
	g.replan(t, plan)

	// Turn 1: functionCall on Vertex path.
	vReq := g.makeRequest(t, httpRequest{
		method: http.MethodPost,
		path:   "/v1beta1/projects/my-proj/locations/us-central1/publishers/google/models/gemini-2.5-pro:generateContent",
		body: `{
			"systemInstruction":{"parts":[{"text":"System guide"}]},
			"contents":[{"role":"user","parts":[{"text":"Look up gemination"}]}],
			"tools":[{"functionDeclarations":[{"name":"search_docs","description":"Search","parameters":{"type":"object","properties":{"q":{"type":"string"}},"required":["q"]}}]}],
			"toolConfig":{"functionCallingConfig":{"mode":"AUTO"}}
		}`,
	})
	vReq.Header.Set("x-goog-api-key", testAPIKey)
	vr, err := g.server.Client().Do(vReq)
	if err != nil {
		t.Fatal(err)
	}
	vb, _ := io.ReadAll(vr.Body)
	vr.Body.Close()
	if vr.StatusCode != http.StatusOK || !strings.Contains(string(vb), `"functionCall"`) || vr.Header.Get("X-Gemination-Continuation") != "new" {
		t.Fatalf("vertex generateContent failed %d cont=%q: %s", vr.StatusCode, vr.Header.Get("X-Gemination-Continuation"), vb)
	}

	// Turn 2: functionResponse matches call and hits native continuation.
	g.replan(t, driverPlan{
		Reply:        "All found.",
		Conversation: &browserConversation{ID: "conv-gem-1", Turns: 2},
		Models:       plan.Models,
	})
	t2Req := g.makeRequest(t, httpRequest{
		method: http.MethodPost,
		path:   "/v1beta1/projects/my-proj/locations/us-central1/publishers/google/models/gemini-2.5-pro:generateContent",
		body: `{
			"systemInstruction":{"parts":[{"text":"System guide"}]},
			"contents":[
				{"role":"user","parts":[{"text":"Look up gemination"}]},
				{"role":"model","parts":[
					{"text":"Running lookup."},
					{"functionCall":{"name":"search_docs","args":{"q":"gemination"}}}
				]},
				{"role":"user","parts":[{"functionResponse":{"name":"search_docs","response":{"hits":3}}}]}
			],
			"tools":[{"functionDeclarations":[{"name":"search_docs","description":"Search","parameters":{"type":"object","properties":{"q":{"type":"string"}},"required":["q"]}}]}],
			"toolConfig":{"functionCallingConfig":{"mode":"AUTO"}}
		}`,
	})
	t2Req.Header.Set("x-goog-api-key", testAPIKey)
	t2r, err := g.server.Client().Do(t2Req)
	if err != nil {
		t.Fatal(err)
	}
	t2b, _ := io.ReadAll(t2r.Body)
	t2r.Body.Close()
	if t2r.StatusCode != http.StatusOK || t2r.Header.Get("X-Gemination-Continuation") != "hit" {
		t.Fatalf("gemini turn2 expected hit status=%d cont=%q body=%s", t2r.StatusCode, t2r.Header.Get("X-Gemination-Continuation"), t2b)
	}

	// Non-SSE streamGenerateContent must output a pure JSON array (no SSE comments).
	g.replan(t, driverPlan{Reply: "Chunk array ok", Models: plan.Models})
	arrReq := g.makeRequest(t, httpRequest{
		method: http.MethodPost,
		path:   "/v1beta/models/gemini-2.5-flash:streamGenerateContent",
		key:    testAPIKey,
		body:   `{"contents":[{"role":"user","parts":[{"text":"Array stream"}]}]}`,
	})
	arrResp, err := g.server.Client().Do(arrReq)
	if err != nil {
		t.Fatal(err)
	}
	arrBody, _ := io.ReadAll(arrResp.Body)
	arrResp.Body.Close()
	var parsedArr []map[string]any
	if arrResp.StatusCode != http.StatusOK || json.Unmarshal(arrBody, &parsedArr) != nil || len(parsedArr) == 0 {
		t.Fatalf("streamGenerateContent non-SSE must be valid JSON array, got %d: %s", arrResp.StatusCode, arrBody)
	}

	// SSE streamGenerateContent?alt=sse must output SSE data chunks.
	g.replan(t, driverPlan{Reply: "Chunk sse ok", Models: plan.Models})
	sseReq := g.makeRequest(t, httpRequest{
		method: http.MethodPost,
		path:   "/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
		key:    testAPIKey,
		body:   `{"contents":[{"role":"user","parts":[{"text":"SSE stream"}]}]}`,
	})
	sseResp, err := g.server.Client().Do(sseReq)
	if err != nil {
		t.Fatal(err)
	}
	sseBody, _ := io.ReadAll(sseResp.Body)
	sseResp.Body.Close()
	if sseResp.StatusCode != http.StatusOK || !strings.Contains(string(sseBody), "data: ") || !strings.Contains(string(sseBody), "Chunk sse ok") {
		t.Fatalf("streamGenerateContent alt=sse mismatch %d: %s", sseResp.StatusCode, sseBody)
	}
}

func TestPoolMultiProtocolFailoverAndIdempotency(t *testing.T) {
	pool := startFixturePool(t,
		driverPlan{ExitCode: driverLaunchExit},
		driverPlan{Reply: "Pool fallback succeeded"},
		1,
	)
	req := pool.makeRequest(t, httpRequest{
		method: http.MethodPost,
		path:   "/v1/messages",
		body:   `{"model":"claude-sonnet-4-6","max_tokens":128,"messages":[{"role":"user","content":"Help via pool"}]}`,
	})
	req.Header.Set("x-api-key", testAPIKey)
	req.Header.Set(idempotencyHeader, "pool-anth-key-1")
	resp, err := pool.server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || resp.Header.Get(poolAccountHeader) != "b" || !strings.Contains(string(body), "Pool fallback succeeded") {
		t.Fatalf("pool anthropic failover failed status=%d acc=%q body=%s", resp.StatusCode, resp.Header.Get(poolAccountHeader), body)
	}
	secondRunsFile := filepath.Join(filepath.Dir(pool.scriptPath), "second.json.runs")
	beforeRuns, _ := os.ReadFile(secondRunsFile)

	// Idempotent replay on pool serves cached response without redispatch.
	replayReq := pool.makeRequest(t, httpRequest{
		method: http.MethodPost,
		path:   "/v1/messages",
		body:   `{"model":"claude-sonnet-4-6","max_tokens":128,"messages":[{"role":"user","content":"Help via pool"}]}`,
	})
	replayReq.Header.Set("x-api-key", testAPIKey)
	replayReq.Header.Set(idempotencyHeader, "pool-anth-key-1")
	replayResp, err := pool.server.Client().Do(replayReq)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.ReadAll(replayResp.Body)
	replayResp.Body.Close()
	if pool.second.runs(t) != 1 || replayResp.Header.Get("X-Gemination-Idempotency") != "replayed" {
		t.Fatalf("expected pool idempotency replay header and 1 run on account b: header=%q runs=%d",
			replayResp.Header.Get("X-Gemination-Idempotency"), pool.second.runs(t))
	}
	afterRuns, _ := os.ReadFile(secondRunsFile)
	if string(beforeRuns) != string(afterRuns) {
		t.Fatalf("pool idempotency replay redispatched account b: before=%d after=%d", len(beforeRuns), len(afterRuns))
	}
}
