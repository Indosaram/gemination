package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

func TestAccountWriteTimeoutCoversQueuedSubmissions(t *testing.T) {
	s := gatewaySettings{browserTimeout: 2 * time.Minute, traffic: trafficPolicy{minInterval: 20 * time.Second, retryDelay: 15 * time.Second}}
	single := s.browserTimeout + driverGracePeriod + 35*time.Second
	if s.writeTimeout() != single {
		t.Fatal("legacy HTTP budget changed")
	}
	s.maxConcurrentPerAccount = 3
	if s.writeTimeout() != 3*single || s.browserTimeout != 2*time.Minute {
		t.Fatal("queued submissions lost their browser budget")
	}
	s.traffic.retryDelay = time.Duration(1<<63 - 1)
	if s.writeTimeout() <= 0 {
		t.Fatal("HTTP write deadline overflowed")
	}
}

func TestAccountConcurrencyBounds(t *testing.T) {
	for _, value := range []string{"", "1", "2", "3", "0", "-1", "4", "1.5", "invalid", "99999999999999"} {
		t.Setenv(accountConcurrencyEnv, value)
		settings, err := gatewaySettingsFromEnv()
		want := map[string]int{"": 1, "1": 1, "2": 2, "3": 3}[value]
		if want == 0 {
			if err == nil || !strings.Contains(err.Error(), accountConcurrencyEnv) {
				t.Fatalf("accepted invalid concurrency %q: %v", value, err)
			}
		} else if err != nil || settings.maxConcurrentPerAccount != want {
			t.Fatalf("concurrency %q: got %d, %v", value, settings.maxConcurrentPerAccount, err)
		}
	}
}

