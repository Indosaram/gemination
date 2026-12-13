package main

import (
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
)

// Only the selected backend's binding reaches Bun; neither the gateway API
// key nor an unrelated browser profile is inherited by Chromium or Aside.
func driverBindingEnv() ([]string, error) {
	return driverBindingValues(os.Getenv)
}

// An ABKit profile names a folder in its data dir.
var abkitProfilePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`)

var abkitBindingKeys = [...]string{"GEMINATION_ABKIT_BIN", "GEMINATION_ABKIT_DATA_DIR", "GEMINATION_ABKIT_PROFILE"}

func hasAbkitBinding(get func(string) string) bool {
	for _, key := range abkitBindingKeys {
		if get(key) != "" {
			return true
		}
	}
	return false
}

// A dedicated profile directory may sit where only its owner's Mac keeps it
// safe; the driver checks its location on every request, as serve does at
// startup.
func unsafeLocationValues(get func(string) string) ([]string, error) {
	switch get("GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION") {
	case "":
		return nil, nil
	case "1":
		return []string{"GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION=1"}, nil
	default:
		return nil, errors.New("GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION must be 1 or unset")
	}
}

func driverBindingValues(get func(string) string) ([]string, error) {
	kind := get("GEMINATION_BROWSER")
	if kind != "abkit" && hasAbkitBinding(get) {
		return nil, errors.New("ABKit settings require GEMINATION_BROWSER=abkit")
	}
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
		unsafe, err := unsafeLocationValues(get)
		if err != nil {
			return nil, err
		}
		proxy, err := proxyBindingValues(get)
		if err != nil {
			return nil, err
		}
		return append(append(env, unsafe...), proxy...), nil
	case "abkit":
		// One ABHost on one data dir, in one named profile; ABKit takes no
		// proxy or headless setting, and no other browser's profile.
		bin, dir, profile := get("GEMINATION_ABKIT_BIN"), get("GEMINATION_ABKIT_DATA_DIR"), get("GEMINATION_ABKIT_PROFILE")
		if !filepath.IsAbs(bin) || !filepath.IsAbs(dir) || !abkitProfilePattern.MatchString(profile) {
			return nil, errors.New("ABKit needs an absolute ABHost executable and data dir and a profile name of letters, digits, _ and -")
		}
		for _, key := range []string{"GEMINATION_ASIDE_BIN", "GEMINATION_ASIDE_PROFILE", "GEMINATION_CHROME_BIN", "GEMINATION_BROWSER_PROFILE_DIR", "GEMINATION_BROWSER_HEADLESS",
			"GEMINATION_BROWSER_PROXY_SERVER", "GEMINATION_BROWSER_PROXY_USERNAME", "GEMINATION_BROWSER_PROXY_PASSWORD"} {
			if get(key) != "" {
				return nil, errors.New("an ABKit binding takes no Aside, Chromium, headless or proxy setting")
			}
		}
		unsafe, err := unsafeLocationValues(get)
		if err != nil {
			return nil, err
		}
		return append([]string{"GEMINATION_BROWSER=abkit", "GEMINATION_ABKIT_BIN=" + bin, "GEMINATION_ABKIT_DATA_DIR=" + dir, "GEMINATION_ABKIT_PROFILE=" + profile}, unsafe...), nil
	default:
		return nil, errors.New("unsupported GEMINATION_BROWSER")
	}
}
