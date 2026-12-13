package main

import (
	"encoding/json"
	"net/http/httptest"
	"testing"
	"time"
)

// Exercise scheduling without spawning a driver, opening a profile or sleeping.
func sameAccountPool(t *testing.T, capacity, egress int, interval time.Duration, now func() time.Time) *gatewayPool {
	t.Helper()
	config := poolConfig{
		id: "one", maxConcurrentPerEgress: egress,
		accounts: []poolAccountConfig{{id: "a", driver: browserDriver{accountLock: "fixture", egress: "direct"}}},
	}
	settings := gatewaySettings{
		maxConcurrentPerAccount: capacity,
		traffic:                 trafficPolicy{stateDir: t.TempDir(), minInterval: interval, cooldown: time.Minute},
	}
	return newGatewayPool(testAPIKey, config, settings, now)
}

func reservePinned(t *testing.T, p *gatewayPool) *poolReservation {
	t.Helper()
	slot, wait, problem := p.reserve(submission{model: modelID}, "a", nil)
	if problem != nil || slot == nil || slot.index != 0 {
		t.Fatalf("reserve: slot=%v wait=%s problem=%v", slot, wait, problem)
	}
	return slot
}

func TestPoolSameAccountCapacityAndStatus(t *testing.T) {
	for _, test := range []struct {
		name             string
		capacity, egress int
		fullState        string
	}{
		{"single", 1, 3, "busy"},
		{"parallel", 2, 3, "busy"},
		{"egress", 3, 2, "egress_busy"},
		{"single-egress", 3, 1, "egress_busy"},
	} {
		t.Run(test.name, func(t *testing.T) {
			p := sameAccountPool(t, test.capacity, test.egress, 0, time.Now)
			check := func(inFlight int, state string) {
				t.Helper()
				w := httptest.NewRecorder()
				p.status(w, nil)
				var status struct {
					Accounts []struct {
						InFlight  int `json:"in_flight"`
						Capacity  int `json:"max_concurrent_per_account"`
						Available bool
						State     string
					}
				}
				if err := json.Unmarshal(w.Body.Bytes(), &status); err != nil || len(status.Accounts) != 1 {
					t.Fatalf("status: %s", w.Body.String())
				}
				a := status.Accounts[0]
				if a.InFlight != inFlight || a.Capacity != test.capacity || a.Available != (state == "ready") || a.State != state {
					t.Fatalf("expected %d active and %s, got %s", inFlight, state, w.Body.String())
				}
			}
			var slots []*poolReservation
			for range min(test.capacity, test.egress) {
				check(len(slots), "ready")
				slot := reservePinned(t, p)
				if err := p.startAccount(slot); err != nil {
					t.Fatal(err)
				}
				slots = append(slots, slot)
			}
			check(len(slots), test.fullState)
			if slot, _, problem := p.reserve(submission{model: modelID}, "a", nil); slot != nil || problem != poolUnavailable {
				t.Fatalf("exceeded capacity: slot=%v problem=%v", slot, problem)
			}
			for i, slot := range slots {
				p.release(slot, &journalResponseWriter{dispatched: true, observed: true})
				check(len(slots)-i-1, "ready")
			}
		})
	}
}

func TestPoolSameAccountRollbackIsPerDispatch(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	p := sameAccountPool(t, 3, 3, time.Second, func() time.Time { return now })
	first, blocked := reservePinned(t, p), reservePinned(t, p)
	if err := p.startAccount(first); err != nil {
		t.Fatal(err)
	}
	if err := p.startAccount(blocked); err == nil {
		t.Fatal("a pre-reserved peer passed the dispatch gate inside the interval")
	}
	noSend := &journalResponseWriter{dispatched: true, notSent: true}
	assertSpacing := func() {
		t.Helper()
		if slot, wait, problem := p.reserve(submission{model: modelID}, "a", nil); slot != nil || problem != poolCooling || wait != time.Second {
			t.Fatalf("lost peer spacing: slot=%v wait=%s problem=%v", slot, wait, problem)
		}
	}
	p.release(blocked, noSend)
	assertSpacing()
	now = now.Add(time.Second)
	second := reservePinned(t, p)
	if err := p.startAccount(second); err != nil {
		t.Fatal(err)
	}
	p.release(first, noSend)
	assertSpacing()
	p.release(second, noSend)
	// The last reservation proved no send too, so no extra interval applies.
	p.release(reservePinned(t, p), &journalResponseWriter{})
}

func TestPoolSameAccountCooldownRecheckedAtDispatch(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	p := sameAccountPool(t, 2, 2, 0, func() time.Time { return now })
	first, second := reservePinned(t, p), reservePinned(t, p)
	if err := p.startAccount(first); err != nil {
		t.Fatal(err)
	}
	p.release(first, &journalResponseWriter{dispatched: true, errorCode: "browser_login_required"})
	if err, ok := p.startAccount(second).(*poolDispatchWait); !ok || err.wait != time.Minute {
		t.Fatalf("reserved peer missed login cooldown: %v", err)
	}
	p.release(second, &journalResponseWriter{dispatched: true, notSent: true})
	now = now.Add(time.Minute)
	p.release(reservePinned(t, p), &journalResponseWriter{})
}

func TestPoolConcurrentStatusAndSelection(t *testing.T) {
	p := sameAccountPool(t, 2, 2, 0, time.Now)
	g := p.accounts[0].gateway
	done := make(chan struct{})
	go func() {
		defer close(done)
		for range 64 {
			g.stateMu.Lock()
			g.errorReplies = 0
			g.lastSendStart = g.now()
			g.receipts = nil
			g.stateMu.Unlock()
			p.status(httptest.NewRecorder(), nil)
			p.modelUnion()
		}
	}()
	for range 64 {
		slot := reservePinned(t, p)
		if err := p.startAccount(slot); err != nil {
			t.Fatal(err)
		}
		p.release(slot, &journalResponseWriter{dispatched: true, observed: true})
	}
	<-done
}