func parallelHTTP(ctx context.Context, h http.Handler, key, prompt string) *httptest.ResponseRecorder {
	body := fmt.Sprintf(`{"model":"gemini-web","messages":[{"role":"user","content":%q}]}`, prompt)
	req := httptest.NewRequest(http.MethodPost, chatPath, strings.NewReader(body)).WithContext(ctx)
	req.Header.Set("Authorization", "Bearer "+testAPIKey)
	req.Header.Set("Content-Type", "application/json")
	if key != "" {
		req.Header.Set(idempotencyHeader, key)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	return w
}

func awaitParallelState(t *testing.T, ctx context.Context, ready func() bool) {
	t.Helper()
	for !ready() {
		select {
		case <-ctx.Done():
			t.Fatal("timed out waiting for overlapping submissions")
		case <-time.After(2 * time.Millisecond):
		}
	}
}

func TestAccountParallelHTTP(t *testing.T) {
	d := parallelFixtureDriver(t, "pair")
	t.Setenv(accountConcurrencyEnv, "2")
	settings, err := gatewaySettingsFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	settings.traffic.minInterval = 80 * time.Millisecond
	g := newGateway(testAPIKey, d, settings, time.Now)
	h := g.handler()
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	// The driver cannot finish A until it has received B on the same process.
	first := make(chan *httptest.ResponseRecorder, 1)
	go func() { first <- parallelHTTP(ctx, h, "alpha", "first-private") }()
	var sent time.Time
	awaitParallelState(t, ctx, func() bool {
		g.stateMu.Lock()
		defer g.stateMu.Unlock()
		sent = g.lastSendStart
		return !sent.IsZero()
	})
	if lease, err := d.acquireAccount(); !errors.Is(err, errDriverBusy) {
		if lease != nil {
			lease.Close()
		}
		t.Fatal("another process could claim a live profile")
	}
	duplicate := parallelHTTP(ctx, h, "alpha", "first-private")
	if duplicate.Code != 409 || !strings.Contains(duplicate.Body.String(), "idempotency_in_progress") {
		t.Fatalf("duplicate dispatch: %d %s", duplicate.Code, duplicate.Body)
	}
	// Use a blocked submission to inspect the cap deterministically, without
	// depending on scheduler timing or holding a browser callback open.
	release := g.lockSubmission(httptest.NewRequest("GET", "/", nil).WithContext(ctx))
	if release == nil {
		t.Fatal("picker wasn't released on the first send")
	}
	defer release()
	second := make(chan *httptest.ResponseRecorder, 1)
	go func() { second <- parallelHTTP(ctx, h, "bravo", "second-private") }()
	awaitParallelState(t, ctx, func() bool { return len(g.active) == 2 })
	excess := parallelHTTP(ctx, h, "", "third-private")
	if excess.Code != 429 || !strings.Contains(excess.Body.String(), "browser_busy") || excess.Header().Get("X-Should-Retry") != "false" {
		t.Fatalf("overflow: %d %s", excess.Code, excess.Body)
	}
	release()
	a, b := <-first, <-second
	if time.Since(sent) < settings.traffic.minInterval {
		t.Fatal("send interval was not respected")
	}
	if a.Code != 200 || b.Code != 200 || !strings.Contains(a.Body.String(), "first-private") || strings.Contains(a.Body.String(), "second-private") || !strings.Contains(b.Body.String(), "second-private") || strings.Contains(b.Body.String(), "first-private") {
		t.Fatalf("misrouted responses: %d %s and %d %s", a.Code, a.Body, b.Code, b.Body)
	}
	runs, _ := os.ReadFile(d.scriptPath + ".runs")
	sends, _ := os.ReadFile(d.scriptPath + ".sent")
	if string(runs) != "run\n" || string(sends) != "sent\nsent\n" {
		t.Fatalf("runs %q, sends %q", runs, sends)
	}
	lease, err := d.acquireAccount()
	if err != nil {
		t.Fatal("profile lease leaked", err)
	}
	lease.Close()
	// Replay is stable after a restart and after selecting the legacy path.
	for _, n := range []int{2, 1} {
		settings.maxConcurrentPerAccount = n
		restored := newGateway(testAPIKey, d, settings, time.Now)
		replay := parallelHTTP(ctx, restored.handler(), "alpha", "first-private")
		if replay.Header().Get("X-Gemination-Idempotency") != "replayed" || !bytes.Equal(a.Body.Bytes(), replay.Body.Bytes()) {
			t.Fatalf("replay lost for cap %d: %d %s", n, replay.Code, replay.Body)
		}
	}
}

// The pair driver answers in reverse order. Both observed failures count,
// even when the same account has two tabs waiting on Gemini at once.
func TestParallelGeminiErrorRepliesShareAccountCooldown(t *testing.T) {
	d := parallelFixtureDriver(t, "pair")
	t.Setenv(accountConcurrencyEnv, "2")
	t.Setenv(errorReplyLimitEnv, "2")
	t.Setenv(errorReplyCooldownEnv, "15m")
	t.Setenv(minSendIntervalEnv, "0s")
	settings, err := gatewaySettingsFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	g := newGateway(testAPIKey, d, settings, newTestClock().now)
	h := g.handler()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	first := make(chan *httptest.ResponseRecorder, 1)
	go func() { first <- parallelHTTP(ctx, h, "", geminiErrorSentences[2]) }()
	awaitParallelState(t, ctx, func() bool {
		g.stateMu.Lock()
		defer g.stateMu.Unlock()
		return !g.lastSendStart.IsZero()
	})
	decline := parallelHTTP(ctx, h, "", geminiErrorSentences[3])
	for _, w := range []*httptest.ResponseRecorder{decline, <-first} {
		assertAPIError(t, w.Result(), w.Body.Bytes(), http.StatusBadGateway, "gemini_error_reply")
	}
	assertRetryHeaders(t, decline.Result(), "", "false")
	blocked := parallelHTTP(ctx, h, "", "new turn")
	assertAPIError(t, blocked.Result(), blocked.Body.Bytes(), http.StatusTooManyRequests, "gemini_error_cooldown")
	assertRetryHeaders(t, blocked.Result(), "900", "false")
}

func TestAccountParallelCanceledWaiter(t *testing.T) {
	d := parallelFixtureDriver(t, "pair")
	settings, err := gatewaySettingsFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	settings.maxConcurrentPerAccount = 3
	g := newGateway(testAPIKey, d, settings, time.Now)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	release := g.lockSubmission(httptest.NewRequest("GET", "/", nil).WithContext(ctx))
	defer release()
	waiter, stop := context.WithCancel(ctx)
	defer stop()
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- parallelHTTP(waiter, g.handler(), "", "canceled") }()
	awaitParallelState(t, ctx, func() bool { return len(g.active) == 1 })
	stop()
	select {
	case w := <-done:
		if w.Code != 503 || !strings.Contains(w.Body.String(), "browser_canceled") {
			t.Fatalf("canceled request returned %d %s", w.Code, w.Body)
		}
	case <-ctx.Done():
		t.Fatal("canceled waiter did not return")
	}
	if len(g.active) != 0 {
		t.Fatal("slot leaked")
	}
	if _, err := os.Stat(d.scriptPath + ".runs"); !os.IsNotExist(err) {
		t.Fatal("canceled waiter launched a browser")
	}
}

