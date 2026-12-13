package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/remorser58/gemination/providers/gemini-web2api-go/browser/internal/app"
)

const validChat = `{"model":"gemini-web","messages":[{"role":"user","content":"What is next?"}]}`

func TestHealthAndAuthenticatedModelDiscovery(t *testing.T) {
	t.Setenv("GEMINATION_CONTEXT_WINDOW", "")
	t.Setenv("GEMINATION_MAX_OUTPUT_TOKENS", "")
	g := startTestGateway(t, driverPlan{})
	health, _ := g.request(t, httpRequest{method: http.MethodGet, path: "/"})
	if health.StatusCode != http.StatusOK {
		t.Fatalf("health status = %d", health.StatusCode)
	}
	unauthorized, denied := g.request(t, httpRequest{method: http.MethodGet, path: "/v1/models"})
	if unauthorized.Header.Get("WWW-Authenticate") != "Bearer" {
		t.Fatal("missing Bearer challenge")
	}
	assertAPIError(t, unauthorized, denied, http.StatusUnauthorized, "invalid_api_key")

	response, body := g.request(t, httpRequest{method: http.MethodGet, path: "/v1/models", key: testAPIKey})
	if response.StatusCode != http.StatusOK {
		t.Fatalf("model list status = %d", response.StatusCode)
	}
	var list struct {
		Object string `json:"object"`
		Data   []struct {
			ID               string   `json:"id"`
			Context          int64    `json:"max_model_len"`
			Output           int64    `json:"max_output_tokens"`
			Reasoning        *bool    `json:"reasoning"`
			InputModalities  []string `json:"input_modalities"`
			OutputModalities []string `json:"output_modalities"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &list); err != nil || list.Object != "list" || len(list.Data) != 1 {
		t.Fatalf("model list = %s, error = %v", body, err)
	}
	model := list.Data[0]
	if model.ID != "gemini-web" || model.Context != 163840 || model.Output != 16384 || model.Reasoning == nil || *model.Reasoning ||
		strings.Join(model.InputModalities, ",") != "text" || strings.Join(model.OutputModalities, ",") != "text" {
		t.Fatalf("model metadata = %+v", model)
	}
	g.assertNoDriver(t)
}

func TestChatRequiresBearerAndReturnsText(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: "One answer.\nSecond line."})
	for _, key := range []string{"", "invalid"} {
		response, body := g.request(t, httpRequest{method: http.MethodPost, path: chatPath, key: key, body: validChat})
		assertAPIError(t, response, body, http.StatusUnauthorized, "invalid_api_key")
	}
	g.assertNoDriver(t)

	input := `{"model":"gemini-web","messages":[{"role":"user","content":"A fixture question"}],"temperature":0.3,"top_p":0.95,"max_completion_tokens":512,"store":false}`
	response, body := g.chat(t, input)
	choice := readCompletion(t, response, body)
	if choice.Message.Content == nil || *choice.Message.Content != "One answer.\nSecond line." ||
		choice.Message.Role != "assistant" || choice.FinishReason != "stop" || len(choice.Message.ToolCalls) != 0 {
		t.Fatalf("text completion = %+v", choice)
	}
	if actual := g.prompt(t); actual != "A fixture question" {
		t.Fatalf("driver prompt = %q", actual)
	}
}

// Gemini Web shows these sentences in place of an answer when it fails a turn.
// Signed-in accounts whose turns failed answered a one-word prompt with the
// last two.
var geminiErrorSentences = []string{
	"I encountered an error doing what you asked. Could you try again?",
	"Sorry, something went wrong. Please try your request again.",
	"I seem to be encountering an error. Can I try something else for you?",
	"I'm having a hard time fulfilling your request. Can I help you with something else instead?",
}

func TestGeminiErrorSentenceIsAnUpstreamError(t *testing.T) {
	for _, sentence := range geminiErrorSentences {
		for _, input := range []string{validChat, strings.TrimSuffix(validChat, "}") + `,"stream":true}`} {
			g := startTestGateway(t, driverPlan{Reply: sentence + "\n"})
			response, body := g.chat(t, input)
			assertAPIError(t, response, body, http.StatusBadGateway, "gemini_error_reply")
			if response.Header.Get("Content-Type") != "application/json" || !strings.Contains(string(body), `"type":"upstream_error"`) {
				t.Fatalf("error reply response = %q", body)
			}
		}
	}

	// Only a reply that is wholly one sentence is an error: an answer that
	// goes on after it or quotes it is an answer.
	type answer struct {
		name, reply, tools string
		calls              int
	}
	var tests []answer
	for _, sentence := range geminiErrorSentences {
		tests = append(tests,
			answer{"longer reply: " + sentence, sentence + " Here is the answer anyway.", "", 0},
			answer{"answer on the next line: " + sentence, sentence + "\n\nOK", "", 0},
			answer{"quoted sentence: " + sentence, "Gemini sometimes says \"" + sentence + "\"", "", 0})
	}
	tests = append(tests, answer{"sentence with a tool call", geminiErrorSentences[0] + "\n\n" + boundCall("lookup", `{"query":"rain"}`), lookupDefinition, 1})
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			g := startTestGateway(t, driverPlan{Reply: test.reply})
			input := validChat
			if test.tools != "" {
				input = toolChat(test.tools, "Use the lookup tool.")
			}
			response, body := g.chat(t, input)
			choice := readCompletion(t, response, body)
			if len(choice.Message.ToolCalls) != test.calls || choice.Message.Content == nil {
				t.Fatalf("completion = %+v", choice)
			}
			if test.calls == 0 && *choice.Message.Content != test.reply ||
				test.calls == 1 && *choice.Message.Content != geminiErrorSentences[0] {
				t.Fatalf("content = %q", *choice.Message.Content)
			}
		})
	}
}

func TestRequiredToolsDoNotHideGeminiErrorReplies(t *testing.T) {
	tests := []struct {
		name, choice, sentence string
	}{
		{"required", `"required"`, geminiErrorSentences[0]},
		{"named", `{"type":"function","function":{"name":"lookup"}}`, geminiErrorSentences[1]},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			t.Setenv(errorReplyRetryDelayEnv, "0s")
			clock := newTestClock()
			g := launchTestGateway(t, driverPlan{Reply: test.sentence + "\n"}, clock.now)
			input := strings.TrimSuffix(toolChat(lookupDefinition, "Use the lookup tool."), "}") + `,"tool_choice":` + test.choice + `}`

			response, body := g.chat(t, input)
			assertAPIError(t, response, body, http.StatusBadGateway, "gemini_error_reply")
			assertRetryHeaders(t, response, "", "")
			response, body = g.chat(t, input)
			assertAPIError(t, response, body, http.StatusBadGateway, "gemini_error_reply")
			assertRetryHeaders(t, response, "", "false")
			response, body = g.chat(t, input)
			assertAPIError(t, response, body, http.StatusTooManyRequests, "gemini_error_cooldown")
			assertRetryHeaders(t, response, "900", "false")
			if runs := g.runs(t); runs != 2 {
				t.Fatalf("3 requests ran the driver %d times, want 2", runs)
			}
		})
	}
}

func TestChatSendsTheSamePromptAgainAfterAGeminiErrorSentence(t *testing.T) {
	clock := newTestClock()
	g := launchTestGateway(t, driverPlan{Reply: geminiErrorSentences[1]}, clock.now)
	response, body := g.chat(t, validChat)
	assertAPIError(t, response, body, http.StatusBadGateway, "gemini_error_reply")

	g.replan(t, driverPlan{Reply: "Recovered answer."})
	if err := os.Remove(g.scriptPath + ".started"); err != nil {
		t.Fatal(err)
	}
	clock.advance(15 * time.Second)
	response, body = g.chat(t, validChat)
	choice := readCompletion(t, response, body)
	if choice.Message.Content == nil || *choice.Message.Content != "Recovered answer." || choice.FinishReason != "stop" {
		t.Fatalf("retry completion = %+v", choice)
	}
	if _, err := os.Stat(g.scriptPath + ".started"); err != nil {
		t.Fatalf("retry did not reach the driver: %v", err)
	}
	if prompt := g.prompt(t); prompt != "What is next?" {
		t.Fatalf("retry prompt = %q", prompt)
	}
	// The request sent again after the error turn may not be resent in a new chat.
	if resends := g.allowResend(t); resends != "true\nfalse\n" {
		t.Fatalf("allowResend per run = %q, want true then false", resends)
	}
}

func TestAPromptTheDriverResentIsNotSentAgainAfterAGeminiErrorSentence(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: geminiErrorSentences[0], Sends: 2})
	response, body := g.chat(t, validChat)
	assertAPIError(t, response, body, http.StatusBadGateway, "gemini_error_reply")
	assertRetryHeaders(t, response, "", "false")
}

// Gemini also declines some requests with its "hard time" sentence, so the
// client is never invited to send that request again; the other sentences
// still are.
func TestADeclineSentenceIsNotSentAgain(t *testing.T) {
	// A first error turn below the limit is the one that may invite a resend.
	t.Setenv(errorReplyLimitEnv, "2")
	t.Setenv(errorReplyRetryDelayEnv, "0s")
	t.Setenv(errorReplyCooldownEnv, "15m")
	t.Setenv(minSendIntervalEnv, "0s")
	for _, test := range []struct{ sentence, shouldRetry string }{
		{geminiErrorSentences[2], ""},
		{geminiErrorSentences[3], "false"},
	} {
		g := startTestGateway(t, driverPlan{Reply: test.sentence})
		response, body := g.chat(t, validChat)
		assertAPIError(t, response, body, http.StatusBadGateway, "gemini_error_reply")
		assertRetryHeaders(t, response, "", test.shouldRetry)
	}

	// The decline still counts as an error turn: a second one in a row starts
	// the cooldown.
	g := launchTestGateway(t, driverPlan{Reply: geminiErrorSentences[3]}, newTestClock().now)
	for range 2 {
		response, body := g.chat(t, validChat)
		assertAPIError(t, response, body, http.StatusBadGateway, "gemini_error_reply")
		assertRetryHeaders(t, response, "", "false")
	}
	response, body := g.chat(t, validChat)
	assertAPIError(t, response, body, http.StatusTooManyRequests, "gemini_error_cooldown")
	assertRetryHeaders(t, response, "900", "false")
	if runs := g.runs(t); runs != 2 {
		t.Fatalf("3 requests ran the driver %d times, want 2", runs)
	}
}

func TestGeminiErrorRepliesAreSpacedOutAndCapped(t *testing.T) {
	const delay = 300 * time.Millisecond
	t.Setenv(errorReplyRetryDelayEnv, delay.String())
	clock := newTestClock()
	g := launchTestGateway(t, driverPlan{Reply: geminiErrorSentences[0]}, clock.now)

	// OMP's HTTP transport sends one request up to 6 times while the responses allow a retry.
	response, body := g.chat(t, validChat)
	assertAPIError(t, response, body, http.StatusBadGateway, "gemini_error_reply")
	assertRetryHeaders(t, response, "", "")
	started := time.Now()
	response, body = g.chat(t, validChat)
	if held := time.Since(started); held < delay {
		t.Fatalf("the second send reached the browser after %v, want at least %v", held, delay)
	}
	assertAPIError(t, response, body, http.StatusBadGateway, "gemini_error_reply")
	assertRetryHeaders(t, response, "", "false")
	for range 4 {
		response, body = g.chat(t, validChat)
		assertAPIError(t, response, body, http.StatusTooManyRequests, "gemini_error_cooldown")
		assertRetryHeaders(t, response, "900", "false")
	}
	if runs := g.runs(t); runs != 2 {
		t.Fatalf("6 requests ran the driver %d times, want 2", runs)
	}

	clock.advance(15 * time.Minute)
	response, body = g.chat(t, validChat)
	assertAPIError(t, response, body, http.StatusBadGateway, "gemini_error_reply")
	assertRetryHeaders(t, response, "", "")
	if runs := g.runs(t); runs != 3 {
		t.Fatalf("the driver ran %d times after the cooldown, want 3", runs)
	}
}

func TestAnAnswerResetsTheGeminiErrorReplyCount(t *testing.T) {
	clock := newTestClock()
	g := launchTestGateway(t, driverPlan{Reply: geminiErrorSentences[0]}, clock.now)
	response, body := g.chat(t, validChat)
	assertAPIError(t, response, body, http.StatusBadGateway, "gemini_error_reply")

	g.replan(t, driverPlan{Reply: "An answer."})
	clock.advance(15 * time.Second)
	response, body = g.chat(t, validChat)
	readCompletion(t, response, body)

	g.replan(t, driverPlan{Reply: geminiErrorSentences[0]})
	started := time.Now()
	response, body = g.chat(t, validChat)
	assertAPIError(t, response, body, http.StatusBadGateway, "gemini_error_reply")
	assertRetryHeaders(t, response, "", "")
	if held := time.Since(started); held > 5*time.Second {
		t.Fatalf("a send after an answer was held for %v", held)
	}
	if runs := g.runs(t); runs != 3 {
		t.Fatalf("the driver ran %d times, want 3", runs)
	}
}

func TestSendsStartTheMinimumIntervalApart(t *testing.T) {
	const interval = time.Second
	t.Setenv(minSendIntervalEnv, interval.String())
	clock := newTestClock()
	g := launchTestGateway(t, driverPlan{Reply: "An answer."}, clock.now)
	response, body := g.chat(t, validChat)
	readCompletion(t, response, body)

	started := time.Now()
	response, body = g.chat(t, validChat)
	readCompletion(t, response, body)
	if held := time.Since(started); held < interval {
		t.Fatalf("the second send reached the browser after %v, want at least %v", held, interval)
	}
	// The interval runs from the start of the last send, which the clock has now passed.
	clock.advance(interval)
	started = time.Now()
	response, body = g.chat(t, validChat)
	readCompletion(t, response, body)
	if held := time.Since(started); held >= interval {
		t.Fatalf("a send the interval after the last one was held for %v", held)
	}
	if runs := g.runs(t); runs != 3 {
		t.Fatalf("the driver ran %d times, want 3", runs)
	}
}

func TestNextRequestUsesTheLatestGeminiSend(t *testing.T) {
	for _, scenario := range []struct {
		name        string
		interval    time.Duration
		lastSendAge time.Duration
		wantWait    bool
	}{
		{name: "just resent", interval: time.Second, wantWait: true},
		{name: "interval elapsed since resend", interval: time.Minute, lastSendAge: time.Minute},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			interval := scenario.interval
			t.Setenv(minSendIntervalEnv, interval.String())
			clock := newTestClock()
			gate := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				// The interval from the original send has elapsed by the time the resend answers.
				clock.advance(2 * interval)
				w.WriteHeader(http.StatusNoContent)
			}))
			t.Cleanup(gate.Close)
			g := launchTestGateway(t, driverPlan{Reply: "Resent answer.", Sends: 2, GateURL: gate.URL,
				LastSendAgeMS: scenario.lastSendAge.Milliseconds()}, clock.now)
			response, body := g.chat(t, validChat)
			readCompletion(t, response, body)
			g.replan(t, driverPlan{Reply: "Next answer."})

			started := time.Now()
			response, body = g.chat(t, validChat)
			readCompletion(t, response, body)
			if held := time.Since(started); scenario.wantWait && held < interval {
				t.Fatalf("next request took %v after resend (minimum interval %v), want wait = %t", held, interval, scenario.wantWait)
			}
		})
	}
}

func TestASendHeldForTheIntervalStopsWhenGooglesPageAppearsMeanwhile(t *testing.T) {
	const interval = time.Second
	t.Setenv(minSendIntervalEnv, interval.String())
	clock := newTestClock()
	g := launchTestGateway(t, driverPlan{Reply: "An answer."}, clock.now)
	response, body := g.chat(t, validChat)
	readCompletion(t, response, body)

	// Another gateway using the same state directory meets Google's page while this send waits.
	path := googleCooldownPath(os.Getenv("XDG_STATE_HOME"))
	until := clock.now().Add(time.Hour)
	record := googleCooldownRecord{Until: &until, Code: "google_sorry"}
	recorded := make(chan error, 1)
	time.AfterFunc(interval/4, func() { recorded <- writeGoogleCooldown(path, record) })
	response, body = g.chat(t, validChat)
	if err := <-recorded; err != nil {
		t.Fatal(err)
	}
	assertAPIError(t, response, body, http.StatusTooManyRequests, "google_sorry_cooldown")
	assertRetryHeaders(t, response, "3600", "false")
	if runs := g.runs(t); runs != 1 {
		t.Fatalf("the driver ran %d times, want 1", runs)
	}
}

func TestTrafficPolicyRejectsInvalidValues(t *testing.T) {
	tests := []struct{ name, value string }{
		{errorReplyRetryDelayEnv, "15"},
		{errorReplyRetryDelayEnv, "-1s"},
		{errorReplyLimitEnv, "0"},
		{errorReplyLimitEnv, "two"},
		{errorReplyCooldownEnv, "0s"},
		{errorReplyCooldownEnv, "15"},
		{googleSorryCooldownEnv, "0s"},
		{googleSorryCooldownEnv, "1h-"},
		{minSendIntervalEnv, "20"},
		{minSendIntervalEnv, "-1s"},
	}
	for _, test := range tests {
		t.Run(test.name+"="+test.value, func(t *testing.T) {
			t.Setenv(test.name, test.value)
			if _, err := trafficPolicyFromEnv(); err == nil || !strings.Contains(err.Error(), test.name) {
				t.Fatalf("error = %v, want a failure naming %s", err, test.name)
			}
		})
	}
	state := t.TempDir()
	t.Setenv("XDG_STATE_HOME", state)
	policy, err := trafficPolicyFromEnv()
	want := trafficPolicy{retryDelay: 15 * time.Second, limit: 2, cooldown: 15 * time.Minute, sorryCooldown: time.Hour, minInterval: 20 * time.Second, stateDir: state}
	if err != nil || policy != want {
		t.Fatalf("default policy = %+v, error = %v", policy, err)
	}
}

func TestGoogleSorryPageStopsEverySlotOnTheMachine(t *testing.T) {
	clock := newTestClock()
	g := launchTestGateway(t, driverPlan{Reply: "unused", ExitCode: driverSorryExit}, clock.now)
	// A gateway of another slot that was already running reads the record too.
	other := g.sibling(t, clock.now, otherProfile, otherAccount)
	response, body := g.chat(t, validChat)
	assertAPIError(t, response, body, http.StatusTooManyRequests, "google_sorry_cooldown")
	assertRetryHeaders(t, response, "3600", "false")

	g.replan(t, driverPlan{Reply: "An answer."})
	restarted := g.sibling(t, clock.now, testProfile, testAccount)
	clock.advance(59 * time.Minute)
	for _, gateway := range []testGateway{g, other, restarted} {
		response, body = gateway.chat(t, validChat)
		assertAPIError(t, response, body, http.StatusTooManyRequests, "google_sorry_cooldown")
		assertRetryHeaders(t, response, "60", "false")
	}
	if runs := g.runs(t); runs != 1 {
		t.Fatalf("the driver ran %d times during the Google cooldown, want 1", runs)
	}

	path := googleCooldownPath(os.Getenv("XDG_STATE_HOME"))
	record, err := os.ReadFile(path)
	for _, private := range []string{testAccount, testProfile, otherAccount, otherProfile} {
		if err != nil || strings.Contains(string(record), private) || strings.Contains(path, private) {
			t.Fatalf("cooldown record %s = %q, error = %v", path, record, err)
		}
	}
	if info, err := os.Stat(filepath.Dir(path)); err != nil || runtime.GOOS != "windows" && info.Mode().Perm() != 0o700 {
		t.Fatalf("cooldown directory = %v, error = %v", info, err)
	}

	clock.advance(time.Minute)
	response, body = other.chat(t, validChat)
	readCompletion(t, response, body)
	if runs, err := os.ReadFile(g.scriptPath + ".runs"); err != nil || string(runs) != "run "+testProfile+"\nrun "+otherProfile+"\n" {
		t.Fatalf("driver runs = %q, error = %v", runs, err)
	}
}

func TestResendBlockedBySharedCooldownKeepsTheDeadline(t *testing.T) {
	clock := newTestClock()
	until := clock.now().Add(15 * time.Minute)
	record := googleCooldownRecord{Until: &until, Code: "google_sorry"}
	gate := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := writeGoogleCooldown(googleCooldownPath(os.Getenv("XDG_STATE_HOME")), record); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(gate.Close)
	// The driver sees the new record and refuses the resend. It did not see a new Google page.
	g := launchTestGateway(t, driverPlan{GateURL: gate.URL, ExitCode: driverNetworkCooldownExit}, clock.now)
	response, body := g.chat(t, validChat)
	assertAPIError(t, response, body, http.StatusTooManyRequests, "google_sorry_cooldown")
	assertRetryHeaders(t, response, "900", "false")
	clock.advance(15 * time.Minute)
	g.replan(t, driverPlan{Reply: "An answer."})
	response, body = g.chat(t, validChat)
	readCompletion(t, response, body)
}

func TestAnUnreadableGoogleCooldownRecordStopsSending(t *testing.T) {
	for _, scenario := range []struct{ name, record string }{
		{"invalid JSON", "{"},
		{"absent deadline", `{}`},
		{"null deadline", `{"until":null}`},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			g := startTestGateway(t, driverPlan{Reply: "unused"})
			path := googleCooldownPath(os.Getenv("XDG_STATE_HOME"))
			if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, []byte(scenario.record), 0o600); err != nil {
				t.Fatal(err)
			}
			response, body := g.chat(t, validChat)
			assertAPIError(t, response, body, http.StatusTooManyRequests, "google_sorry_cooldown")
			assertRetryHeaders(t, response, "3600", "false")
			g.assertNoDriver(t)
		})
	}
}

func TestGoogleCooldownHoldsInMemoryWhenTheRecordCannotBeWritten(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("needs a directory the test user cannot write")
	}
	g := startTestGateway(t, driverPlan{Reply: "unused", ExitCode: driverSorryExit})
	dir := filepath.Dir(googleCooldownPath(os.Getenv("XDG_STATE_HOME")))
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.Chmod(dir, 0o700) })
	response, body := g.chat(t, validChat)
	assertAPIError(t, response, body, http.StatusTooManyRequests, "google_sorry_cooldown")
	assertRetryHeaders(t, response, "3600", "false")

	g.replan(t, driverPlan{Reply: "An answer."})
	response, body = g.chat(t, validChat)
	assertAPIError(t, response, body, http.StatusTooManyRequests, "google_sorry_cooldown")
	if runs := g.runs(t); runs != 1 {
		t.Fatalf("the driver ran %d times during the Google cooldown, want 1", runs)
	}
}

// testClock is a gateway clock that moves only when a test advances it.
type testClock struct{ elapsed *atomic.Int64 }

func newTestClock() testClock { return testClock{elapsed: new(atomic.Int64)} }

func (c testClock) now() time.Time {
	return time.Unix(1700000000, 0).Add(time.Duration(c.elapsed.Load()))
}

func (c testClock) advance(d time.Duration) { c.elapsed.Add(int64(d)) }

func assertRetryHeaders(t *testing.T, response *http.Response, retryAfter, shouldRetry string) {
	t.Helper()
	if response.Header.Get("Retry-After") != retryAfter || response.Header.Get("X-Should-Retry") != shouldRetry {
		t.Fatalf("Retry-After = %q, X-Should-Retry = %q, want %q and %q",
			response.Header.Get("Retry-After"), response.Header.Get("X-Should-Retry"), retryAfter, shouldRetry)
	}
}

func TestChatRejectsInvalidRequestsBeforeDriverStart(t *testing.T) {
	t.Setenv("GEMINATION_CONTEXT_WINDOW", "1000000")
	g := startTestGateway(t, driverPlan{Reply: "unexpected submission"})
	tests := []struct {
		name string
		body string
		want int
		code string
	}{
		{"unknown model", strings.Replace(validChat, "gemini-web", "unknown-model", 1), 404, "model_not_found"},
		{"malformed JSON", `{"model":"gemini-web"`, 400, "invalid_request"},
		{"trailing JSON", validChat + ` {}`, 400, "invalid_request"},
		{"missing messages", `{"model":"gemini-web"}`, 400, "invalid_request"},
		{"image content", `{"model":"gemini-web","messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"https://example.invalid/image"}}]}]}`, 400, "invalid_request"},
		{"multiple choices", `{"model":"gemini-web","n":2,"messages":[{"role":"user","content":"A question"}]}`, 400, "invalid_request"},
		{"unsupported output", `{"model":"gemini-web","modalities":["text","audio"],"messages":[{"role":"user","content":"A question"}]}`, 400, "invalid_request"},
		{"orphan tool result", `{"model":"gemini-web","messages":[{"role":"tool","tool_call_id":"unknown","content":"result"}]}`, 400, "invalid_request"},
		{"unknown tool choice", `{"model":"gemini-web","messages":[{"role":"user","content":"A question"}],"tool_choice":{"type":"function","function":{"name":"missing"}}}`, 400, "invalid_request"},
		{"overlong body", strings.Repeat(" ", maxRequestBytes) + validChat, 413, "request_too_large"},
		{"overlong prompt", strings.Replace(validChat, "What is next?", strings.Repeat("x", defaultMaxPromptBytes+1), 1), 400, "context_length_exceeded"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			response, body := g.chat(t, test.body)
			assertAPIError(t, response, body, test.want, test.code)
			g.assertNoDriver(t)
		})
	}
}

