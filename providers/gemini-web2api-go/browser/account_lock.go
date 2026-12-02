package main

import (
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// The picker belongs to the signed-in account, even across different Aside
// profiles and gateway config directories. Store only a digest in the name.
func browserAccountLockPath(account string) (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	if !filepath.IsAbs(home) {
		return "", fmt.Errorf("the browser account lock requires an absolute home directory")
	}
	identity := sha256.Sum256([]byte(strings.ToLower(strings.TrimSpace(account))))
	return filepath.Join(home, ".local", "state", "gemination", "browser-accounts", fmt.Sprintf("%x.lock", identity)), nil
}

func (d browserDriver) acquireAccount() (func(), error) {
	if err := os.MkdirAll(filepath.Dir(d.accountLock), 0o700); err != nil {
		return nil, err
	}
	file, err := tryBrowserAccountLock(d.accountLock)
	if err != nil {
		return nil, err
	}
	// Do not unlink the file: another gateway may already have opened its inode.
	// The kernel releases the lock when the process exits, including on a crash.
	return func() { file.Close() }, nil
}
