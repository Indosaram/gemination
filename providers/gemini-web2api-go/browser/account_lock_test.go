package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestAccountLockAcrossGatewayInstances(t *testing.T) {
	root := t.TempDir()
	t.Setenv("HOME", "")
	t.Setenv("USERPROFILE", "")
	t.Setenv("XDG_STATE_HOME", root)
	first, err := browserAccountLockPath("Owner@Example.org")
	if err != nil {
		t.Fatal(err)
	}
	second, err := browserAccountLockPath("owner@example.org")
	if err != nil || first != second {
		t.Fatal("account case must not create a separate lock", err)
	}
	if filepath.Dir(first) != filepath.Join(root, "gemination", "browser-accounts") {
		t.Fatalf("unexpected account lock location: %q", first)
	}
	driver := browserDriver{accountLock: first}
	lease, err := driver.acquireAccount()
	if err != nil {
		t.Fatal(err)
	}
	if other, err := (browserDriver{accountLock: driver.accountLock}).acquireAccount(); !errors.Is(err, errDriverBusy) {
		if other != nil {
			other.Close()
		}
		lease.Close()
		t.Fatalf("second gateway was not busy: %v", err)
	}
	lease.Close()
	lease, err = driver.acquireAccount()
	if err != nil {
		t.Fatalf("gateway could not acquire released account: %v", err)
	}
	lease.Close()
}

// The driver is still alive after the gateway's copy of the handle is closed.
// Another gateway must wait until the driver itself finishes restoring the picker.
func TestAccountLockHeldByCleaningDriver(t *testing.T) {
	if os.Getenv("GEMINATION_LEASE_TEST_CHILD") == "1" {
		fmt.Println("ready")
		_, err := io.Copy(io.Discard, os.Stdin)
		if err != nil {
			t.Fatal(err)
		}
		return
	}
	driver := browserDriver{accountLock: filepath.Join(t.TempDir(), "account.lock")}
	lease, err := driver.acquireAccount()
	if err != nil {
		t.Fatal(err)
	}
	defer lease.Close()
	program, err := exec.LookPath("bun")
	args := []string{"--no-env-file", "-e", `process.stdout.write("ready\n"); await Bun.stdin.text();`}
	if err != nil {
		// Keep the OS lock test runnable for a Go-only installation.
		program, err = os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		args = []string{"-test.run=^TestAccountLockHeldByCleaningDriver$"}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, program, args...)
	cmd.Env = append(os.Environ(), "GEMINATION_LEASE_TEST_CHILD=1", "GORACE=atexit_sleep_ms=0")
	input, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	defer input.Close()
	output, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := startWithAccountLock(cmd, lease); err != nil {
		t.Fatal(err)
	}
	ready, err := bufio.NewReader(output).ReadString('\n')
	if err != nil || strings.TrimSpace(ready) != "ready" {
		t.Fatalf("driver did not start: %q, %v", ready, err)
	}
	if err := lease.Close(); err != nil {
		t.Fatal(err)
	}
	if other, err := driver.acquireAccount(); !errors.Is(err, errDriverBusy) {
		if other != nil {
			other.Close()
		}
		t.Fatalf("another gateway acquired the account during cleanup: %v", err)
	}
	input.Close()
	if err := cmd.Wait(); err != nil {
		t.Fatal(err)
	}
	other, err := driver.acquireAccount()
	if err != nil {
		t.Fatal(err)
	}
	other.Close()
}
