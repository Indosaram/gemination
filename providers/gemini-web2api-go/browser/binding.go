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
	kind := os.Getenv("GEMINATION_BROWSER")
	switch kind {
	case "":
		bin := strings.TrimSpace(os.Getenv("GEMINATION_ASIDE_BIN"))
		profile := strings.TrimSpace(os.Getenv("GEMINATION_ASIDE_PROFILE"))
		if !filepath.IsAbs(bin) || profile == "" {
			return nil, errors.New("an absolute GEMINATION_ASIDE_BIN and GEMINATION_ASIDE_PROFILE are required")
		}
		return []string{"GEMINATION_ASIDE_BIN=" + bin, "GEMINATION_ASIDE_PROFILE=" + profile}, nil
	case "chrome", "edge", "brave", "chromium", "ego-lite":
		if kind == "ego-lite" && runtime.GOOS != "darwin" && runtime.GOOS != "windows" {
			return nil, errors.New("ego lite is available only on macOS and Windows")
		}
		bin, dir := os.Getenv("GEMINATION_CHROME_BIN"), os.Getenv("GEMINATION_BROWSER_PROFILE_DIR")
		headless := os.Getenv("GEMINATION_BROWSER_HEADLESS")
		if !filepath.IsAbs(bin) || !filepath.IsAbs(dir) || (headless != "0" && headless != "1") || os.Getenv("GEMINATION_ASIDE_PROFILE") != "" {
			return nil, errors.New("choose one Chromium binding with an absolute executable, dedicated profile directory and headless 0 or 1")
		}
		env := []string{"GEMINATION_BROWSER=" + kind, "GEMINATION_CHROME_BIN=" + bin, "GEMINATION_BROWSER_PROFILE_DIR=" + dir, "GEMINATION_BROWSER_HEADLESS=" + headless}
		// The driver checks the profile's location on every request, as serve
		// does at startup; a Mac that only its owner uses may relax that check.
		switch os.Getenv("GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION") {
		case "":
		case "1":
			env = append(env, "GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION=1")
		default:
			return nil, errors.New("GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION must be 1 or unset")
		}
		return env, nil
	default:
		return nil, errors.New("unsupported GEMINATION_BROWSER")
	}
}
