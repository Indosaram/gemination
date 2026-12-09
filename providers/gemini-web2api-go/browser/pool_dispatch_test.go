package main

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

func TestPoolDispatchGateSpacesAlreadyReservedAccounts(t *testing.T) {
	t.Setenv(minSendIntervalEnv, "1m")
	started := make(chan struct{}, 2)
	release := make(chan struct{})
	var once sync.Once
	releaseGate := func() { once.Do(func() { close(release) }) }
	gate := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		started <- struct{}{}
		<-release
		w.WriteHeader(http.StatusNoContent)
	}))
	defer gate.Close()
	defer releaseGate()
	p := startFixturePool(t, driverPlan{Reply: "first", GateURL: gate.URL}, driverPlan{Reply: "second", GateURL: gate.URL}, 2)
	journal := p.pool.control.requests
	store, err := journal.acquire()
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	keys := []string{"dispatch-gate-one", differentPoolStripe(journal, "dispatch-gate-one")}
	requests := make([]<-chan poolHTTPResult, 2)
	for index, key := range keys {
		request := p.makeRequest(t, httpRequest{method: "POST", path: chatPath, key: testAPIKey, body: validChat})
		request.Header.Set(idempotencyHeader, key)
		requests[index] = asyncPoolRequest(p.server.Client(), request)
	}
	deadline := time.After(5 * time.Second)
	for len(p.pool.accounts[0].gateway.active) != 1 || len(p.pool.accounts[1].gateway.active) != 1 {
		select {
		case <-deadline:
			t.Fatal("requests did not reserve both account slots")
		case <-time.After(5 * time.Millisecond):
		}
	}
	// Both requests passed initial scheduling. The actual dispatch boundary
	// must still let only one start on this egress inside the send interval.
	store.Close()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("no driver started")
	}
	blocked := -1
	var result poolHTTPResult
	select {
	case result = <-requests[0]:
		blocked = 0
	case result = <-requests[1]:
		blocked = 1
	case <-time.After(5 * time.Second):
		t.Fatal("reserved peer did not fail closed at the egress gate")
	}
	if result.err != nil || result.response.StatusCode != http.StatusServiceUnavailable || !bytes.Contains(result.body, []byte("pool_unavailable")) {
		t.Fatalf("egress gate result: %+v", result)
	}
	if p.runs(t)+p.second.runs(t) != 1 {
		t.Fatal("two already-reserved accounts dispatched inside the same interval")
	}
	record, err := journal.load(journal.recordName(keys[blocked]))
	if err != nil || record != nil {
		t.Fatal("proven pre-send egress gate left an uncertain request marker")
	}
	releaseGate()
	result = <-requests[1-blocked]
	if result.err != nil || result.response.StatusCode != http.StatusOK {
		t.Fatalf("first dispatch completion: %+v", result)
	}
}

func TestPoolLoginFailureQuarantinesOnlyFutureSelection(t *testing.T) {
	p := startFixturePool(t, driverPlan{ExitCode: driverLoginExit}, driverPlan{Reply: "available"}, 1)
	response, body := p.send(t, "requires-login", "", validChat)
	assertAPIError(t, response, body, http.StatusForbidden, "browser_login_required")
	if p.second.runs(t) != 0 {
		t.Fatal("unknown login failure was retried in the same request")
	}
	p.pool.mu.Lock()
	p.pool.next = 0
	p.pool.mu.Unlock()
	response, body = p.send(t, "deliberately-new-turn", "", validChat)
	if response.StatusCode != http.StatusOK || response.Header.Get(poolAccountHeader) != "b" || p.runs(t) != 1 {
		t.Fatalf("signed-out account was selected again: %d %s", response.StatusCode, body)
	}
	response, body = p.request(t, httpRequest{method: "GET", path: "/v1/pool", key: testAPIKey})
	if response.StatusCode != http.StatusOK || !bytes.Contains(body, []byte("\"action\":\"sign_in\"")) || !bytes.Contains(body, []byte("\"last_error_code\":\"browser_login_required\"")) {
		t.Fatalf("login recovery guidance missing: %d %s", response.StatusCode, body)
	}
	response, body = p.send(t, "requires-login", "", validChat)
	assertAPIError(t, response, body, http.StatusConflict, "idempotency_outcome_unknown")
}
