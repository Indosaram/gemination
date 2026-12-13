package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

type fixturePool struct {
	testGateway
	pool     *gatewayPool
	second   testGateway
	config   poolConfig
	settings gatewaySettings
}

func startFixturePool(t *testing.T, first, second driverPlan, concurrency int) fixturePool {
	t.Helper()
	base := startTestGateway(t, first)
	dir := filepath.Dir(base.scriptPath)
	secondPath := filepath.Join(dir, "second.json")
	secondGateway := testGateway{scriptPath: secondPath}
	secondGateway.replan(t, second)
	config := poolConfig{id: "fixture-pool", maxConcurrentPerEgress: concurrency}
	for _, binding := range []struct{ id, account, profile, script string }{
		{"a", testAccount, testProfile, base.scriptPath},
		{"b", otherAccount, otherProfile, secondPath},
	} {
		values := map[string]string{"GEMINATION_GOOGLE_ACCOUNT": binding.account,
			"GEMINATION_ASIDE_PROFILE": binding.profile, "GEMINATION_ASIDE_BIN": filepath.Join(dir, "aside")}
		driver, err := driverFromValues(os.Getenv("GEMINATION_DRIVER_BUN"), binding.script, values)
		if err != nil {
			t.Fatal(err)
		}
		driver.env = append(driver.env, "GORACE=atexit_sleep_ms=0")
		driver.stateScope = bindingStateScope(driver.accountLock, func(key string) string { return values[key] }, driver.egress)
		config.accounts = append(config.accounts, poolAccountConfig{id: binding.id, driver: driver})
	}
	settings, err := gatewaySettingsFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	pool := newGatewayPool(testAPIKey, config, settings, time.Now)
	server := httptest.NewServer(pool.handler())
	server.Client().Timeout = 10 * time.Second
	t.Cleanup(server.Close)
	base.server, secondGateway.server = server, server
	return fixturePool{testGateway: base, pool: pool, second: secondGateway, config: config, settings: settings}
}

func (p fixturePool) send(t *testing.T, key, pin, body string) (*http.Response, []byte) {
	t.Helper()
	request := p.makeRequest(t, httpRequest{method: http.MethodPost, path: chatPath, key: testAPIKey, body: body})
	if key != "" {
		request.Header.Set(idempotencyHeader, key)
	}
	if pin != "" {
		request.Header.Set(poolAccountHeader, pin)
	}
	response, err := p.server.Client().Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	data, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	return response, data
}

func TestPoolRoundRobinAndPrivateStatus(t *testing.T) {
	p := startFixturePool(t, driverPlan{Reply: "first"}, driverPlan{Reply: "second"}, 1)
	for _, id := range []string{"a", "b", "a"} {
		response, body := p.chat(t, validChat)
		if response.StatusCode != http.StatusOK || response.Header.Get(poolAccountHeader) != id {
			t.Fatalf("account %s: %d %s %v", id, response.StatusCode, body, response.Header)
		}
	}
	if p.allowResend(t) != "false\nfalse\n" || p.second.allowResend(t) != "false\n" {
		t.Fatal("unkeyed pool allowed browser resend")
	}
	response, body := p.request(t, httpRequest{method: "GET", path: "/v1/pool", key: testAPIKey})
	if response.StatusCode != http.StatusOK || !bytes.Contains(body, []byte("\"state\":\"ready\"")) || !bytes.Contains(body, []byte("\"last_outcome\":\"completed\"")) {
		t.Fatalf("pool status: %d %s", response.StatusCode, body)
	}
	for _, secret := range []string{testAccount, otherAccount, testAPIKey, filepath.Dir(p.scriptPath)} {
		if bytes.Contains(body, []byte(secret)) {
			t.Fatalf("status leaked private binding: %s", body)
		}
	}
	response, body = p.request(t, httpRequest{method: "GET", path: "/v1/pool"})
	if response.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated status = %d %s", response.StatusCode, body)
	}
	response, body = p.request(t, httpRequest{method: "GET", path: "/v1/capabilities", key: testAPIKey})
	if response.StatusCode != http.StatusOK || !bytes.Contains(body, []byte("\"backend\":\"browser\"")) || !bytes.Contains(body, []byte("\"pooling\"")) {
		t.Fatalf("capabilities = %d %s", response.StatusCode, body)
	}
}

