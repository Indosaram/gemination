package main

import (
	"errors"
	"path/filepath"
	"testing"
)

func TestAccountLockAcrossGatewayInstances(t *testing.T) {
	root := t.TempDir()
	first, err := browserAccountLockPath("Owner@Example.org")
	if err != nil {
		t.Fatal(err)
	}
	second, err := browserAccountLockPath("owner@example.org")
	if err != nil || first != second {
		t.Fatal("account case must not create a separate lock", err)
	}
	driver := browserDriver{accountLock: filepath.Join(root, filepath.Base(first))}
	release, err := driver.acquireAccount()
	if err != nil {
		t.Fatal(err)
	}
	if other, err := (browserDriver{accountLock: driver.accountLock}).acquireAccount(); !errors.Is(err, errDriverBusy) {
		if other != nil {
			other()
		}
		release()
		t.Fatalf("second gateway was not busy: %v", err)
	}
	release()
	release, err = driver.acquireAccount()
	if err != nil {
		t.Fatalf("gateway could not acquire released account: %v", err)
	}
	release()
}
