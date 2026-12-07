package main

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

func TestModelListingUsesConfiguredLimitsForEveryMode(t *testing.T) {
	for _, test := range []struct {
		name, contextEnv, outputEnv string
		context, output             int64
	}{
		{"overrides", " 24576 ", " 6144 ", 24576, 6144},
		{"context below default output", "3072", "", 3072, 3072},
		{"output only", "", "2048", 163840, 2048},
		{"largest safe integers", "9007199254740991", "9007199254740991", 9007199254740991, 9007199254740991},
	} {
		t.Run(test.name, func(t *testing.T) {
			t.Setenv("GEMINATION_CONTEXT_WINDOW", test.contextEnv)
			t.Setenv("GEMINATION_MAX_OUTPUT_TOKENS", test.outputEnv)
			mode := webMode{ID: "2222222222222222", Label: "Quick"}
			g := startTestGateway(t, driverPlan{Reply: "Answer.", Models: []webMode{mode}})
			response, body := g.chat(t, validChat)
			readCompletion(t, response, body)

			response, body = g.request(t, httpRequest{method: http.MethodGet, path: "/v1/models", key: testAPIKey})
			var list struct {
				Data []struct {
					ID      string `json:"id"`
					Context int64  `json:"max_model_len"`
					Output  int64  `json:"max_output_tokens"`
				} `json:"data"`
			}
			if err := json.Unmarshal(body, &list); err != nil || response.StatusCode != http.StatusOK || len(list.Data) != 2 {
				t.Fatalf("model list = %d %s, error = %v", response.StatusCode, body, err)
			}
			for _, model := range list.Data {
				if model.Context != test.context || model.Output != test.output {
					t.Fatalf("model %q limits = %d/%d, want %d/%d", model.ID, model.Context, model.Output, test.context, test.output)
				}
			}
		})
	}
}

func TestBrowserStartupRejectsInvalidModelLimits(t *testing.T) {
	for _, name := range []string{"GEMINATION_CONTEXT_WINDOW", "GEMINATION_MAX_OUTPUT_TOKENS"} {
		for _, value := range []string{"-1", "0", "8192.5", "8e3", "many", "9007199254740992"} {
			t.Run(name+"="+value, func(t *testing.T) {
				// A valid driver configuration lets startup reach the token limits.
				t.Setenv("GEMINATION_CONTEXT_WINDOW", "")
				t.Setenv("GEMINATION_MAX_OUTPUT_TOKENS", "")
				g := startTestGateway(t, driverPlan{})
				t.Setenv(name, value)
				ctx, cancel := context.WithCancel(context.Background())
				cancel() // A startup that accepts the invalid configuration exits immediately.
				if err := run(ctx, 0); err == nil || !strings.Contains(err.Error(), name) {
					t.Fatalf("startup error = %v, want a failure naming %s", err, name)
				}
				g.assertNoDriver(t)
			})
		}
	}
}