func TestPoolFailoverOnlyForProvenNoSend(t *testing.T) {
	for _, exit := range []int{driverLaunchExit, driverProfileExit, driverModelMismatchExit} {
		t.Run(fmt.Sprint(exit), func(t *testing.T) {
			p := startFixturePool(t, driverPlan{ExitCode: exit}, driverPlan{Reply: "second"}, 1)
			response, body := p.send(t, "failover-key", "", validChat)
			if response.StatusCode != http.StatusOK || response.Header.Get(poolAccountHeader) != "b" || p.runs(t) != 1 || p.second.runs(t) != 1 {
				t.Fatalf("failover = %d %s, runs %d/%d", response.StatusCode, body, p.runs(t), p.second.runs(t))
			}
			response, replay := p.send(t, "failover-key", "", validChat)
			if response.Header.Get("X-Gemination-Idempotency") != "replayed" || !bytes.Equal(body, replay) || p.second.runs(t) != 1 {
				t.Fatalf("failover replay changed: %d %s", response.StatusCode, replay)
			}
		})
	}
}

func TestPoolUnknownDispatchNeverMovesToAnotherAccount(t *testing.T) {
	for _, plan := range []driverPlan{{ExitCode: driverTimeoutExit}, {ExitCode: driverLoginExit}, {ExitCode: driverConversationMismatchExit},
		{ExitCode: 1}, {RawReply: "not json"}, {ExitCode: driverSorryExit}} {
		t.Run(fmt.Sprintf("exit-%d-raw-%s", plan.ExitCode, plan.RawReply), func(t *testing.T) {
			p := startFixturePool(t, plan, driverPlan{Reply: "must not send"}, 1)
			response, body := p.send(t, "unknown-key", "", validChat)
			if response.StatusCode < 400 || p.runs(t) != 1 || p.second.runs(t) != 0 || response.Header.Get("X-Gemination-Idempotency") != "unknown" {
				t.Fatalf("uncertain dispatch moved: %d %s runs=%d/%d", response.StatusCode, body, p.runs(t), p.second.runs(t))
			}
			response, body = p.send(t, "unknown-key", "", validChat)
			assertAPIError(t, response, body, http.StatusConflict, "idempotency_outcome_unknown")
			if p.runs(t) != 1 || p.second.runs(t) != 0 {
				t.Fatal("uncertain key was dispatched again")
			}
		})
	}
}

func TestPoolObservedErrorDoesNotFailover(t *testing.T) {
	p := startFixturePool(t, driverPlan{Reply: "I encountered an error doing what you asked. Could you try again?"}, driverPlan{Reply: "must not send"}, 1)
	response, body := p.send(t, "observed-key", "", validChat)
	assertAPIError(t, response, body, http.StatusBadGateway, "gemini_error_reply")
	if p.second.runs(t) != 0 || response.Header.Get("X-Gemination-Idempotency") != "recorded" {
		t.Fatal("observed failed generation was rerouted")
	}
	response, replay := p.send(t, "observed-key", "", validChat)
	if !bytes.Equal(body, replay) || response.Header.Get("X-Gemination-Idempotency") != "replayed" || p.runs(t) != 1 {
		t.Fatal("observed error did not replay exactly")
	}
}

// A member whose turn Gemini ended with an error sentence waits before its
// next send, so a new turn goes to another member.
func TestPoolStepsAroundAMemberThatAnsweredWithAGeminiErrorSentence(t *testing.T) {
	// The member is skipped only while its retry delay runs.
	t.Setenv(errorReplyRetryDelayEnv, "1m")
	t.Setenv(minSendIntervalEnv, "0s")
	for _, sentence := range geminiErrorSentences {
		t.Run(sentence, func(t *testing.T) {
			p := startFixturePool(t, driverPlan{Reply: sentence}, driverPlan{Reply: "available"}, 1)
			response, body := p.send(t, "error-sentence", "", validChat)
			assertAPIError(t, response, body, http.StatusBadGateway, "gemini_error_reply")
			assertRetryHeaders(t, response, "", "false")
			if response.Header.Get(poolAccountHeader) != "a" || p.second.runs(t) != 0 {
				t.Fatal("the error sentence was rerouted")
			}
			p.pool.mu.Lock()
			p.pool.next = 0
			p.pool.mu.Unlock()
			response, body = p.send(t, "deliberately-new-turn", "", validChat)
			if response.StatusCode != http.StatusOK || response.Header.Get(poolAccountHeader) != "b" || p.runs(t) != 1 {
				t.Fatalf("the member that answered an error sentence was selected again: %d %s", response.StatusCode, body)
			}
			response, body = p.request(t, httpRequest{method: "GET", path: "/v1/pool", key: testAPIKey})
			if response.StatusCode != http.StatusOK || !bytes.Contains(body, []byte(`"last_error_code":"gemini_error_reply"`)) {
				t.Fatalf("pool status lost the error reply: %d %s", response.StatusCode, body)
			}
		})
	}
}

