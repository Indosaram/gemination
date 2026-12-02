package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

const (
	testAPIKey  = "fixture-gateway-key"
	testProfile = "fixture-profile"
	testAccount = "fixture@example.invalid"
	// otherProfile and otherAccount are a second slot on the same machine.
	otherProfile = "other-profile"
	otherAccount = "other@example.invalid"
	chatPath     = "/v1/chat/completions"
)

// fixtureSlots maps each Aside profile the fixture driver accepts to its Google account.
var fixtureSlots = map[string]string{testProfile: testAccount, otherProfile: otherAccount}

var secretEnvironment = [...]string{
	"API_KEY", "ADMIN_TOKEN", "GEMINATION_PROVIDER_API_KEY", "GEMINATION_PROVIDER_ADMIN_TOKEN", "UNRELATED_SECRET",
}

// driverPlan scripts the fixture driver. Reply may contain {{NONCE}}, which the
// driver replaces with the nonce it reads from the prompt it received.
type driverPlan struct {
	Reply    string
	RawReply string
	GateURL  string
	Overflow bool
	ExitCode int
	// Sends is the number of sends the driver reports; 0 means 1.
	Sends int
	// LastSendAgeMS is measured from the most recent send to the driver's reply.
	LastSendAgeMS int64
	// Models are the web modes the driver reports its picker listed.
	Models                 []webMode
	Conversation           *browserConversation
	UnavailableForNextTurn bool
	UntilParentCloses      bool
}

var promptNonce = regexp.MustCompile(`"nonce": "([^"]+)"`)

func TestMain(m *testing.M) {
	// Re-execute this binary as the configured Bun driver so tests exercise the
	// real HTTP handler, child process, and JSON pipes without needing a browser.
	if len(os.Args) > 1 && os.Args[1] == "run" {
		os.Exit(runDriverFixture())
	}
	os.Exit(m.Run())
}

