package main

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

// thinkingModes list thinking levels as the picker labels them in English, in
// Korean, in its older labels and not at all.
var thinkingModes = []webMode{
	{ID: "1111111111111111", Label: "Primary", Thinking: []string{"낮음", "중간", "높음"}},
	{ID: "2222222222222222", Label: "4 Quick", Thinking: []string{"Low", "Medium", "High"}},
	{ID: "3333333333333333", Label: "Carbon", Thinking: []string{" STANDARD ", "Extended"}},
	{ID: "4444444444444444", Label: "Argon", Thinking: []string{}},
	{ID: "5555555555555555", Label: "Krypton", Thinking: []string{"Extended"}},
	{ID: "6666666666666666", Label: "Xenon"},
}

func chatWithEffort(model, effort string) string {
	return strings.TrimSuffix(chatWith(model, false), "}") + `,"reasoning_effort":"` + effort + `"}`
}

// reasoningModels lists the model IDs /v1/models marks as reasoning, in order.
func (g testGateway) reasoningModels(t *testing.T) string {
	t.Helper()
	response, body := g.request(t, httpRequest{method: http.MethodGet, path: "/v1/models", key: testAPIKey})
	var list struct {
		Data []struct {
			ID        string `json:"id"`
			Reasoning *bool  `json:"reasoning"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &list); err != nil || response.StatusCode != http.StatusOK {
		t.Fatalf("model list = %d %s, error = %v", response.StatusCode, body, err)
	}
	var ids []string
	for _, model := range list.Data {
		if model.Reasoning == nil {
			t.Fatalf("model %s has no reasoning flag", model.ID)
		}
		if *model.Reasoning {
			ids = append(ids, model.ID)
		}
	}
	return strings.Join(ids, " ")
}

func TestReasoningEffortSelectsAThinkingLevelTheModeShows(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: "Answer.", Models: thinkingModes})
	response, body := g.chat(t, validChat)
	readCompletion(t, response, body)
	if ids := g.reasoningModels(t); ids != "gemini-web-primary gemini-web-4-quick gemini-web-carbon" {
		t.Fatalf("reasoning models = %q", ids)
	}
	for _, request := range []struct{ model, effort string }{
		{"gemini-web-4-quick", "high"}, {"gemini-web-4-quick", "low"}, {"gemini-web-primary", "medium"},
		{"gemini-web-primary", "high"}, {"gemini-web-carbon", "medium"}, {"gemini-web-4-quick", "none"},
		{"gemini-web", "none"}, {"gemini-web-argon", ""}, {"gemini-web-xenon", "none"},
	} {
		response, body := g.chat(t, chatWithEffort(request.model, request.effort))
		if response.StatusCode != http.StatusOK {
			t.Fatalf("%s at %q = %d %s", request.model, request.effort, response.StatusCode, body)
		}
	}
	want := `{"listModels":true,"webModel":null}
{"listModels":false,"webModel":{"id":"2222222222222222","label":"4 Quick","thinking":"High"}}
{"listModels":false,"webModel":{"id":"2222222222222222","label":"4 Quick","thinking":"Low"}}
{"listModels":false,"webModel":{"id":"1111111111111111","label":"Primary","thinking":"중간"}}
{"listModels":false,"webModel":{"id":"1111111111111111","label":"Primary","thinking":"높음"}}
{"listModels":false,"webModel":{"id":"3333333333333333","label":"Carbon","thinking":" STANDARD "}}
{"listModels":false,"webModel":{"id":"2222222222222222","label":"4 Quick"}}
{"listModels":false,"webModel":null}
{"listModels":false,"webModel":{"id":"4444444444444444","label":"Argon"}}
{"listModels":false,"webModel":{"id":"6666666666666666","label":"Xenon"}}
`
	if runs := g.webModelRuns(t); runs != want {
		t.Fatalf("driver web model options = %q, want %q", runs, want)
	}
}

func TestReasoningEffortsTheModeDoesNotShowAreRefusedBeforeSending(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: "Answer.", Models: thinkingModes})
	response, body := g.chat(t, validChat)
	readCompletion(t, response, body)
	const unavailable = "Reasoning controls are unavailable for this model."
	for _, test := range []struct{ body, message string }{
		{chatWithEffort("gemini-web", "high"), unavailable},
		{chatWithEffort("gemini-web-argon", "low"), unavailable},
		{chatWithEffort("gemini-web-krypton", "high"), unavailable},
		{chatWithEffort("gemini-web-xenon", "medium"), unavailable},
		{strings.TrimSuffix(chatWith("gemini-web-4-quick", false), "}") + `,"enable_thinking":true}`, unavailable},
		{chatWithEffort("gemini-web-4-quick", "xhigh"), `reasoning_effort "xhigh" is not supported for this model; supported values are "low", "medium", "high".`},
		{chatWithEffort("gemini-web-primary", "minimal"), `reasoning_effort "minimal" is not supported for this model; supported values are "low", "medium", "high".`},
		{chatWithEffort("gemini-web-carbon", "high"), `reasoning_effort "high" is not supported for this model; supported values are "medium".`},
	} {
		response, body := g.chat(t, test.body)
		var result struct {
			Error struct {
				Code    string `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
		}
		if err := json.Unmarshal(body, &result); err != nil || response.StatusCode != http.StatusBadRequest ||
			result.Error.Code != "invalid_request" || result.Error.Message != test.message {
			t.Fatalf("%s = %d %s, error = %v, want %q", test.body, response.StatusCode, body, err, test.message)
		}
	}
	if runs := g.runs(t); runs != 1 {
		t.Fatalf("driver runs = %d", runs)
	}
}

