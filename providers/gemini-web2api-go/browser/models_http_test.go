package main

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

var pickerModes = []webMode{
	{ID: "1111111111111111", Label: "Primary"},
	{ID: "2222222222222222", Label: "4 Quick"},
	{ID: "3333333333333333", Label: "Carbon (preview)"},
}

func chatWith(model string, stream bool) string {
	body := strings.Replace(validChat, `"gemini-web"`, `"`+model+`"`, 1)
	if stream {
		body = strings.TrimSuffix(body, "}") + `,"stream":true}`
	}
	return body
}

// modelIDs lists the model IDs /v1/models returns, in order.
func (g testGateway) modelIDs(t *testing.T) string {
	t.Helper()
	response, body := g.request(t, httpRequest{method: http.MethodGet, path: "/v1/models", key: testAPIKey})
	var list struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &list); err != nil || response.StatusCode != http.StatusOK {
		t.Fatalf("model list = %d %s, error = %v", response.StatusCode, body, err)
	}
	ids := make([]string, len(list.Data))
	for i, model := range list.Data {
		ids[i] = model.ID
	}
	return strings.Join(ids, " ")
}

func TestWebModelsAreListedAfterTheFirstReplyAndSelectedByID(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: "Answer.", Models: pickerModes})
	if ids := g.modelIDs(t); ids != "gemini-web" {
		t.Fatalf("models before any reply = %q", ids)
	}
	response, body := g.chat(t, chatWith("gemini-web-primary", false))
	assertAPIError(t, response, body, http.StatusNotFound, "model_not_found")
	g.assertNoDriver(t)

	response, body = g.chat(t, validChat)
	readCompletion(t, response, body)
	if ids := g.modelIDs(t); ids != "gemini-web gemini-web-primary gemini-web-4-quick gemini-web-carbon-preview" {
		t.Fatalf("models after a reply = %q", ids)
	}

	response, body = g.chat(t, chatWith("gemini-web-4-quick", false))
	var completion struct {
		Model   string           `json:"model"`
		Choices []responseChoice `json:"choices"`
	}
	if err := json.Unmarshal(body, &completion); err != nil || response.StatusCode != http.StatusOK || completion.Model != "gemini-web-4-quick" ||
		len(completion.Choices) != 1 || completion.Choices[0].Message.Content == nil || *completion.Choices[0].Message.Content != "Answer." {
		t.Fatalf("completion = %d %s, error = %v", response.StatusCode, body, err)
	}
	response, body = g.chat(t, chatWith("gemini-web-carbon-preview", true))
	frames := strings.Split(strings.TrimSuffix(string(body), "data: [DONE]\n\n"), "\n\n")
	if response.StatusCode != http.StatusOK || len(frames) < 2 {
		t.Fatalf("stream = %d %q", response.StatusCode, body)
	}
	for _, frame := range frames[:len(frames)-1] {
		var chunk streamChunk
		data, ok := strings.CutPrefix(frame, "data: ")
		if !ok || json.Unmarshal([]byte(data), &chunk) != nil || chunk.Model != "gemini-web-carbon-preview" {
			t.Fatalf("stream frame = %q", frame)
		}
	}

	want := `{"listModels":true,"webModel":null}
{"listModels":false,"webModel":{"id":"2222222222222222","label":"4 Quick"}}
{"listModels":false,"webModel":{"id":"3333333333333333","label":"Carbon (preview)"}}
`
	if runs := g.webModelRuns(t); runs != want {
		t.Fatalf("driver web model options = %q, want %q", runs, want)
	}
}

func TestWebModelLabelsWithoutAUniqueIDAreNotListed(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: "Answer.", Models: []webMode{
		{ID: "1111111111111111", Label: "Quick"},
		{ID: "2222222222222222", Label: "quick!"},
		{ID: "3333333333333333", Label: "Carbon"},
		{ID: "4444444444444444", Label: "—"},
	}})
	response, body := g.chat(t, validChat)
	readCompletion(t, response, body)
	if ids := g.modelIDs(t); ids != "gemini-web gemini-web-carbon" {
		t.Fatalf("models = %q", ids)
	}
	response, body = g.chat(t, chatWith("gemini-web-quick", false))
	assertAPIError(t, response, body, http.StatusNotFound, "model_not_found")
	if runs := g.runs(t); runs != 1 {
		t.Fatalf("driver runs = %d", runs)
	}
}

func TestWebModelMismatchRefusesRetryAndListsModesAgain(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: "Answer.", Models: pickerModes})
	response, body := g.chat(t, validChat)
	readCompletion(t, response, body)

	g.replan(t, driverPlan{ExitCode: driverModelMismatchExit})
	response, body = g.chat(t, chatWith("gemini-web-primary", false))
	assertAPIError(t, response, body, http.StatusUnprocessableEntity, "web_model_mismatch")
	assertRetryHeaders(t, response, "", "false")
	// The listed modes may be stale, so none is offered until a reply lists them again.
	if ids := g.modelIDs(t); ids != "gemini-web" {
		t.Fatalf("models after a mismatch = %q", ids)
	}

	g.replan(t, driverPlan{Reply: "Answer.", Models: pickerModes[:1]})
	response, body = g.chat(t, validChat)
	readCompletion(t, response, body)
	if ids := g.modelIDs(t); ids != "gemini-web gemini-web-primary" {
		t.Fatalf("models after listing again = %q", ids)
	}
	if runs := g.webModelRuns(t); !strings.HasSuffix(runs, "\n"+`{"listModels":true,"webModel":null}`+"\n") {
		t.Fatalf("driver web model options = %q", runs)
	}
}