func TestPoolReplaySurvivesMemberRemovalAndPinIsFingerprint(t *testing.T) {
	p := startFixturePool(t, driverPlan{Reply: boundCall("read", "{\"path\":\"x.txt\"}")}, driverPlan{Reply: "must not send"}, 1)
	body := toolChat(fileToolDefinitions, "Read x.txt.")
	response, original := p.send(t, "removed-member", "a", body)
	readCompletion(t, response, original)
	p.config.accounts = p.config.accounts[1:]
	restarted := newGatewayPool(testAPIKey, p.config, p.settings, time.Now)
	server := httptest.NewServer(restarted.handler())
	defer server.Close()
	p.testGateway.server = server
	response, replay := p.send(t, "removed-member", "a", body)
	if response.StatusCode != http.StatusOK || !bytes.Equal(original, replay) || response.Header.Get(poolAccountHeader) != "a" || p.second.runs(t) != 0 {
		t.Fatalf("removed member replay = %d %s", response.StatusCode, replay)
	}
	response, conflict := p.send(t, "removed-member", "b", body)
	assertAPIError(t, response, conflict, http.StatusConflict, "idempotency_key_conflict")
	response, missing := p.send(t, "fresh-key", "a", body)
	assertAPIError(t, response, missing, http.StatusNotFound, "pool_account_not_found")
}

func TestPoolPinHeaderValidationPrecedesDispatch(t *testing.T) {
	p := startFixturePool(t, driverPlan{Reply: "one"}, driverPlan{Reply: "two"}, 1)
	for _, pins := range [][]string{{"a", "b"}, {"a,b"}, {""}, {"../../bad"}} {
		request := p.makeRequest(t, httpRequest{method: "POST", path: chatPath, key: testAPIKey, body: validChat})
		request.Header[poolAccountHeader] = pins
		response, err := p.server.Client().Do(request)
		if err != nil {
			t.Fatal(err)
		}
		response.Body.Close()
		if response.StatusCode != http.StatusBadRequest {
			t.Fatalf("pins %v: status %d", pins, response.StatusCode)
		}
	}
	p.assertNoDriver(t)
	p.second.assertNoDriver(t)
}

func TestPoolReceiptAffinityAndFullHistoryFallback(t *testing.T) {
	for _, pin := range []string{"", "b"} {
		t.Run("pin-"+pin, func(t *testing.T) {
			p := startFixturePool(t, receiptPlan(1, boundCall("read", "{\"path\":\"x.txt\"}")), driverPlan{Reply: "done"}, 1)
			history := []requestMessage{{Role: "user", Content: "Earlier user task"}}
			response, body := p.sendChat(t, receiptChat(history))
			issued := issuedCalls(t, response, body, 1)
			history = append(history, issued, requestMessage{Role: "tool", ToolCallID: issued.ToolCalls[0].ID, Content: "file content"})
			p.replan(t, receiptPlan(2, "done"))
			next, _ := json.Marshal(receiptChat(history))
			response, body = p.send(t, "", pin, string(next))
			readCompletion(t, response, body)
			if pin == "" {
				if response.Header.Get(poolAccountHeader) != "a" || p.continuation(t) == nil || p.second.runs(t) != 0 || strings.Contains(p.prompt(t), "Earlier user task") {
					t.Fatal("receipt affinity did not preserve the native continuation")
				}
			} else if p.second.continuation(t) != nil || !strings.Contains(p.second.prompt(t), "Earlier user task") {
				t.Fatal("account movement reused native delta instead of full public history")
			}
		})
	}
}

