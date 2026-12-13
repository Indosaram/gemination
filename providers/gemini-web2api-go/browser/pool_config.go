package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
)

const maxPoolAccounts = 32
const maxPoolBootstrapBytes = 1 << 20

var poolIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`)
var proxyHostnamePattern = regexp.MustCompile(`^[A-Za-z0-9.-]+$`)

type poolBootstrap struct {
	Version                int                    `json:"version"`
	ID                     string                 `json:"id"`
	MaxConcurrentPerEgress int                    `json:"maxConcurrentPerEgress"`
	Accounts               []poolAccountBootstrap `json:"accounts"`
}

type poolAccountBootstrap struct {
	ID         string            `json:"id"`
	DriverPath string            `json:"driverPath"`
	Binding    map[string]string `json:"binding"`
}

type poolAccountConfig struct {
	id     string
	driver browserDriver
}

type poolConfig struct {
	id                     string
	maxConcurrentPerEgress int
	accounts               []poolAccountConfig
}

var poolBindingKeys = map[string]bool{
	"GEMINATION_GOOGLE_ACCOUNT": true, "GEMINATION_BROWSER": true,
	"GEMINATION_CHROME_BIN": true, "GEMINATION_BROWSER_PROFILE_DIR": true,
	"GEMINATION_BROWSER_HEADLESS": true, "GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION": true,
	"GEMINATION_ASIDE_BIN": true, "GEMINATION_ASIDE_PROFILE": true, "GEMINATION_ASIDE_MODE_ID": true,
	"GEMINATION_BROWSER_PROXY_SERVER": true, "GEMINATION_BROWSER_PROXY_USERNAME": true,
	"GEMINATION_BROWSER_PROXY_PASSWORD": true, "GEMINATION_ABKIT_BIN": true,
	"GEMINATION_ABKIT_DATA_DIR": true, "GEMINATION_ABKIT_PROFILE": true,
}

func readPoolConfig(reader io.Reader, bunPath string) (poolConfig, error) {
	data, err := io.ReadAll(io.LimitReader(reader, maxPoolBootstrapBytes+1))
	if err != nil || len(data) > maxPoolBootstrapBytes {
		return poolConfig{}, errors.New("pool bootstrap exceeds the size limit or cannot be read")
	}
	var wire poolBootstrap
	// Reject duplicate fields as well as unknown fields; startup must have one interpretation.
	object, ok := receiptObject(data, false)
	if !ok || !validPoolBootstrapFields(object) || strictJSON(data, &wire) != nil {
		return poolConfig{}, errors.New("invalid pool bootstrap")
	}
	if wire.Version != 1 || !poolIDPattern.MatchString(wire.ID) || len(wire.Accounts) < 1 || len(wire.Accounts) > maxPoolAccounts {
		return poolConfig{}, errors.New("pool requires version 1, a valid ID and 1–32 accounts")
	}
	if _, exists := object["maxConcurrentPerEgress"]; !exists {
		wire.MaxConcurrentPerEgress = 1
	}
	if wire.MaxConcurrentPerEgress < 1 || wire.MaxConcurrentPerEgress > maxPoolAccounts {
		return poolConfig{}, errors.New("maxConcurrentPerEgress must be between 1 and 32")
	}
	result := poolConfig{id: wire.ID, maxConcurrentPerEgress: wire.MaxConcurrentPerEgress}
	aliases, accounts, profiles := map[string]bool{}, map[string]bool{}, map[string]bool{}
	for _, entry := range wire.Accounts {
		if !poolIDPattern.MatchString(entry.ID) || aliases[entry.ID] {
			return poolConfig{}, errors.New("pool account IDs must be valid and unique")
		}
		aliases[entry.ID] = true
		for key, value := range entry.Binding {
			if !poolBindingKeys[key] || strings.ContainsRune(value, 0) {
				return poolConfig{}, errors.New("pool account has an unsupported binding field or invalid value")
			}
		}
		for _, key := range []string{"GEMINATION_BROWSER_PROXY_SERVER", "GEMINATION_BROWSER_PROXY_USERNAME", "GEMINATION_BROWSER_PROXY_PASSWORD"} {
			if value, exists := entry.Binding[key]; exists && value == "" {
				return poolConfig{}, errors.New("explicit proxy binding values must be nonempty")
			}
		}
		if entry.Binding["GEMINATION_BROWSER"] == "" {
			if entry.Binding["GEMINATION_CHROME_BIN"] != "" || entry.Binding["GEMINATION_BROWSER_PROFILE_DIR"] != "" || entry.Binding["GEMINATION_BROWSER_HEADLESS"] != "" {
				return poolConfig{}, errors.New("pool account must select exactly one browser binding")
			}
		} else if entry.Binding["GEMINATION_ASIDE_BIN"] != "" || entry.Binding["GEMINATION_ASIDE_PROFILE"] != "" {
			return poolConfig{}, errors.New("pool account must select exactly one browser binding")
		}
		account := strings.ToLower(strings.TrimSpace(entry.Binding["GEMINATION_GOOGLE_ACCOUNT"]))
		if len(account) > 254 || strings.Count(account, "@") != 1 || strings.HasPrefix(account, "@") || strings.HasSuffix(account, "@") || strings.ContainsAny(account, " \t\r\n") || accounts[account] {
			return poolConfig{}, errors.New("pool requires unique Google account email addresses")
		}
		accounts[account] = true
		entry.Binding["GEMINATION_GOOGLE_ACCOUNT"] = account
		driver, err := driverFromValues(bunPath, entry.DriverPath, entry.Binding)
		if err != nil {
			return poolConfig{}, fmt.Errorf("pool account %s: %w", entry.ID, err)
		}
		expected := "chromium-driver.ts"
		switch entry.Binding["GEMINATION_BROWSER"] {
		case "":
			expected = "aside-driver.ts"
		case "abkit":
			expected = "abkit-driver.ts"
		}
		if filepath.Base(entry.DriverPath) != expected {
			return poolConfig{}, errors.New("pool driver path must name the selected built-in browser driver")
		}
		get := func(key string) string { return entry.Binding[key] }
		profile := bindingProfileIdentity(get)
		if profiles[profile] {
			return poolConfig{}, errors.New("pool accounts must use distinct browser profiles")
		}
		profiles[profile] = true
		driver.stateScope = bindingStateScope(driver.accountLock, get, driver.egress)
		result.accounts = append(result.accounts, poolAccountConfig{id: entry.ID, driver: driver})
	}
	return result, nil
}

func validPoolBootstrapFields(object map[string]any) bool {
	for key := range object {
		if key != "version" && key != "id" && key != "accounts" && key != "maxConcurrentPerEgress" {
			return false
		}
	}
	accounts, ok := object["accounts"].([]any)
	if !ok {
		return false
	}
	for _, value := range accounts {
		entry, ok := value.(map[string]any)
		if !ok {
			return false
		}
		for key := range entry {
			if key != "id" && key != "driverPath" && key != "binding" {
				return false
			}
		}
	}
	return true
}

func bindingProfileIdentity(get func(string) string) string {
	switch get("GEMINATION_BROWSER") {
	case "":
		return "aside\x00" + strings.TrimSpace(get("GEMINATION_ASIDE_PROFILE"))
	case "abkit":
		// A profile is a folder of its data dir, named as the file system
		// compares names.
		return "abkit\x00" + canonicalBindingPath(filepath.Join(canonicalBindingPath(get("GEMINATION_ABKIT_DATA_DIR")), get("GEMINATION_ABKIT_PROFILE")))
	}
	return "chromium\x00" + canonicalBindingPath(get("GEMINATION_BROWSER_PROFILE_DIR"))
}

func canonicalBindingPath(path string) string {
	path = filepath.Clean(path)
	if canonical, err := filepath.EvalSymlinks(path); err == nil {
		path = canonical
	}
	if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
		path = strings.ToLower(path)
	}
	return path
}

func bindingStateScope(account string, get func(string) string, egress string) string {
	values := []string{account, bindingProfileIdentity(get), get("GEMINATION_BROWSER"), canonicalBindingPath(get("GEMINATION_CHROME_BIN")),
		canonicalBindingPath(get("GEMINATION_ASIDE_BIN")), get("GEMINATION_ASIDE_MODE_ID"),
		egress, get("GEMINATION_BROWSER_PROXY_USERNAME"), get("GEMINATION_BROWSER_PROXY_PASSWORD")}
	// Only an ABKit binding adds its host, so other bindings keep their scope.
	// The path as configured, not where its link leads: an ABKit update moves
	// the link to a new version folder and keeps the data format.
	if get("GEMINATION_BROWSER") == "abkit" {
		values = append(values, filepath.Clean(get("GEMINATION_ABKIT_BIN")))
	}
	data, _ := json.Marshal(values)
	sum := sha256.Sum256(data)
	return "binding:" + hex.EncodeToString(sum[:])
}

func normalizeProxyServer(server string) (string, error) {
	invalid := errors.New("proxy server must be one http, https or socks5 URL with a host and valid port, without credentials or URL options")
	if len(server) > 2048 || strings.ContainsAny(server, "\\,; \t\r\n") {
		return "", invalid
	}
	for _, char := range server {
		if char < 33 || char > 126 {
			return "", invalid
		}
	}
	parsed, err := url.Parse(server)
	if err != nil || parsed.Opaque != "" || parsed.User != nil || parsed.RawQuery != "" || parsed.ForceQuery || parsed.Fragment != "" || strings.Contains(server, "#") || (parsed.Path != "" && parsed.Path != "/") {
		return "", invalid
	}
	scheme := strings.ToLower(parsed.Scheme)
	defaults := map[string]string{"http": "80", "https": "443", "socks5": "1080"}
	port, supported := defaults[scheme]
	host := strings.ToLower(parsed.Hostname())
	if !supported || host == "" {
		return "", invalid
	}
	if ip := net.ParseIP(host); ip != nil {
		host = ip.String()
	} else {
		if !proxyHostnamePattern.MatchString(host) || strings.HasPrefix(host, ".") || strings.Contains(host, "..") {
			return "", invalid
		}
		last := strings.TrimSuffix(host, ".")
		last = last[strings.LastIndex(last, ".")+1:]
		if strings.Trim(last, "0123456789") == "" || strings.HasPrefix(last, "0x") {
			return "", invalid // Reject URL parsers' abbreviated/hexadecimal IPv4 forms.
		}
		host = strings.TrimSuffix(host, ".")
	}
	if explicit := parsed.Port(); explicit != "" {
		value, err := strconv.Atoi(explicit)
		if err != nil || value < 1 || value > 65535 {
			return "", invalid
		}
		port = strconv.Itoa(value)
	} else if strings.HasSuffix(parsed.Host, ":") {
		return "", invalid
	}
	return scheme + "://" + net.JoinHostPort(host, port), nil
}

func proxyBindingValues(get func(string) string) ([]string, error) {
	server, username, password := get("GEMINATION_BROWSER_PROXY_SERVER"), get("GEMINATION_BROWSER_PROXY_USERNAME"), get("GEMINATION_BROWSER_PROXY_PASSWORD")
	if server == "" {
		if username != "" || password != "" {
			return nil, errors.New("proxy credentials require a proxy server")
		}
		return nil, nil
	}
	normalized, err := normalizeProxyServer(server)
	if err != nil {
		return nil, err
	}
	if (username == "") != (password == "") || (strings.HasPrefix(normalized, "socks5:") && (username != "" || password != "")) {
		return nil, errors.New("HTTP proxy authentication requires both username and password; SOCKS5 authentication is unsupported")
	}
	for _, value := range []string{username, password} {
		if len(value) > 4096 || strings.IndexFunc(value, func(r rune) bool { return r < 32 || r == 127 }) >= 0 {
			return nil, errors.New("invalid proxy credential value")
		}
	}
	env := []string{"GEMINATION_BROWSER_PROXY_SERVER=" + normalized}
	if username != "" {
		env = append(env, "GEMINATION_BROWSER_PROXY_USERNAME="+username, "GEMINATION_BROWSER_PROXY_PASSWORD="+password)
	}
	return env, nil
}

func proxyEgress(server string) string {
	if server == "" {
		return "direct"
	}
	normalized, _ := normalizeProxyServer(server) // Called only after binding validation.
	sum := sha256.Sum256([]byte(normalized))
	return "proxy-" + hex.EncodeToString(sum[:])
}

func egressCooldownPath(stateDir, egress string) string {
	if egress == "" || egress == "direct" {
		return googleCooldownPath(stateDir)
	}
	return filepath.Join(stateDir, "gemination", "google-cooldown", egress)
}

func poolConfigFromStdin() (poolConfig, error) {
	return readPoolConfig(os.Stdin, os.Getenv("GEMINATION_DRIVER_BUN"))
}