func runDriverFixture() int {
	if len(os.Args) != 4 || os.Args[2] != "--no-env-file" {
		return 1
	}
	scriptPath := os.Args[3]
	if err := os.WriteFile(scriptPath+".started", nil, 0o600); err != nil {
		return 1
	}
	runs, err := os.OpenFile(scriptPath+".runs", os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600)
	if err != nil {
		return 1
	}
	if _, err := runs.WriteString("run " + os.Getenv("GEMINATION_ASIDE_PROFILE") + "\n"); err != nil || runs.Close() != nil {
		return 1
	}
	for _, key := range secretEnvironment {
		if _, leaked := os.LookupEnv(key); leaked {
			return 1
		}
	}
	if account, known := fixtureSlots[os.Getenv("GEMINATION_ASIDE_PROFILE")]; !known || os.Getenv("GEMINATION_GOOGLE_ACCOUNT") != account ||
		!filepath.IsAbs(os.Getenv("GEMINATION_ASIDE_BIN")) || os.Getenv("HOME") != filepath.Dir(scriptPath) {
		return 1
	}
	var input struct {
		Prompt              string               `json:"prompt"`
		AllowResend         *bool                `json:"allowResend"`
		CooldownPath        string               `json:"cooldownPath"`
		WebModel            *webModeChoice       `json:"webModel"`
		ListModels          bool                 `json:"listModels"`
		IncludeConversation bool                 `json:"includeConversation"`
		Continuation        *browserContinuation `json:"continuation"`
	}
	if err := json.NewDecoder(os.Stdin).Decode(&input); err != nil || strings.TrimSpace(input.Prompt) == "" || input.AllowResend == nil {
		return 1
	}
	if input.CooldownPath != googleCooldownPath(os.Getenv("XDG_STATE_HOME")) {
		return 1
	}
	resends, err := os.OpenFile(scriptPath+".allow-resend", os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600)
	if err != nil {
		return 1
	}
	if _, err := fmt.Fprintln(resends, *input.AllowResend); err != nil || resends.Close() != nil {
		return 1
	}
	if err := os.WriteFile(scriptPath+".prompt", []byte(input.Prompt), 0o600); err != nil {
		return 1
	}
	continuation, err := json.Marshal(input.Continuation)
	if err != nil || os.WriteFile(scriptPath+".continuation", continuation, 0o600) != nil {
		return 1
	}
	webModels, err := os.OpenFile(scriptPath+".web-model", os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600)
	if err != nil {
		return 1
	}
	if json.NewEncoder(webModels).Encode(map[string]any{"webModel": input.WebModel, "listModels": input.ListModels}) != nil || webModels.Close() != nil {
		return 1
	}
	data, err := os.ReadFile(scriptPath)
	if err != nil {
		return 1
	}
	var plan driverPlan
	if json.Unmarshal(data, &plan) != nil {
		return 1
	}
	if plan.UntilParentCloses {
		if os.WriteFile(scriptPath+".waiting-cancel", nil, 0o600) != nil {
			return 1
		}
		if _, err := io.Copy(io.Discard, os.Stdin); err != nil || os.WriteFile(scriptPath+".cancel-cleaned", nil, 0o600) != nil {
			return 1
		}
		return plan.ExitCode
	}
	if plan.GateURL != "" {
		client := &http.Client{Timeout: 5 * time.Second}
		res, err := client.Get(plan.GateURL)
		if err != nil {
			return 1
		}
		if res.Body.Close() != nil || res.StatusCode != http.StatusNoContent {
			return 1
		}
	}
	if plan.ExitCode != 0 {
		return plan.ExitCode
	}
	if plan.RawReply != "" {
		fmt.Fprintln(os.Stderr, input.Prompt)
		fmt.Fprint(os.Stdout, plan.RawReply)
		return 0
	}
	if plan.Overflow {
		plan.Reply = strings.Repeat("x", maxDriverOutput)
	}
	if match := promptNonce.FindStringSubmatch(input.Prompt); match != nil {
		plan.Reply = strings.ReplaceAll(plan.Reply, "{{NONCE}}", match[1])
	}
	reply := map[string]any{"text": plan.Reply, "sends": max(plan.Sends, 1), "lastSendAgeMs": plan.LastSendAgeMS}
	if plan.Models != nil {
		reply["models"] = plan.Models
	}
	if input.IncludeConversation && plan.Conversation != nil {
		reply["conversation"] = plan.Conversation
		if plan.UnavailableForNextTurn {
			reply["resumable"] = false
		}
	}
	if json.NewEncoder(os.Stdout).Encode(reply) != nil {
		return 1
	}
	return 0
}

type testGateway struct {
	server     *httptest.Server
	scriptPath string
}

func startTestGateway(t *testing.T, plan driverPlan) testGateway {
	t.Helper()
	return launchTestGateway(t, plan, time.Now)
}

// launchTestGateway uses the test's environment and clock.
func launchTestGateway(t *testing.T, plan driverPlan, now func() time.Time) testGateway {
	t.Helper()
	dir := t.TempDir()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	scriptPath := filepath.Join(dir, "driver.json")
	config, err := json.Marshal(plan)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(scriptPath, config, 0o600); err != nil {
		t.Fatal(err)
	}
	for _, secret := range secretEnvironment {
		t.Setenv(secret, testAPIKey)
	}
	t.Setenv("HOME", dir)
	t.Setenv("XDG_STATE_HOME", filepath.Join(dir, "state"))
	t.Setenv("GEMINATION_DRIVER_BUN", self)
	t.Setenv("GEMINATION_DRIVER_PATH", scriptPath)
	t.Setenv("GEMINATION_ASIDE_BIN", filepath.Join(dir, "aside"))
	t.Setenv("GEMINATION_ASIDE_PROFILE", testProfile)
	t.Setenv("GEMINATION_GOOGLE_ACCOUNT", testAccount)
	// Tests send back to back; a test of the send interval sets it first.
	if _, set := os.LookupEnv(minSendIntervalEnv); !set {
		t.Setenv(minSendIntervalEnv, "0s")
	}
	driver, err := driverFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	// This test double reexecutes this test binary. A race build pauses a
	// second on exit by default; that is not a gateway send interval.
	driver.env = append(driver.env, "GORACE=atexit_sleep_ms=0")
	settings, err := gatewaySettingsFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(newGateway(testAPIKey, driver, settings, now).handler())
	server.Client().Timeout = 10 * time.Second
	t.Cleanup(server.Close)
	return testGateway{server: server, scriptPath: scriptPath}
}

