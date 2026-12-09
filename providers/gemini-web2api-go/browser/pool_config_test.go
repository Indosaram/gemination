package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func fixtureBootstrap(t *testing.T) (poolBootstrap, string) {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("XDG_STATE_HOME", filepath.Join(dir, "state"))
	wire := poolBootstrap{Version: 1, ID: "main-pool", MaxConcurrentPerEgress: 1}
	for _, value := range []struct{ id, email, profile string }{{"a", testAccount, testProfile}, {"b", otherAccount, otherProfile}} {
		wire.Accounts = append(wire.Accounts, poolAccountBootstrap{ID: value.id, DriverPath: filepath.Join(dir, "aside-driver.ts"),
			Binding: map[string]string{"GEMINATION_GOOGLE_ACCOUNT": value.email, "GEMINATION_ASIDE_BIN": filepath.Join(dir, "aside"),
				"GEMINATION_ASIDE_PROFILE": value.profile}})
	}
	return wire, filepath.Join(dir, "bun")
}

func readFixtureBootstrap(wire poolBootstrap, bun string) (poolConfig, error) {
	data, _ := json.Marshal(wire)
	return readPoolConfig(strings.NewReader(string(data)), bun)
}

func TestPoolBootstrapIsStrictAndDoesNotMutateGlobalBinding(t *testing.T) {
	wire, bun := fixtureBootstrap(t)
	t.Setenv("GEMINATION_GOOGLE_ACCOUNT", "unrelated@example.invalid")
	config, err := readFixtureBootstrap(wire, bun)
	if err != nil || config.id != wire.ID || len(config.accounts) != 2 || config.accounts[0].driver.stateScope == "" {
		t.Fatalf("valid bootstrap: %+v %v", config, err)
	}
	if os.Getenv("GEMINATION_GOOGLE_ACCOUNT") != "unrelated@example.invalid" {
		t.Fatal("bootstrap mutated the process-global account binding")
	}
	for _, test := range []struct {
		name string
		edit func(*poolBootstrap)
	}{
		{"bad version", func(w *poolBootstrap) { w.Version = 2 }},
		{"bad pool ID", func(w *poolBootstrap) { w.ID = "../pool" }},
		{"empty accounts", func(w *poolBootstrap) { w.Accounts = nil }},
		{"too many accounts", func(w *poolBootstrap) { w.Accounts = make([]poolAccountBootstrap, 33) }},
		{"bad max zero", func(w *poolBootstrap) { w.MaxConcurrentPerEgress = 0 }},
		{"bad max negative", func(w *poolBootstrap) { w.MaxConcurrentPerEgress = -1 }},
		{"bad max large", func(w *poolBootstrap) { w.MaxConcurrentPerEgress = 33 }},
		{"duplicate ID", func(w *poolBootstrap) { w.Accounts[1].ID = w.Accounts[0].ID }},
		{"duplicate email case", func(w *poolBootstrap) {
			w.Accounts[1].Binding["GEMINATION_GOOGLE_ACCOUNT"] = "  FIXTURE@EXAMPLE.INVALID "
		}},
		{"duplicate profile different executable", func(w *poolBootstrap) {
			w.Accounts[1].Binding["GEMINATION_ASIDE_PROFILE"] = testProfile
			w.Accounts[1].Binding["GEMINATION_ASIDE_BIN"] = filepath.Join(filepath.Dir(bun), "aside-other")
		}},
		{"unknown binding", func(w *poolBootstrap) { w.Accounts[0].Binding["API_KEY"] = "secret" }},
		{"null binding", func(w *poolBootstrap) { w.Accounts[0].Binding = nil }},
		{"relative driver", func(w *poolBootstrap) { w.Accounts[0].DriverPath = "aside-driver.ts" }},
		{"unknown driver", func(w *poolBootstrap) { w.Accounts[0].DriverPath = filepath.Join(filepath.Dir(bun), "arbitrary.ts") }},
		{"mixed browser", func(w *poolBootstrap) { w.Accounts[0].Binding["GEMINATION_BROWSER_PROFILE_DIR"] = filepath.Dir(bun) }},
		{"proxy on Aside", func(w *poolBootstrap) {
			w.Accounts[0].Binding["GEMINATION_BROWSER_PROXY_SERVER"] = "http://example.test"
		}},
		{"empty proxy", func(w *poolBootstrap) { w.Accounts[0].Binding["GEMINATION_BROWSER_PROXY_SERVER"] = "" }},
	} {
		t.Run(test.name, func(t *testing.T) {
			copyData, _ := json.Marshal(wire)
			var changed poolBootstrap
			json.Unmarshal(copyData, &changed)
			test.edit(&changed)
			if _, err := readFixtureBootstrap(changed, bun); err == nil {
				t.Fatal("invalid bootstrap accepted")
			}
		})
	}
	data, _ := json.Marshal(wire)
	for _, malformed := range []string{
		string(data) + "{}",
		strings.Replace(string(data), "\"version\":1", "\"version\":1,\"version\":1", 1),
		strings.Replace(string(data), "\"version\":1", "\"Version\":1", 1),
		strings.Replace(string(data), "\"version\":1", "\"version\":1,\"unknown\":true", 1),
		strings.Repeat(" ", maxPoolBootstrapBytes+1),
	} {
		if _, err := readPoolConfig(strings.NewReader(malformed), bun); err == nil {
			t.Fatal("ambiguous or oversized bootstrap accepted")
		}
	}
}

