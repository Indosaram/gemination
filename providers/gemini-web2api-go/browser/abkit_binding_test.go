package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
)

func abkitValues(dir, profile string) map[string]string {
	return map[string]string{
		"GEMINATION_GOOGLE_ACCOUNT": testAccount, "GEMINATION_BROWSER": "abkit",
		"GEMINATION_ABKIT_BIN": filepath.Join(dir, "ABHost"), "GEMINATION_ABKIT_DATA_DIR": filepath.Join(dir, "abkit-data"),
		"GEMINATION_ABKIT_PROFILE": profile,
	}
}

func TestAbkitDriverReceivesOnlyItsOwnBinding(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("XDG_STATE_HOME", dir)
	t.Setenv("API_KEY", "gateway-only")
	bun, script := filepath.Join(dir, "bun"), filepath.Join(dir, "abkit-driver.ts")
	values := abkitValues(dir, "alpha")
	driver, err := driverFromValues(bun, script, values)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"GEMINATION_BROWSER=abkit", "GEMINATION_ABKIT_BIN=" + values["GEMINATION_ABKIT_BIN"],
		"GEMINATION_ABKIT_DATA_DIR=" + values["GEMINATION_ABKIT_DATA_DIR"], "GEMINATION_ABKIT_PROFILE=alpha"} {
		if !slices.Contains(driver.env, want) {
			t.Fatalf("missing child binding %s in %q", want, driver.env)
		}
	}
	for _, arg := range driver.env {
		for _, prefix := range []string{"GEMINATION_ASIDE_", "GEMINATION_CHROME_BIN=", "GEMINATION_BROWSER_PROFILE_DIR=", "GEMINATION_BROWSER_HEADLESS=", "API_KEY="} {
			if strings.HasPrefix(arg, prefix) {
				t.Fatalf("unexpected binding or secret in the ABKit driver environment: %s", arg)
			}
		}
	}
	values["GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION"] = "1"
	if driver, err = driverFromValues(bun, script, values); err != nil || !slices.Contains(driver.env, "GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION=1") {
		t.Fatalf("explicit unsafe location setting not forwarded: %v", err)
	}
	for name, edit := range map[string]func(map[string]string){
		"relative host":           func(v map[string]string) { v["GEMINATION_ABKIT_BIN"] = "ABHost" },
		"relative data dir":       func(v map[string]string) { v["GEMINATION_ABKIT_DATA_DIR"] = "abkit-data" },
		"missing profile":         func(v map[string]string) { v["GEMINATION_ABKIT_PROFILE"] = "" },
		"path as profile":         func(v map[string]string) { v["GEMINATION_ABKIT_PROFILE"] = "../alpha" },
		"dot profile":             func(v map[string]string) { v["GEMINATION_ABKIT_PROFILE"] = ".hidden" },
		"long profile":            func(v map[string]string) { v["GEMINATION_ABKIT_PROFILE"] = strings.Repeat("a", 65) },
		"Aside profile too":       func(v map[string]string) { v["GEMINATION_ASIDE_PROFILE"] = testProfile },
		"Chromium executable too": func(v map[string]string) { v["GEMINATION_CHROME_BIN"] = filepath.Join(dir, "chrome") },
		"Chromium profile too":    func(v map[string]string) { v["GEMINATION_BROWSER_PROFILE_DIR"] = filepath.Join(dir, "profile") },
		"headless setting":        func(v map[string]string) { v["GEMINATION_BROWSER_HEADLESS"] = "1" },
		"proxy":                   func(v map[string]string) { v["GEMINATION_BROWSER_PROXY_SERVER"] = "http://proxy.test" },
		"unsafe location typo":    func(v map[string]string) { v["GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION"] = "yes" },
	} {
		t.Run(name, func(t *testing.T) {
			changed := abkitValues(dir, "alpha")
			edit(changed)
			if _, err := driverFromValues(bun, script, changed); err == nil {
				t.Fatal("invalid ABKit binding accepted")
			}
		})
	}
	for _, kind := range []string{"", "chrome"} {
		values := abkitValues(dir, "alpha")
		values["GEMINATION_BROWSER"] = kind
		values["GEMINATION_ASIDE_BIN"] = filepath.Join(dir, "aside")
		values["GEMINATION_ASIDE_PROFILE"] = testProfile
		values["GEMINATION_CHROME_BIN"] = filepath.Join(dir, "chrome")
		values["GEMINATION_BROWSER_PROFILE_DIR"] = filepath.Join(dir, "profile")
		values["GEMINATION_BROWSER_HEADLESS"] = "0"
		if kind == "" {
			delete(values, "GEMINATION_CHROME_BIN")
			delete(values, "GEMINATION_BROWSER_PROFILE_DIR")
			delete(values, "GEMINATION_BROWSER_HEADLESS")
		} else {
			delete(values, "GEMINATION_ASIDE_BIN")
			delete(values, "GEMINATION_ASIDE_PROFILE")
		}
		if _, err := driverFromValues(bun, script, values); err == nil {
			t.Fatalf("%q binding accepted ABKit settings", kind)
		}
	}
}

func abkitBootstrap(t *testing.T) (poolBootstrap, string) {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("XDG_STATE_HOME", filepath.Join(dir, "state"))
	wire := poolBootstrap{Version: 1, ID: "abkit-pool", MaxConcurrentPerEgress: 1}
	for _, value := range []struct{ id, email string }{{"a", testAccount}, {"b", otherAccount}} {
		binding := abkitValues(dir, value.id)
		binding["GEMINATION_GOOGLE_ACCOUNT"] = value.email
		wire.Accounts = append(wire.Accounts, poolAccountBootstrap{ID: value.id, DriverPath: filepath.Join(dir, "abkit-driver.ts"), Binding: binding})
	}
	return wire, filepath.Join(dir, "bun")
}