func TestAccountParallelRechecksJournal(t *testing.T) {
	d := parallelFixtureDriver(t, "pair")
	settings, err := gatewaySettingsFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	settings.maxConcurrentPerAccount = 2
	g := newGateway(testAPIKey, d, settings, time.Now)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	release := g.lockSubmission(httptest.NewRequest("GET", "/", nil).WithContext(ctx))
	defer release()
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- parallelHTTP(ctx, g.handler(), "same", "waiting") }()
	awaitParallelState(t, ctx, func() bool { return len(g.active) == 1 })
	// A one-slot process can write while a parallel request waits for the picker.
	settings.maxConcurrentPerAccount = 1
	single := newGateway(testAPIKey, d, settings, time.Now)
	j := single.requests
	lease, err := j.acquireRequest("same")
	if err != nil {
		t.Fatal(err)
	}
	name := j.recordName("same")
	record := requestRecord{Version: 1, Started: time.Now().Unix(), Fingerprint: strings.Repeat("b", 64)}
	err = j.save(name, record)
	lease.Close()
	if err != nil {
		t.Fatal(err)
	}
	release()
	result := <-done
	if result.Code != 503 || !strings.Contains(result.Body.String(), "idempotency_store_unavailable") {
		t.Fatalf("dispatch overwrote a competing marker: %d %s", result.Code, result.Body)
	}
	current, err := j.load(name)
	if err != nil || current == nil || current.Fingerprint != record.Fingerprint {
		t.Fatal("competing marker was replaced", err)
	}
	if _, err := os.Stat(d.scriptPath + ".runs"); !os.IsNotExist(err) {
		t.Fatal("duplicate was sent")
	}
	if g.requests.maxStoreBytes() != maxIdempotencyStoreBytes {
		t.Fatal("account journal exceeded its storage contract")
	}
}

func TestAccountParallelCooldownDuringPreparation(t *testing.T) {
	d := parallelFixtureDriver(t, "pair")
	settings, err := gatewaySettingsFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	settings.maxConcurrentPerAccount = 2
	g := newGateway(testAPIKey, d, settings, time.Now)
	r := httptest.NewRequest(http.MethodPost, chatPath, strings.NewReader(`{"model":"gemini-web","messages":[{"role":"user","content":"never send"}]}`))
	w := &journalResponseWriter{headers: make(http.Header), prepare: func() error {
		g.stateMu.Lock()
		g.errorCooldownUntil = time.Now().Add(time.Minute)
		g.stateMu.Unlock()
		return nil
	}}
	g.complete(w, r)
	if w.status != 429 || !w.notSent || w.errorCode != "gemini_error_cooldown" {
		t.Fatalf("late cooldown ignored: %d %s", w.status, w.body.String())
	}
	if _, err := os.Stat(d.scriptPath + ".runs"); !os.IsNotExist(err) {
		t.Fatal("browser launched during cooldown")
	}
}
