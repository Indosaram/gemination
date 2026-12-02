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
	state, err := browserStateDir()
	if err != nil {
		return "", err
	}
	identity := sha256.Sum256([]byte(strings.ToLower(strings.TrimSpace(account))))
	return filepath.Join(state, "gemination", "browser-accounts", fmt.Sprintf("%x.lock", identity)), nil
}

func (d browserDriver) acquireAccount() (*os.File, error) {
	if err := os.MkdirAll(filepath.Dir(d.accountLock), 0o700); err != nil {
		return nil, err
	}
	// Never unlink the lock: a child or another gateway can still hold the inode.
	return tryBrowserAccountLock(d.accountLock)
}