// sibling starts a second gateway for the slot of profile and account with
// g's driver script and state directory, as another gateway process on the
// same machine would run.
func (g testGateway) sibling(t *testing.T, now func() time.Time, profile, account string) testGateway {
	t.Helper()
	t.Setenv("GEMINATION_ASIDE_PROFILE", profile)
	t.Setenv("GEMINATION_GOOGLE_ACCOUNT", account)
	driver, err := driverFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	driver.env = append(driver.env, "GORACE=atexit_sleep_ms=0")
	settings, err := gatewaySettingsFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("GEMINATION_ASIDE_PROFILE", testProfile)
	t.Setenv("GEMINATION_GOOGLE_ACCOUNT", testAccount)
	server := httptest.NewServer(newGateway(testAPIKey, driver, settings, now).handler())
	server.Client().Timeout = 10 * time.Second
	t.Cleanup(server.Close)
	return testGateway{server: server, scriptPath: g.scriptPath}
}

type httpRequest struct {
	method string
	path   string
	key    string
	body   string
}

func (g testGateway) makeRequest(t *testing.T, input httpRequest) *http.Request {
	t.Helper()
	r, err := http.NewRequest(input.method, g.server.URL+input.path, strings.NewReader(input.body))
	if err != nil {
		t.Fatal(err)
	}
	if input.key != "" {
		r.Header.Set("Authorization", "Bearer "+input.key)
	}
	r.Header.Set("Content-Type", "application/json")
	return r
}

func (g testGateway) request(t *testing.T, input httpRequest) (*http.Response, []byte) {
	t.Helper()
	response, err := g.server.Client().Do(g.makeRequest(t, input))
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	return response, body
}

func (g testGateway) chat(t *testing.T, body string) (*http.Response, []byte) {
	t.Helper()
	return g.request(t, httpRequest{method: http.MethodPost, path: chatPath, key: testAPIKey, body: body})
}

func (g testGateway) prompt(t *testing.T) string {
	t.Helper()
	prompt, err := os.ReadFile(g.scriptPath + ".prompt")
	if err != nil {
		t.Fatal(err)
	}
	return string(prompt)
}

func (g testGateway) assertNoDriver(t *testing.T) {
	t.Helper()
	if _, err := os.Stat(g.scriptPath + ".started"); !os.IsNotExist(err) {
		t.Fatalf("expected no driver start, stat error = %v", err)
	}
}

// runs is the number of driver runs since the gateway started.
func (g testGateway) runs(t *testing.T) int {
	t.Helper()
	data, err := os.ReadFile(g.scriptPath + ".runs")
	if os.IsNotExist(err) {
		return 0
	}
	if err != nil {
		t.Fatal(err)
	}
	return strings.Count(string(data), "\n")
}

// allowResend lists the allowResend value of each driver run, one per line.
func (g testGateway) allowResend(t *testing.T) string {
	t.Helper()
	data, err := os.ReadFile(g.scriptPath + ".allow-resend")
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

// webModelRuns lists the web model options of each driver run, one JSON object per line.
func (g testGateway) webModelRuns(t *testing.T) string {
	t.Helper()
	data, err := os.ReadFile(g.scriptPath + ".web-model")
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

// replan makes later driver runs follow plan.
func (g testGateway) replan(t *testing.T, plan driverPlan) {
	t.Helper()
	data, err := json.Marshal(plan)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(g.scriptPath, data, 0o600); err != nil {
		t.Fatal(err)
	}
}
