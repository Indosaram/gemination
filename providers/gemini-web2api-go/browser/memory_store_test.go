package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"
)

var memoryTestKey = sha256.Sum256([]byte("memory-test-key"))

func memoryFixtureEvent(t testing.TB, id, role, text string) memoryEvent {
	t.Helper()
	data, err := json.Marshal(map[string]any{"role": role, "content": text})
	if err != nil {
		t.Fatal(err)
	}
	return memoryEvent{ID: id, Message: data, SourceRefs: []memorySourceRef{{URI: "omp-session:test#" + id, StartLine: 2, EndLine: 2}}}
}

func mustMemoryAppend(t testing.TB, store *memoryStore, session string, events ...memoryEvent) memoryAppendResult {
	t.Helper()
	result, err := store.append(context.Background(), session, events)
	if err != nil {
		t.Fatalf("append: %v", err)
	}
	return result
}

func TestMemoryRawReplayRestartIsolationAndEncryption(t *testing.T) {
	root := t.TempDir()
	store := newMemoryStore(root, memoryTestKey)
	raw := json.RawMessage(` {
 "role": "assistant",
 "content": [{"type":"toolCall","id":"call_한글","name":"read_file","arguments":{"path":"/srv/비밀.go","literal":"line\\nquoted"}}],
 "usage":{"input":17},
 "reasoning":"PRIVATE_REASONING_MARKER",
 "provider_metadata":{"signature":"RAW_METADATA_MARKER"}
} `)
	event := memoryEvent{ID: "native-entry-1", Message: raw, SourceRefs: []memorySourceRef{{URI: "omp-session:session-A#native-entry-1", StartLine: 41, EndLine: 41}}}
	first := mustMemoryAppend(t, store, "session-A", event)
	if first.Appended != 1 || first.Sequence != 1 || first.ArchiveBytes <= 0 {
		t.Fatalf("first = %+v", first)
	}
	restarted := newMemoryStore(root, memoryTestKey)
	again := mustMemoryAppend(t, restarted, "session-A", event, event)
	if again.Appended != 0 || again.Duplicates != 2 || again.Sequence != 1 || again.ArchiveBytes != first.ArchiveBytes {
		t.Fatalf("replay = %+v", again)
	}
	got, err := restarted.read(context.Background(), "session-A", event.ID)
	if err != nil || !bytes.Equal(got.Message, raw) || got.Sequence != 1 || len(got.SourceRefs) != 1 || got.SourceRefs[0] != event.SourceRefs[0] {
		t.Fatalf("raw round-trip = %+v, error = %v", got, err)
	}
	changed := event
	changed.Message = json.RawMessage(`{"role":"assistant","content":"different"}`)
	if _, err := restarted.append(context.Background(), "session-A", []memoryEvent{changed}); !errors.Is(err, errMemoryConflict) {
		t.Fatalf("changed ID error = %v", err)
	}
	for _, other := range []struct {
		store   *memoryStore
		session string
	}{
		{newMemoryStore(root, sha256.Sum256([]byte("different-key"))), "session-A"},
		{restarted, "session-B"},
	} {
		if _, err := other.store.read(context.Background(), other.session, event.ID); !errors.Is(err, errMemoryNotFound) {
			t.Fatalf("isolation error = %v", err)
		}
	}
	if err := filepath.WalkDir(store.dir, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if strings.Contains(path, "session-A") || strings.Contains(path, "native-entry-1") {
			t.Fatalf("raw identity leaked into %s", path)
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
			t.Fatalf("nonprivate memory path %s", path)
		}
		if !entry.IsDir() {
			data, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			for _, marker := range []string{"PRIVATE_REASONING_MARKER", "RAW_METADATA_MARKER", "native-entry-1", "/srv/비밀.go"} {
				if bytes.Contains(data, []byte(marker)) {
					t.Fatalf("plaintext %q leaked at rest", marker)
				}
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestMemoryCheckpointRecoveryDoesNotReviveAbandonedIDs(t *testing.T) {
	root := t.TempDir()
	store := newMemoryStore(root, memoryTestKey)
	base := memoryFixtureEvent(t, "base", "user", "committed base")
	mustMemoryAppend(t, store, "s", base)
	checkpointPath := filepath.Join(store.sessionDir("s"), "committed")
	checkpoint, err := os.ReadFile(checkpointPath)
	if err != nil {
		t.Fatal(err)
	}
	abandoned := memoryFixtureEvent(t, "abandoned", "tool", strings.Repeat("ABANDONED_UNIQUE a longer raw output; ", 4000))
	mustMemoryAppend(t, store, "s", abandoned)
	// Simulate a crash after files and ID pointers were durable but before
	// publishing this append's checkpoint.
	if err := memoryWriteAtomic(checkpointPath, checkpoint); err != nil {
		t.Fatal(err)
	}
	restarted := newMemoryStore(root, memoryTestKey)
	replacement := memoryFixtureEvent(t, "replacement", "assistant", "short replacement")
	result := mustMemoryAppend(t, restarted, "s", replacement)
	if result.Sequence != 2 {
		t.Fatalf("recovered sequence = %d", result.Sequence)
	}
	if _, err := restarted.read(context.Background(), "s", "abandoned"); !errors.Is(err, errMemoryNotFound) {
		t.Fatalf("abandoned ID = %v", err)
	}
	search, err := restarted.search(context.Background(), "s", "ABANDONED_UNIQUE", 2048, 4)
	if err != nil || len(search.Hits) != 0 {
		t.Fatalf("abandoned postings = %+v, %v", search, err)
	}
	result = mustMemoryAppend(t, restarted, "s", abandoned)
	if result.Appended != 1 || result.Duplicates != 0 || result.Sequence != 3 {
		t.Fatalf("reappend = %+v", result)
	}
	actual, err := restarted.read(context.Background(), "s", "abandoned")
	if err != nil || !bytes.Equal(actual.Message, abandoned.Message) {
		t.Fatalf("reappended event = %v", err)
	}
}

func TestMemoryIncompleteTailAndCommittedCorruption(t *testing.T) {
	t.Run("uncommitted tail", func(t *testing.T) {
		root := t.TempDir()
		store := newMemoryStore(root, memoryTestKey)
		mustMemoryAppend(t, store, "s", memoryFixtureEvent(t, "one", "user", "durable needle"))
		for _, name := range []string{"events.log", "events.idx"} {
			file, err := os.OpenFile(filepath.Join(store.sessionDir("s"), name), os.O_WRONLY|os.O_APPEND, 0)
			if err != nil {
				t.Fatal(err)
			}
			_, err = file.Write([]byte("incomplete interrupted bytes"))
			file.Close()
			if err != nil {
				t.Fatal(err)
			}
		}
		restarted := newMemoryStore(root, memoryTestKey)
		search, err := restarted.search(context.Background(), "s", "needle", 2048, 4)
		if err != nil || len(search.Hits) != 1 {
			t.Fatalf("tail recovery = %+v, %v", search, err)
		}
		status, err := restarted.status(context.Background(), "s")
		if err != nil || status.Sequence != 1 {
			t.Fatalf("status = %+v, %v", status, err)
		}
		info, err := os.Stat(filepath.Join(store.sessionDir("s"), "events.log"))
		if err != nil || info.Size() != status.ArchiveBytes {
			t.Fatalf("recovered archive size = %v, %v", info, err)
		}
	})
	for _, target := range []string{"archive", "checkpoint", "postings"} {
		t.Run(target, func(t *testing.T) {
			root := t.TempDir()
			store := newMemoryStore(root, memoryTestKey)
			mustMemoryAppend(t, store, "s", memoryFixtureEvent(t, "one", "user", "CORRUPTION_NEEDLE original evidence"))
			path := filepath.Join(store.sessionDir("s"), "events.log")
			if target == "checkpoint" {
				path = filepath.Join(store.sessionDir("s"), "committed")
			}
			if target == "postings" {
				key := memoryDerive(store.key, "session-key\x00s")
				hash := memoryTokenHash(key, "term", "corruption_needle")
				path = filepath.Join(store.sessionDir("s"), "index", fmt.Sprintf("%02x.postings", int(hash[0])%memoryIndexBuckets))
			}
			data, err := os.ReadFile(path)
			if err != nil || len(data) < 10 {
				t.Fatalf("read corrupt target = %v", err)
			}
			data[len(data)-3] ^= 0x80
			if err := os.WriteFile(path, data, 0o600); err != nil {
				t.Fatal(err)
			}
			restarted := newMemoryStore(root, memoryTestKey)
			if target == "postings" {
				_, err = restarted.search(context.Background(), "s", "CORRUPTION_NEEDLE", 2048, 4)
			} else {
				_, err = restarted.read(context.Background(), "s", "one")
			}
			if !errors.Is(err, errMemoryCorrupt) {
				t.Fatalf("committed %s corruption was accepted: %v", target, err)
			}
		})
	}
}

func TestMemoryConcurrentWritersAndCancellation(t *testing.T) {
	root := t.TempDir()
	shared := memoryFixtureEvent(t, "shared", "user", "one source event")
	const writers = 8
	var wg sync.WaitGroup
	errorsOut := make(chan error, writers)
	for i := range writers {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			store := newMemoryStore(root, memoryTestKey)
			own := memoryFixtureEvent(t, fmt.Sprintf("writer-%d", i), "assistant", fmt.Sprintf("writer evidence %d", i))
			_, err := store.append(context.Background(), "s", []memoryEvent{shared, own})
			errorsOut <- err
		}(i)
	}
	wg.Wait()
	close(errorsOut)
	for err := range errorsOut {
		if err != nil {
			t.Fatal(err)
		}
	}
	store := newMemoryStore(root, memoryTestKey)
	status, err := store.status(context.Background(), "s")
	if err != nil || status.Sequence != writers+1 {
		t.Fatalf("concurrent status = %+v, %v", status, err)
	}
	lease, err := tryBrowserAccountLock(filepath.Join(store.sessionDir("s"), "session.lock"))
	if err != nil {
		t.Fatal(err)
	}
	defer lease.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Millisecond)
	defer cancel()
	if _, err := store.status(ctx, "s"); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("lock cancellation = %v", err)
	}
	mustMemoryAppend(t, store, "other-session", shared)
}

func TestMemoryTailBudgetAndDeltaOnlyAppend(t *testing.T) {
	root := t.TempDir()
	store := newMemoryStore(root, memoryTestKey)
	first := memoryFixtureEvent(t, "first", "user", "first")
	second := memoryFixtureEvent(t, "second", "assistant", strings.Repeat("large ", 1000))
	mustMemoryAppend(t, store, "s", first)
	before, err := os.ReadFile(filepath.Join(store.sessionDir("s"), "events.log"))
	if err != nil {
		t.Fatal(err)
	}
	mustMemoryAppend(t, store, "s", second)
	after, err := os.ReadFile(filepath.Join(store.sessionDir("s"), "events.log"))
	if err != nil || !bytes.HasPrefix(after, before) || len(after) <= len(before) {
		t.Fatalf("archive did not append a delta: %v", err)
	}
	tail, err := store.tail(context.Background(), "s", 8, 512)
	if err != nil || len(tail.Events) != 0 || !tail.Truncated || tail.Sequence != 2 {
		t.Fatalf("partial event leaked from tail = %+v, %v", tail, err)
	}
	tail, err = store.tail(context.Background(), "s", 8, 8192)
	if err != nil || len(tail.Events) != 2 || tail.Events[0].ID != "first" || tail.Events[1].ID != "second" || tail.Truncated {
		t.Fatalf("ordered full tail = %+v, %v", tail, err)
	}
}

func TestMemoryInputAndFilesystemBoundaries(t *testing.T) {
	root := t.TempDir()
	store := newMemoryStore(root, memoryTestKey)
	invalid := []memoryEvent{
		{ID: "", Message: json.RawMessage(`{"role":"user","content":"x"}`)},
		{ID: "bad\x00id", Message: json.RawMessage(`{"role":"user","content":"x"}`)},
		{ID: "bad-json", Message: json.RawMessage("{")},
		{ID: "bad-role", Message: json.RawMessage(`{"role":"admin","content":"x"}`)},
		{ID: "bad-utf8", Message: append([]byte(`{"role":"user","content":"`), 0xff)},
	}
	for _, event := range invalid {
		if _, err := store.append(context.Background(), "s", []memoryEvent{event}); !errors.Is(err, errMemoryInvalid) {
			t.Fatalf("invalid input accepted: %v", err)
		}
	}
	if _, err := store.append(context.Background(), "s", make([]memoryEvent, maxMemoryBatchEvents+1)); !errors.Is(err, errMemoryInvalid) {
		t.Fatalf("batch cap = %v", err)
	}
	if runtime.GOOS != "windows" {
		mustMemoryAppend(t, store, "s", memoryFixtureEvent(t, "one", "user", "evidence"))
		outside := filepath.Join(root, "outside")
		if err := os.WriteFile(outside, []byte("must not touch"), 0o600); err != nil {
			t.Fatal(err)
		}
		logPath := filepath.Join(store.sessionDir("s"), "events.log")
		if err := os.Remove(logPath); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outside, logPath); err != nil {
			t.Fatal(err)
		}
		if _, err := store.status(context.Background(), "s"); !errors.Is(err, errMemoryUnavailable) {
			t.Fatalf("symlink accepted: %v", err)
		}
		data, _ := os.ReadFile(outside)
		if string(data) != "must not touch" {
			t.Fatal("external link target modified")
		}
	}
}

func TestMemoryCacheRemainsBounded(t *testing.T) {
	store := newMemoryStore(t.TempDir(), memoryTestKey)
	for i := range 24 {
		event := memoryFixtureEvent(t, fmt.Sprintf("event-%d", i), "tool", strings.Repeat("payload ", 16000))
		mustMemoryAppend(t, store, "s", event)
		if _, err := store.read(context.Background(), "s", event.ID); err != nil {
			t.Fatal(err)
		}
	}
	if store.cacheBytes > memoryHotCacheBytes || len(store.cache) > 32 {
		t.Fatalf("cache = %d bytes / %d events", store.cacheBytes, len(store.cache))
	}
	result, err := store.search(context.Background(), "s", "payload", 1024, 3)
	if err != nil || result.Bytes > 1024 {
		t.Fatalf("bounded search = %+v, %v", result, err)
	}
	for _, hit := range result.Hits {
		if !utf8.ValidString(hit.Excerpt) {
			t.Fatal("invalid UTF-8 excerpt")
		}
	}
}
