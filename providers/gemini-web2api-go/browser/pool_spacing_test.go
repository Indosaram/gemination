package main

import (
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestPoolNoSendRollbackCannotEraseSameTickObservedSend(t *testing.T) {
	p := startFixturePool(t, driverPlan{Reply: "one"}, driverPlan{Reply: "two"}, 2)
	now := time.Date(2026, 12, 10, 0, 0, 0, 0, time.UTC)
	for _, account := range p.pool.accounts {
		account.gateway.now = func() time.Time { return now }
		account.gateway.policy.minInterval = time.Second
	}
	request := httptest.NewRequest("POST", chatPath, strings.NewReader(validChat))
	submission, problem := readSubmission(httptest.NewRecorder(), request)
	if problem != nil {
		t.Fatal(problem)
	}
	first, _, problem := p.pool.reserve(submission, "", map[int]bool{})
	if problem != nil || first != 0 {
		t.Fatalf("first reservation: %d %v", first, problem)
	}
	if err := p.pool.startAccount(first); err != nil {
		t.Fatal(err)
	}
	// A is still generating when B reserves at T. A then completes in exactly
	// that same clock tick, publishing T+interval as its latest spacing.
	now = now.Add(2 * time.Second)
	second, _, problem := p.pool.reserve(submission, "", map[int]bool{})
	if problem != nil || second != 1 {
		t.Fatalf("second reservation: %d %v", second, problem)
	}
	if err := p.pool.startAccount(second); err != nil {
		t.Fatal(err)
	}
	p.pool.release(first, &journalResponseWriter{dispatched: true, observed: true})
	p.pool.release(second, &journalResponseWriter{dispatched: true, notSent: true})
	index, wait, problem := p.pool.reserve(submission, "", map[int]bool{})
	if index >= 0 {
		p.pool.release(index, &journalResponseWriter{})
	}
	if problem != poolCooling || wait != time.Second {
		t.Fatalf("no-send erased another account's observed send: index=%d wait=%s problem=%v", index, wait, problem)
	}
}
