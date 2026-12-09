package main

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestMemoryDarwinSystemAliasPolicy(t *testing.T) {
	for _, tc := range []struct {
		path, target string
		allowed      bool
	}{
		{"/var", "private/var", true},
		{"/var", "/private/var", true},
		{"/tmp", "private/tmp", true},
		{"/tmp", "/private/tmp", true},
		{"/var", "/private/tmp", false},
		{"/tmp", "/var/tmp", false},
		{"/var", "/attacker/var", false},
		{"/var", "./private/var", false},
		{"/var", "/private/var/..", false},
		{"/var/folders", "/private/var/folders", false},
		{"/home/user/var", "/private/var", false},
		{"/home/user/tmp", "private/tmp", false},
		{"/var-other", "/private/var-other", false},
		{"/etc", "/private/etc", false},
	} {
		if got := memoryDarwinSystemAlias(tc.path, tc.target); got != tc.allowed {
			t.Errorf("alias %q -> %q accepted = %t, want %t", tc.path, tc.target, got, tc.allowed)
		}
	}
}

func TestMemoryRejectsLinkedStateRootsAndParents(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("creating a Windows symbolic link requires additional privileges")
	}
	for _, name := range []string{"state", "var", "tmp"} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			target := filepath.Join(root, "outside")
			if err := os.Mkdir(target, 0o700); err != nil {
				t.Fatal(err)
			}
			link := filepath.Join(root, name)
			if err := os.Symlink(target, link); err != nil {
				t.Fatal(err)
			}
			for _, stateDir := range []string{link, filepath.Join(link, "nested-state")} {
				store := newMemoryStore(stateDir, memoryTestKey)
				_, err := store.append(context.Background(), "s", []memoryEvent{memoryFixtureEvent(t, "one", "user", "private evidence")})
				if !errors.Is(err, errMemoryUnavailable) {
					t.Fatalf("linked state path %q accepted: %v", stateDir, err)
				}
			}
			entries, err := os.ReadDir(target)
			if err != nil || len(entries) != 0 {
				t.Fatalf("link target changed: %v, %v", entries, err)
			}
		})
	}
}

func TestMemoryDarwinSystemAliasRoundTrip(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("exercises the real macOS /var and /tmp system aliases")
	}
	for _, base := range []string{"/var/tmp", "/tmp"} {
		t.Run(base, func(t *testing.T) {
			root, err := os.MkdirTemp(base, "gemination-memory-system-alias-")
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.RemoveAll(root) })
			store := newMemoryStore(root, memoryTestKey)
			event := memoryFixtureEvent(t, "native-source", "user", "시스템 경로 evidence")
			mustMemoryAppend(t, store, "s", event)
			canonical := newMemoryStore("/private"+root, memoryTestKey)
			read, err := canonical.read(context.Background(), "s", event.ID)
			if err != nil || !bytes.Equal(read.Message, event.Message) {
				t.Fatalf("canonical read differs: %+v, %v", read, err)
			}
			if replay := mustMemoryAppend(t, canonical, "s", event); replay.Appended != 0 || replay.Duplicates != 1 || replay.Sequence != 1 {
				t.Fatalf("alias created a separate archive: %+v", replay)
			}
		})
	}
}
