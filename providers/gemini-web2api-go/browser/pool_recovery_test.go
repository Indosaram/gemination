package main

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestPoolUnknownOwnerSurvivesFailoverAndRestart(t *testing.T) {
	p := startFixturePool(t, driverPlan{ExitCode: driverLaunchExit}, driverPlan{ExitCode: driverTimeoutExit}, 1)
	response, body := p.send(t, "unknown-owner", "", validChat)
	if response.StatusCode != http.StatusGatewayTimeout || response.Header.Get(poolAccountHeader) != "b" {
		t.Fatalf("unknown owner after known no-send: %d %s %v", response.StatusCode, body, response.Header)
	}
	p.config.accounts = p.config.accounts[:1]
	restarted := newGatewayPool(testAPIKey, p.config, p.settings, time.Now)
	server := httptest.NewServer(restarted.handler())
	defer server.Close()
	p.testGateway.server = server
	response, body = p.send(t, "unknown-owner", "", validChat)
	assertAPIError(t, response, body, http.StatusConflict, "idempotency_outcome_unknown")
	if response.Header.Get(poolAccountHeader) != "b" || p.runs(t) != 1 || p.second.runs(t) != 1 {
		t.Fatal("restart lost the unresolved owner or resent the request")
	}
}

func TestPoolCooldownAndStatusUseTheSameEligibility(t *testing.T) {
	p := startFixturePool(t, driverPlan{Reply: "one"}, driverPlan{Reply: "two"}, 1)
	for _, account := range p.pool.accounts {
		account.gateway.errorReplies = 1
		account.gateway.lastErrorReply = time.Now()
	}
	response, body := p.request(t, httpRequest{method: "GET", path: "/v1/pool", key: testAPIKey})
	if response.StatusCode != http.StatusOK || !bytes.Contains(body, []byte("\"state\":\"waiting_interval\"")) || bytes.Contains(body, []byte("\"available\":true")) {
		t.Fatalf("status ignored retry delay: %d %s", response.StatusCode, body)
	}
	response, body = p.chat(t, validChat)
	assertAPIError(t, response, body, http.StatusTooManyRequests, "pool_cooldown")
	if response.Header.Get("Retry-After") == "" {
		t.Fatal("cooldown missing Retry-After")
	}
	p.assertNoDriver(t)
	p.second.assertNoDriver(t)
}

func TestPoolSameEgressSharesSorryAndDifferentEgressDoesNot(t *testing.T) {
	p := startFixturePool(t, driverPlan{Reply: "one"}, driverPlan{Reply: "two"}, 1)
	p.pool.accounts[0].gateway.recordGoogleSorry()
	response, body := p.chat(t, validChat)
	assertAPIError(t, response, body, http.StatusTooManyRequests, "pool_cooldown")
	p.assertNoDriver(t)
	p.second.assertNoDriver(t)
	// Isolated egress uses another cooldown domain; this only exercises the
	// scheduler, with no real proxy or browser network activity.
	account := &p.pool.accounts[1]
	account.egress = proxyEgress("http://isolated.example.test")
	account.gateway.sorryPath = egressCooldownPath(p.settings.traffic.stateDir, account.egress)
	request := httptest.NewRequest("POST", chatPath, strings.NewReader(validChat))
	submission, problem := readSubmission(httptest.NewRecorder(), request)
	if problem != nil {
		t.Fatal(problem)
	}
	slot, _, problem := p.pool.reserve(submission, "", map[int]bool{})
	if problem != nil || slot == nil || slot.index != 1 {
		t.Fatalf("isolated egress blocked by direct cooldown: slot=%v problem=%v", slot, problem)
	}
	p.pool.release(slot, &journalResponseWriter{})
}
