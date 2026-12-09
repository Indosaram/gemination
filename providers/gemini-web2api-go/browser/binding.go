package main

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// Only the selected backend's binding reaches Bun; neither the gateway API
// key nor an unrelated browser profile is inherited by Chromium or Aside.
func driverBindingEnv() ([]string, error) {
	return driverBindingValues(os.Getenv)
}

func driverBindingValues(get func(string) string) ([]string, error) {
	kind := get("GEMINATION_BROWSER")
	switch kind {
	case "":
		bin := strings.TrimSpace(get("GEMINATION_ASIDE_BIN"))
		profile := strings.TrimSpace(get("GEMINATION_ASIDE_PROFILE"))
		if !filepath.IsAbs(bin) || profile == "" {
			return nil, errors.New("an absolute GEMINATION_ASIDE_BIN and GEMINATION_ASIDE_PROFILE are required")
		}
		if get("GEMINATION_BROWSER_PROXY_SERVER") != "" || get("GEMINATION_BROWSER_PROXY_USERNAME") != "" || get("GEMINATION_BROWSER_PROXY_PASSWORD") != "" {
			return nil, errors.New("proxy binding requires a Chromium browser")
		}
		return []string{"GEMINATION_ASIDE_BIN=" + bin, "GEMINATION_ASIDE_PROFILE=" + profile}, nil
	case "chrome", "edge", "brave", "chromium", "ego-lite":
		if kind == "ego-lite" && runtime.GOOS != "darwin" && runtime.GOOS != "windows" {
			return nil, errors.New("ego lite is available only on macOS and Windows")
		}
		bin, dir := get("GEMINATION_CHROME_BIN"), get("GEMINATION_BROWSER_PROFILE_DIR")
		headless := get("GEMINATION_BROWSER_HEADLESS")
		if !filepath.IsAbs(bin) || !filepath.IsAbs(dir) || (headless != "0" && headless != "1") || get("GEMINATION_ASIDE_PROFILE") != "" {
			return nil, errors.New("choose one Chromium binding with an absolute executable, dedicated profile directory and headless 0 or 1")
		}
		env := []string{"GEMINATION_BROWSER=" + kind, "GEMINATION_CHROME_BIN=" + bin, "GEMINATION_BROWSER_PROFILE_DIR=" + dir, "GEMINATION_BROWSER_HEADLESS=" + headless}
		// The driver checks the profile's location on every request, as serve
		// does at startup; a Mac that only its owner uses may relax that check.
		switch get("GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION") {
		case "":
		case "1":
			env = append(env, "GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION=1")
		default:
			return nil, errors.New("GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION must be 1 or unset")
		}
		proxy, err := proxyBindingValues(get)
		if err != nil {
			return nil, err
		}
		return append(env, proxy...), nil
	default:
		return nil, errors.New("unsupported GEMINATION_BROWSER")
	}
}