func TestPoolRoutesOnlyAccountsAdvertisingRequestedModel(t *testing.T) {
	p := startFixturePool(t, driverPlan{Reply: "must not send"}, driverPlan{Reply: "pro answer"}, 1)
	p.pool.accounts[1].gateway.rememberWebModels([]webMode{{ID: "pro-mode", Label: "Pro"}})
	response, body := p.chat(t, chatWith("gemini-web-pro", false))
	if response.StatusCode != http.StatusOK || response.Header.Get(poolAccountHeader) != "b" || p.runs(t) != 0 || p.second.runs(t) != 1 {
		t.Fatalf("model routing = %d %s", response.StatusCode, body)
	}
	response, body = p.request(t, httpRequest{method: "GET", path: "/v1/models", key: testAPIKey})
	if response.StatusCode != http.StatusOK || !bytes.Contains(body, []byte("gemini-web-pro")) {
		t.Fatalf("model union = %d %s", response.StatusCode, body)
	}
}

type poolHTTPResult struct {
	response *http.Response
	body     []byte
	err      error
}

func asyncPoolRequest(client *http.Client, request *http.Request) <-chan poolHTTPResult {
	done := make(chan poolHTTPResult, 1)
	go func() {
		response, err := client.Do(request)
		if err != nil {
			done <- poolHTTPResult{err: err}
			return
		}
		body, err := io.ReadAll(response.Body)
		response.Body.Close()
		done <- poolHTTPResult{response: response, body: body, err: err}
	}()
	return done
}

func TestPoolParallelKeysAndEgressCapacity(t *testing.T) {
	for _, capacity := range []int{1, 2} {
		t.Run(fmt.Sprint(capacity), func(t *testing.T) {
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
			p := startFixturePool(t, driverPlan{Reply: "first", GateURL: gate.URL}, driverPlan{Reply: "second", GateURL: gate.URL}, capacity)
			first := p.makeRequest(t, httpRequest{method: "POST", path: chatPath, key: testAPIKey, body: validChat})
			first.Header.Set(idempotencyHeader, "parallel-one")
			done := asyncPoolRequest(p.server.Client(), first)
			select {
			case <-started:
			case <-time.After(5 * time.Second):
				t.Fatal("first driver never started")
			}
			response, body := p.send(t, "parallel-one", "", validChat)
			assertAPIError(t, response, body, http.StatusConflict, "idempotency_in_progress")
			second := p.makeRequest(t, httpRequest{method: "POST", path: chatPath, key: testAPIKey, body: validChat})
			second.Header.Set(idempotencyHeader, differentPoolStripe(p.pool.control.requests, "parallel-one"))
			other := asyncPoolRequest(p.server.Client(), second)
			if capacity == 1 {
				result := <-other
				if result.err != nil || result.response.StatusCode != http.StatusServiceUnavailable || result.response.Header.Get("Retry-After") == "" || p.second.runs(t) != 0 {
					t.Fatalf("same egress over capacity: %+v", result)
				}
			} else {
				select {
				case <-started:
				case result := <-other:
					t.Fatalf("second key failed before parallel dispatch: %+v", result)
				case <-time.After(5 * time.Second):
					t.Fatal("independent keyed requests were serialized")
				}
			}
			releaseGate()
			if result := <-done; result.err != nil || result.response.StatusCode != http.StatusOK {
				t.Fatalf("first response: %+v", result)
			}
			if capacity == 2 {
				if result := <-other; result.err != nil || result.response.StatusCode != http.StatusOK {
					t.Fatalf("second response: %+v", result)
				}
			}
		})
	}
}

func differentPoolStripe(journal requestJournal, key string) string {
	for i := 0; ; i++ {
		candidate := fmt.Sprintf("parallel-other-%d", i)
		// Different HMAC prefixes modulo the stripe count select distinct leases.
		a, b := journal.recordName(key), journal.recordName(candidate)
		var av, bv int
		fmt.Sscanf(a[:4], "%x", &av)
		fmt.Sscanf(b[:4], "%x", &bv)
		if av%journalStripes != bv%journalStripes {
			return candidate
		}
	}
}
