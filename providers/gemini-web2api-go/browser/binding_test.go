package main

import (
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
)

func TestChromiumDriverKeepsAccountLeaseAndScopesChildEnvironment(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("XDG_STATE_HOME", dir)
	t.Setenv("GEMINATION_DRIVER_PATH", filepath.Join(dir, "driver.ts"))
	t.Setenv("GEMINATION_DRIVER_BUN", filepath.Join(dir, "bun"))
	t.Setenv("GEMINATION_GOOGLE_ACCOUNT", testAccount)
	t.Setenv("GEMINATION_BROWSER", "")
	t.Setenv("GEMINATION_ASIDE_PROFILE", testProfile)
	t.Setenv("GEMINATION_ASIDE_BIN", filepath.Join(dir, "aside"))
	aside, err := driverFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("GEMINATION_ASIDE_PROFILE", "")
	binary, profile := filepath.Join(dir, "edge"), filepath.Join(dir, "dedicated")
	t.Setenv("GEMINATION_CHROME_BIN", binary)
	t.Setenv("GEMINATION_BROWSER_PROFILE_DIR", profile)
	t.Setenv("GEMINATION_BROWSER_HEADLESS", "1")
	t.Setenv("API_KEY", "gateway-only")
	for _, kind := range []string{"edge", "ego-lite"} {
		t.Run(kind, func(t *testing.T) {
			t.Setenv("GEMINATION_BROWSER", kind)
			cdp, err := driverFromEnv()
			if kind == "ego-lite" && runtime.GOOS != "darwin" && runtime.GOOS != "windows" {
				if err == nil || !strings.Contains(err.Error(), "only on macOS and Windows") {
					t.Fatalf("unsupported platform: got %v", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if cdp.accountLock != aside.accountLock {
				t.Fatal("same account must share its lease across drivers")
			}
			for _, arg := range []string{"GEMINATION_CHROME_BIN=" + binary, "GEMINATION_BROWSER_PROFILE_DIR=" + profile, "GEMINATION_BROWSER_HEADLESS=1", "GEMINATION_BROWSER=" + kind} {
				if !slices.Contains(cdp.env, arg) {
					t.Fatalf("missing child binding: %s", arg)
				}
			}
			for _, arg := range cdp.env {
				if strings.HasPrefix(arg, "GEMINATION_ASIDE_BIN=") || strings.HasPrefix(arg, "GEMINATION_ASIDE_PROFILE=") || strings.HasPrefix(arg, "API_KEY=") {
					t.Fatal("unexpected backend binding or secret in CDP driver environment")
				}
			}
		})
	}
}
