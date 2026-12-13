package main

import (
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestBrowserTimeoutSettings(t *testing.T) {
	for raw, want := range map[string]time.Duration{
		"": 2 * time.Minute, "  ": 2 * time.Minute, "30000": 30 * time.Second,
		" 300001 ": 300001 * time.Millisecond, "1800000": 30 * time.Minute,
	} {
		t.Setenv(browserTimeoutEnv, raw)
		settings, err := gatewaySettingsFromEnv()
		if err != nil || settings.browserTimeout != want {
			t.Fatalf("%q: timeout %s, err %v, want %s", raw, settings.browserTimeout, err, want)
		}
	}
	for _, raw := range []string{"-1", "0", "29999", "1800001", "30000.5", "1e5", "3m", "18446744073709551616"} {
		t.Setenv(browserTimeoutEnv, raw)
		if _, err := gatewaySettingsFromEnv(); err == nil || !strings.Contains(err.Error(), browserTimeoutEnv) {
			t.Fatalf("expected a named timeout error for %q, got %v", raw, err)
		}
	}
}

func TestBrowserTimeoutInDriverInputAndReply(t *testing.T) {
	t.Setenv(browserTimeoutEnv, "300000")
	plan := driverPlan{Reply: "slow answer", LastSendAgeMS: 180000, WantTimeoutMS: 300000}
	g := startTestGateway(t, plan)
	response, body := g.chat(t, validChat)
	readCompletion(t, response, body)
	p := startFixturePool(t, plan, plan, 1)
	response, body = p.chat(t, validChat)
	readCompletion(t, response, body)

	t.Setenv(browserTimeoutEnv, "30000")
	short := startTestGateway(t, driverPlan{Reply: "invalid age", LastSendAgeMS: 30001})
	response, body = short.chat(t, validChat)
	assertAPIError(t, response, body, http.StatusBadGateway, "browser_failed")
}