func TestThinkingLevelsAreKeptUntilAReplyReadsThemAgain(t *testing.T) {
	quick := webMode{ID: "2222222222222222", Label: "Quick", Thinking: []string{"Low", "High"}}
	primary := webMode{ID: "1111111111111111", Label: "Primary"}
	helium := webMode{ID: "3333333333333333", Label: "Helium", Thinking: []string{"Medium"}}
	g := startTestGateway(t, driverPlan{Reply: "Answer.", Models: []webMode{primary, quick, helium}})
	response, body := g.chat(t, validChat)
	readCompletion(t, response, body)
	if ids := g.reasoningModels(t); ids != "gemini-web-quick gemini-web-helium" {
		t.Fatalf("reasoning models = %q", ids)
	}

	// A reply that read only Primary's levels keeps the other modes' levels.
	g.replan(t, driverPlan{Reply: "Answer.", Models: []webMode{
		{ID: primary.ID, Label: primary.Label, Thinking: []string{"Low"}},
		{ID: quick.ID, Label: quick.Label},
		{ID: helium.ID, Label: helium.Label},
	}})
	response, body = g.chat(t, validChat)
	readCompletion(t, response, body)
	if ids := g.reasoningModels(t); ids != "gemini-web-primary gemini-web-quick gemini-web-helium" {
		t.Fatalf("reasoning models after a partial read = %q", ids)
	}
	response, body = g.chat(t, chatWithEffort("gemini-web-quick", "high"))
	if response.StatusCode != http.StatusOK {
		t.Fatalf("kept levels = %d %s", response.StatusCode, body)
	}
	if runs := g.webModelRuns(t); !strings.HasSuffix(runs, `{"id":"2222222222222222","label":"Quick","thinking":"High"}}`+"\n") {
		t.Fatalf("driver web model options = %q", runs)
	}

	// An empty reading, a changed label and a changed ID each clear levels.
	g.replan(t, driverPlan{Reply: "Answer.", Models: []webMode{
		{ID: primary.ID, Label: primary.Label, Thinking: []string{}},
		{ID: quick.ID, Label: "Quick!"},
		{ID: "4444444444444444", Label: helium.Label},
	}})
	response, body = g.chat(t, validChat)
	readCompletion(t, response, body)
	if ids := g.reasoningModels(t); ids != "" {
		t.Fatalf("reasoning models after changes in the picker = %q", ids)
	}

	// A mismatch forgets every level with the modes.
	g.replan(t, driverPlan{Reply: "Answer.", Models: []webMode{quick}})
	response, body = g.chat(t, validChat)
	readCompletion(t, response, body)
	g.replan(t, driverPlan{ExitCode: driverModelMismatchExit})
	response, body = g.chat(t, chatWith("gemini-web-quick", false))
	assertAPIError(t, response, body, http.StatusUnprocessableEntity, "web_model_mismatch")
	g.replan(t, driverPlan{Reply: "Answer.", Models: []webMode{{ID: quick.ID, Label: quick.Label}}})
	response, body = g.chat(t, validChat)
	readCompletion(t, response, body)
	if ids := g.reasoningModels(t); ids != "" {
		t.Fatalf("reasoning models after a mismatch = %q", ids)
	}
}