func TestAbkitPoolSharesOneDataDirAndRequiresDistinctProfiles(t *testing.T) {
	wire, bun := abkitBootstrap(t)
	config, err := readFixtureBootstrap(wire, bun)
	if err != nil || len(config.accounts) != 2 || config.accounts[0].driver.stateScope == config.accounts[1].driver.stateScope {
		t.Fatalf("valid ABKit pool: %+v %v", config, err)
	}
	for name, edit := range map[string]func(*poolBootstrap){
		"same profile": func(w *poolBootstrap) { w.Accounts[1].Binding["GEMINATION_ABKIT_PROFILE"] = "a" },
		"same profile other host": func(w *poolBootstrap) {
			w.Accounts[1].Binding["GEMINATION_ABKIT_PROFILE"] = "a"
			w.Accounts[1].Binding["GEMINATION_ABKIT_BIN"] = filepath.Join(filepath.Dir(bun), "other", "ABHost")
		},
		"same profile spelled differently": func(w *poolBootstrap) {
			w.Accounts[1].Binding["GEMINATION_ABKIT_DATA_DIR"] = filepath.Join(filepath.Dir(bun), "abkit-data", ".", "")
			w.Accounts[1].Binding["GEMINATION_ABKIT_PROFILE"] = "a"
		},
		"Chromium driver": func(w *poolBootstrap) {
			w.Accounts[0].DriverPath = filepath.Join(filepath.Dir(bun), "chromium-driver.ts")
		},
		"Aside driver":      func(w *poolBootstrap) { w.Accounts[0].DriverPath = filepath.Join(filepath.Dir(bun), "aside-driver.ts") },
		"mixed Aside":       func(w *poolBootstrap) { w.Accounts[0].Binding["GEMINATION_ASIDE_PROFILE"] = testProfile },
		"mixed Chromium":    func(w *poolBootstrap) { w.Accounts[0].Binding["GEMINATION_BROWSER_PROFILE_DIR"] = filepath.Dir(bun) },
		"proxy":             func(w *poolBootstrap) { w.Accounts[0].Binding["GEMINATION_BROWSER_PROXY_SERVER"] = "http://proxy.test" },
		"unknown ABKit key": func(w *poolBootstrap) { w.Accounts[0].Binding["GEMINATION_ABKIT_INSPECTOR"] = "127.0.0.1:9000" },
		"invalid profile":   func(w *poolBootstrap) { w.Accounts[0].Binding["GEMINATION_ABKIT_PROFILE"] = "a/b" },
		"ABKit key on Aside": func(w *poolBootstrap) {
			w.Accounts[0].Binding = map[string]string{"GEMINATION_GOOGLE_ACCOUNT": testAccount, "GEMINATION_ASIDE_BIN": filepath.Join(filepath.Dir(bun), "aside"),
				"GEMINATION_ASIDE_PROFILE": testProfile, "GEMINATION_ABKIT_DATA_DIR": filepath.Join(filepath.Dir(bun), "abkit-data")}
			w.Accounts[0].DriverPath = filepath.Join(filepath.Dir(bun), "aside-driver.ts")
		},
	} {
		t.Run(name, func(t *testing.T) {
			data, _ := json.Marshal(wire)
			var changed poolBootstrap
			json.Unmarshal(data, &changed)
			edit(&changed)
			if _, err := readFixtureBootstrap(changed, bun); err == nil {
				t.Fatal("invalid ABKit pool bootstrap accepted")
			}
		})
	}
}

// An ABKit update links ~/.o2/lib/abkit to a new version folder; continuations
// and model lists stay with the pool.
func TestAbkitUpdateKeepsPoolState(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("creating a symlink needs a privilege on Windows")
	}
	wire, bun := abkitBootstrap(t)
	dir := filepath.Dir(bun)
	link := filepath.Join(dir, "abkit")
	for _, version := range []string{"0.2.9", "0.2.10"} {
		folder := filepath.Join(dir, "versions", version)
		if err := os.MkdirAll(folder, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(folder, "ABHost"), nil, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	for _, account := range wire.Accounts {
		account.Binding["GEMINATION_ABKIT_BIN"] = filepath.Join(link, "ABHost")
	}
	scopes := []string{}
	for _, version := range []string{"0.2.9", "0.2.10"} {
		os.Remove(link)
		if err := os.Symlink(filepath.Join(dir, "versions", version), link); err != nil {
			t.Fatal(err)
		}
		config, err := readFixtureBootstrap(wire, bun)
		if err != nil {
			t.Fatal(err)
		}
		scopes = append(scopes, config.accounts[0].driver.stateScope)
	}
	if scopes[0] != scopes[1] {
		t.Fatal("an ABKit update changed the pool's browser state scope")
	}
}

func TestAbkitProfileChangeKeepsTheAccountLeaseButNotItsState(t *testing.T) {
	wire, bun := abkitBootstrap(t)
	first, err := readFixtureBootstrap(wire, bun)
	if err != nil {
		t.Fatal(err)
	}
	wire.Accounts[0].Binding["GEMINATION_ABKIT_PROFILE"] = "renamed"
	second, err := readFixtureBootstrap(wire, bun)
	if err != nil {
		t.Fatal(err)
	}
	if first.accounts[0].driver.accountLock != second.accounts[0].driver.accountLock || first.accounts[0].driver.stateScope == second.accounts[0].driver.stateScope {
		t.Fatal("an ABKit profile change must keep the account lock and invalidate browser state")
	}
}
