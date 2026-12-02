package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"
)

const (
	browserTimeout    = 2 * time.Minute
	driverGracePeriod = 5 * time.Second
	maxDriverOutput   = 1 << 20
	// driverTimeoutExit is the driver's exit status when Gemini did not finish
	// replying within the driver's own deadline.
	driverTimeoutExit = 124
	// driverSorryExit is the driver's exit status when Google showed its
	// unusual-traffic page instead of Gemini.
	driverSorryExit = 75
)

var inheritedDriverEnv = [...]string{
	"PATH", "HOME", "TMPDIR", "TMP", "TEMP", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
	"USERPROFILE", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "APPDATA", "LOCALAPPDATA",
	"PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432",
	"XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
	"DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS",
}

type browserDriver struct {
	bunPath    string
	scriptPath string
	env        []string
}

func driverFromEnv() (browserDriver, error) {
	bunPath := strings.TrimSpace(os.Getenv("GEMINATION_DRIVER_BUN"))
	scriptPath := strings.TrimSpace(os.Getenv("GEMINATION_DRIVER_PATH"))
	asidePath := strings.TrimSpace(os.Getenv("GEMINATION_ASIDE_BIN"))
	paths := [...]struct{ name, value string }{
		{"GEMINATION_DRIVER_BUN", bunPath},
		{"GEMINATION_DRIVER_PATH", scriptPath},
		{"GEMINATION_ASIDE_BIN", asidePath},
	}
	for _, path := range paths {
		if !filepath.IsAbs(path.value) {
			return browserDriver{}, fmt.Errorf("%s must be an absolute path", path.name)
		}
	}
	profile := strings.TrimSpace(os.Getenv("GEMINATION_ASIDE_PROFILE"))
	account := strings.TrimSpace(os.Getenv("GEMINATION_GOOGLE_ACCOUNT"))
	if profile == "" || account == "" {
		return browserDriver{}, errors.New("GEMINATION_ASIDE_PROFILE and GEMINATION_GOOGLE_ACCOUNT are required")
	}

	env := []string{
		"GEMINATION_ASIDE_BIN=" + asidePath,
		"GEMINATION_ASIDE_PROFILE=" + profile,
		"GEMINATION_GOOGLE_ACCOUNT=" + account,
	}
	for _, key := range inheritedDriverEnv {
		if value, exists := os.LookupEnv(key); exists {
			env = append(env, key+"="+value)
		}
	}
	return browserDriver{bunPath: bunPath, scriptPath: scriptPath, env: env}, nil
}

var (
	errDriverOutputLimit = errors.New("browser driver output exceeded its limit")
	errDriverReply       = errors.New("invalid browser driver reply")
	errDriverTimeout     = fmt.Errorf("browser driver timed out: %w", context.DeadlineExceeded)
	errDriverSorry       = errors.New("google showed its unusual-traffic page")
)

type driverOutput struct {
	buffer   bytes.Buffer
	overflow bool
	cancel   context.CancelFunc
}

func (out *driverOutput) Write(data []byte) (int, error) {
	if len(data) > maxDriverOutput-out.buffer.Len() {
		out.overflow = true
		out.cancel()
		return 0, errDriverOutputLimit
	}
	return out.buffer.Write(data)
}

// driverReply is the browser driver's answer and the number of times it sent
// the prompt to Gemini: 2 when it resent the prompt in a new chat.
type driverReply struct {
	text  string
	sends int
}

// run sends prompt through the browser driver. allowResend lets the driver send
// it once more in a new chat when Gemini keeps no trace of the first send.
func (d browserDriver) run(ctx context.Context, prompt string, allowResend bool) (driverReply, error) {
	input, err := json.Marshal(struct {
		Prompt      string `json:"prompt"`
		AllowResend bool   `json:"allowResend"`
	}{Prompt: prompt, AllowResend: allowResend})
	if err != nil {
		return driverReply{}, fmt.Errorf("encode driver input: %w", err)
	}

	childCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	output := driverOutput{cancel: cancel}
	cmd := exec.CommandContext(childCtx, d.bunPath, "run", "--no-env-file", d.scriptPath)
	cmd.Env = d.env
	cmd.Stdin = bytes.NewReader(input)
	cmd.Stdout = &output
	// Leave stderr connected to the null device. The driver may print browser data.
	cmd.WaitDelay = driverGracePeriod
	if runtime.GOOS != "windows" {
		cmd.Cancel = func() error { return cmd.Process.Signal(syscall.SIGTERM) }
	}
	err = cmd.Run()
	var exit *exec.ExitError
	switch {
	case output.overflow:
		return driverReply{}, errDriverOutputLimit
	case ctx.Err() != nil:
		return driverReply{}, ctx.Err()
	case errors.As(err, &exit) && exit.ExitCode() == driverTimeoutExit:
		return driverReply{}, errDriverTimeout
	case errors.As(err, &exit) && exit.ExitCode() == driverSorryExit:
		return driverReply{}, errDriverSorry
	case err != nil:
		return driverReply{}, fmt.Errorf("run browser driver: %w", err)
	}

	var reply struct {
		Text  *string `json:"text"`
		Sends int     `json:"sends"`
	}
	data := output.buffer.Bytes()
	if !utf8.Valid(data) || strictJSON(data, &reply) != nil || reply.Text == nil || strings.TrimSpace(*reply.Text) == "" ||
		reply.Sends < 1 || reply.Sends > 2 {
		return driverReply{}, errDriverReply
	}
	return driverReply{text: *reply.Text, sends: reply.Sends}, nil
}
