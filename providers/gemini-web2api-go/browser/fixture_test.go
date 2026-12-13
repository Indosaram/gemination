package main

import (
	"encoding/json"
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
// driver replaces with the separately supplied nonce after checking the prompt.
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
	// When set, check the deadline passed on the actual driver input pipe.
	WantTimeoutMS int64
	// Models are the web modes the driver reports its picker listed.
	Models                 []webMode
	Conversation           *browserConversation
	UnavailableForNextTurn bool
	UntilParentCloses      bool
}

var promptNonce = regexp.MustCompile(`"nonce": "([^"]+)"`)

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