func TestProxyCanonicalizationAndCredentialIsolation(t *testing.T) {
	for input, want := range map[string]string{
		"http://EXAMPLE.test":       "http://example.test:80",
		"http://EXAMPLE.test.":      "http://example.test:80",
		"https://example.test/":     "https://example.test:443",
		"socks5://127.0.0.1:01080":  "socks5://127.0.0.1:1080",
		"http://[2001:0db8:0:0::1]": "http://[2001:db8::1]:80",
	} {
		got, err := normalizeProxyServer(input)
		if err != nil || got != want {
			t.Fatalf("canonical proxy %q: %q %v", input, got, err)
		}
	}
	for _, input := range []string{"", "direct://example.test", "http://user:password@example.test", "http://example.test/path",
		"http://example.test?", "http://example.test#fragment", "http://example.test:0", "http://example.test:65536",
		"http://example.test:", "http://127.1", "http://0x7f000001", "http://example.test;direct://", "http://example.test\\evil", "http://example.test\n",
		"http://例子.test", "http://example.test,another.test"} {
		if _, err := normalizeProxyServer(input); err == nil {
			t.Fatalf("invalid proxy accepted: %q", input)
		}
	}
	wire, bun := fixtureBootstrap(t)
	dir := filepath.Dir(bun)
	values := map[string]string{"GEMINATION_GOOGLE_ACCOUNT": testAccount, "GEMINATION_BROWSER": "chrome",
		"GEMINATION_CHROME_BIN": filepath.Join(dir, "chrome"), "GEMINATION_BROWSER_PROFILE_DIR": filepath.Join(dir, "profile"),
		"GEMINATION_BROWSER_HEADLESS": "1", "GEMINATION_BROWSER_PROXY_SERVER": "http://EXAMPLE.test",
		"GEMINATION_BROWSER_PROXY_USERNAME": "proxy-user", "GEMINATION_BROWSER_PROXY_PASSWORD": "proxy-secret"}
	first, err := driverFromValues(bun, filepath.Join(dir, "chromium-driver.ts"), values)
	if err != nil {
		t.Fatal(err)
	}
	values["GEMINATION_BROWSER_PROXY_PASSWORD"] = "changed-secret"
	second, err := driverFromValues(bun, filepath.Join(dir, "chromium-driver.ts"), values)
	if err != nil || first.accountLock != second.accountLock || first.egress != second.egress || first.stateScope == second.stateScope {
		t.Fatal("credential change must invalidate state while preserving account and egress locks")
	}
	values["GEMINATION_BROWSER_PROXY_SERVER"] = "socks5://example.test"
	if _, err := driverFromValues(bun, filepath.Join(dir, "chromium-driver.ts"), values); err == nil || strings.Contains(err.Error(), "proxy-secret") || strings.Contains(err.Error(), "changed-secret") {
		t.Fatal("SOCKS authentication was accepted or credentials leaked")
	}
	values["GEMINATION_BROWSER_PROXY_SERVER"] = "http://example.test"
	delete(values, "GEMINATION_BROWSER_PROXY_PASSWORD")
	if _, err := driverFromValues(bun, filepath.Join(dir, "chromium-driver.ts"), values); err == nil {
		t.Fatal("partial credentials accepted")
	}
	wire.Accounts[0].DriverPath = filepath.Join(dir, "chromium-driver.ts")
	values["GEMINATION_BROWSER_PROXY_PASSWORD"] = "valid-secret"
	wire.Accounts[0].Binding = values
	if _, err := readFixtureBootstrap(wire, bun); err != nil {
		t.Fatalf("valid proxy bootstrap: %v", err)
	}
}

func TestPoolProfileChangesDoNotSplitAccountLease(t *testing.T) {
	wire, bun := fixtureBootstrap(t)
	first, err := readFixtureBootstrap(wire, bun)
	if err != nil {
		t.Fatal(err)
	}
	wire.Accounts[0].Binding["GEMINATION_ASIDE_PROFILE"] = "changed-profile"
	second, err := readFixtureBootstrap(wire, bun)
	if err != nil {
		t.Fatal(err)
	}
	if first.accounts[0].driver.accountLock != second.accounts[0].driver.accountLock || first.accounts[0].driver.stateScope == second.accounts[0].driver.stateScope {
		t.Fatal("profile change did not preserve account lock and invalidate browser state")
	}
}
