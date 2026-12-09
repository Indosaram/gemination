package main

import (
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"
)

func TestCapabilitiesRequireAuthenticationWithoutStartingBrowser(t *testing.T) {
	g := startTestGateway(t, driverPlan{})
	for _, key := range []string{"", "wrong-key"} {
		resp, body := g.request(t, httpRequest{method: http.MethodGet, path: "/v1/capabilities", key: key})
		assertAPIError(t, resp, body, http.StatusUnauthorized, "invalid_api_key")
	}
	resp, body := g.request(t, httpRequest{method: http.MethodGet, path: "/v1/capabilities", key: testAPIKey})
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("capabilities response = %d %s", resp.StatusCode, body)
	}
	var caps struct {
		Object    string `json:"object"`
		Backend   string `json:"backend"`
		Version   int    `json:"contract_version"`
		Protocols map[string]struct {
			Supported bool `json:"supported"`
		} `json:"protocols"`
		ToolCalling struct {
			Implementation string `json:"implementation"`
			ExecutionOwner string `json:"execution_owner"`
			NativeSchema   bool   `json:"native_schema_constrained_decoding"`
		} `json:"tool_calling"`
		Streaming struct {
			Delivery       string `json:"delivery"`
			TokenStreaming bool   `json:"token_streaming"`
		} `json:"streaming"`
		Usage struct {
			Source           string `json:"source"`
			ProviderReported bool   `json:"provider_reported"`
		} `json:"usage"`
		Controls struct {
			Ignored []string `json:"accepted_ignored"`
		} `json:"controls"`
		Idempotency struct {
			Header      string `json:"header"`
			Supported   bool   `json:"supported"`
			ExactlyOnce bool   `json:"exactly_once_tool_execution"`
			KeyPattern  string `json:"key_pattern"`
			Fingerprint string `json:"fingerprint"`
			Retention   int64  `json:"completed_retention_seconds"`
			Unknown     string `json:"unknown_retention"`
			MaxRecords  int    `json:"max_records"`
			MaxBytes    int    `json:"max_store_bytes"`
			Streaming   struct {
				Delivery  string `json:"delivery"`
				Keepalive bool   `json:"keepalive"`
			} `json:"streaming"`
		} `json:"idempotency"`
	}
	if err := json.Unmarshal(body, &caps); err != nil {
		t.Fatal(err)
	}
	if caps.Object != "gemination.capabilities" || caps.Backend != "browser" || caps.Version != 1 ||
		!caps.Protocols["chat_completions"].Supported || caps.Protocols["responses"].Supported ||
		caps.Protocols["anthropic_messages"].Supported || caps.Protocols["gemini_generate_content"].Supported {
		t.Fatalf("capabilities confuse the browser and stock gateways: %s", body)
	}
	if caps.ToolCalling.Implementation != "prompt_emulation" || caps.ToolCalling.ExecutionOwner != "client" ||
		caps.ToolCalling.NativeSchema || caps.Streaming.Delivery != "buffered" || caps.Streaming.TokenStreaming ||
		caps.Usage.Source != "estimated" || caps.Usage.ProviderReported || caps.Idempotency.ExactlyOnce {
		t.Fatalf("capabilities overstate native guarantees: %s", body)
	}
	for _, hint := range []string{"temperature", "max_tokens", "stop", "seed"} {
		if !slices.Contains(caps.Controls.Ignored, hint) {
			t.Fatalf("accepted but ignored option %q is undisclosed", hint)
		}
	}
	if !caps.Idempotency.Supported || caps.Idempotency.Header != "Idempotency-Key" {
		t.Fatalf("retry contract is missing: %s", body)
	}
	if caps.Idempotency.KeyPattern != `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$` ||
		caps.Idempotency.Fingerprint != "json_whitespace_ignored_object_order_preserved" ||
		caps.Idempotency.Retention != 86400 || caps.Idempotency.Unknown != "no_automatic_expiry" ||
		caps.Idempotency.MaxRecords != 256 || caps.Idempotency.MaxBytes != 128<<20 ||
		caps.Idempotency.Streaming.Delivery != "buffered_until_committed" || caps.Idempotency.Streaming.Keepalive {
		t.Fatalf("retry identity, retention or streaming limit is missing: %s", body)
	}
	for _, secret := range []string{testAPIKey, testAccount, testProfile} {
		if strings.Contains(string(body), secret) {
			t.Fatal("capabilities exposed local identity or credentials")
		}
	}
	g.assertNoDriver(t)
}

func TestCapabilitiesReportConfiguredKeepaliveAndPromptBudget(t *testing.T) {
	t.Setenv("GEMINATION_STREAM_KEEPALIVE", "2s")
	t.Setenv(maxPromptBytesEnv, "16384")
	t.Setenv(contextCompactionEnv, "off")
	g := startTestGateway(t, driverPlan{})
	resp, body := g.request(t, httpRequest{method: http.MethodGet, path: "/v1/capabilities", key: testAPIKey})
	var caps struct {
		Streaming struct {
			Keepalive struct {
				Enabled       bool `json:"enabled"`
				IntervalMS    int  `json:"interval_ms"`
				CommitsStatus bool `json:"commits_http_status_before_completion"`
			} `json:"keepalive"`
		} `json:"streaming"`
		Limits struct {
			MaxPromptBytes int  `json:"max_prompt_bytes"`
			Compaction     bool `json:"context_compaction"`
		} `json:"limits"`
	}
	if err := json.Unmarshal(body, &caps); err != nil || resp.StatusCode != http.StatusOK ||
		!caps.Streaming.Keepalive.Enabled || caps.Streaming.Keepalive.IntervalMS != 2000 ||
		!caps.Streaming.Keepalive.CommitsStatus || caps.Limits.MaxPromptBytes != 16384 || caps.Limits.Compaction {
		t.Fatalf("configured capabilities = %d %s, err=%v", resp.StatusCode, body, err)
	}
	g.assertNoDriver(t)
}