func assertAPIError(t *testing.T, response *http.Response, body []byte, status int, code string) {
	t.Helper()
	var result struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.Unmarshal(body, &result); err != nil || result.Error.Code != code || response.StatusCode != status {
		t.Fatalf("HTTP status = %d, body = %q, JSON error = %v, want %d %s", response.StatusCode, body, err, status, code)
	}
}

type responseChoice struct {
	Index   int `json:"index"`
	Message struct {
		Role      string         `json:"role"`
		Content   *string        `json:"content"`
		ToolCalls []app.ToolCall `json:"tool_calls"`
	} `json:"message"`
	FinishReason string `json:"finish_reason"`
}

func readCompletion(t *testing.T, response *http.Response, body []byte) responseChoice {
	t.Helper()
	var result struct {
		ID      string           `json:"id"`
		Model   string           `json:"model"`
		Object  string           `json:"object"`
		Choices []responseChoice `json:"choices"`
	}
	if err := json.Unmarshal(body, &result); err != nil || response.StatusCode != http.StatusOK ||
		result.Object != "chat.completion" || result.Model != "gemini-web" || !strings.HasPrefix(result.ID, "chatcmpl-") || len(result.Choices) != 1 {
		t.Fatalf("HTTP status = %d, body = %q, JSON error = %v", response.StatusCode, body, err)
	}
	return result.Choices[0]
}
