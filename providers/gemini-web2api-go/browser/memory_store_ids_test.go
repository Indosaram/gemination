package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func memoryTestIDPath(t testing.TB, store *memoryStore, sessionID, eventID string) string {
	t.Helper()
	var path string
	err := store.withSession(context.Background(), sessionID, false, func(session *memorySession) error {
		path, _ = session.idPath(eventID)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return path
}

func TestMemoryLostIDCacheRestoresEmptyAndTextSourcesWithoutDuplicates(t *testing.T) {
	root := t.TempDir()
	store := newMemoryStore(root, memoryTestKey)
	events := []memoryEvent{
		memoryFixtureEvent(t, "first", "user", "kept original source"),
		{ID: "ID_ONLY_PRIVATE_SENTINEL", Message: json.RawMessage(`{"role":"assistant","content":[{"type":"thinking","thinking":"HIDDEN_BODY_SENTINEL"}]}`)},
		memoryFixtureEvent(t, "last", "assistant", "last source"),
	}
	first := mustMemoryAppend(t, store, "s", events...)
	// A power loss may discard every unsynced cache file and even its shard
	// directories. The committed markers must still make retries idempotent.
	if err := os.RemoveAll(filepath.Join(store.sessionDir("s"), "ids")); err != nil {
		t.Fatal(err)
	}
	restarted := newMemoryStore(root, memoryTestKey)
	replay := mustMemoryAppend(t, restarted, "s", events...)
	if replay.Appended != 0 || replay.Duplicates != len(events) || replay.Sequence != first.Sequence || replay.ArchiveBytes != first.ArchiveBytes {
		t.Fatalf("lost-cache replay = %+v; original = %+v", replay, first)
	}
	for _, event := range events {
		actual, err := restarted.read(context.Background(), "s", event.ID)
		if err != nil || !bytes.Equal(actual.Message, event.Message) {
			t.Fatalf("lost-cache source %q = %v", event.ID, err)
		}
	}
	for _, query := range []string{"ID_ONLY_PRIVATE_SENTINEL", "HIDDEN_BODY_SENTINEL"} {
		search, err := restarted.search(context.Background(), "s", query, 2048, 4)
		if err != nil || len(search.Hits) != 0 {
			t.Fatalf("identity/hidden marker became a lexical hit: %+v, %v", search, err)
		}
	}
	next := mustMemoryAppend(t, restarted, "s", memoryFixtureEvent(t, "after-loss", "user", "new delta"))
	if next.Sequence != first.Sequence+1 {
		t.Fatalf("sequence after cache loss = %d", next.Sequence)
	}
}

func TestMemoryCorruptAndUncommittedIDCacheUseAuthenticatedSources(t *testing.T) {
	for _, mode := range []string{"corrupt", "uncommitted"} {
		t.Run(mode, func(t *testing.T) {
			root := t.TempDir()
			store := newMemoryStore(root, memoryTestKey)
			event := memoryFixtureEvent(t, "one", "user", "trusted original")
			mustMemoryAppend(t, store, "s", event)
			path := memoryTestIDPath(t, store, "s", "one")
			if mode == "corrupt" {
				data, err := os.ReadFile(path)
				if err != nil {
					t.Fatal(err)
				}
				data[len(data)/2] ^= 0x44
				if err := os.WriteFile(path, data, 0o600); err != nil {
					t.Fatal(err)
				}
			} else {
				err := store.withSession(context.Background(), "s", false, func(session *memorySession) error {
					pointer, err := session.pointerAt(1)
					if err != nil {
						return err
					}
					pointer.Sequence = 2
					_, name := session.idPath("one")
					sealed, err := memorySeal(session.key, session.aad("id/"+name), memoryEncodePointer(pointer))
					if err != nil {
						return err
					}
					return memoryWriteIDCache(path, sealed)
				})
				if err != nil {
					t.Fatal(err)
				}
			}
			restarted := newMemoryStore(root, memoryTestKey)
			got, err := restarted.read(context.Background(), "s", "one")
			if err != nil || !bytes.Equal(got.Message, event.Message) || got.Sequence != 1 {
				t.Fatalf("cache recovery = %+v, %v", got, err)
			}
			replay := mustMemoryAppend(t, restarted, "s", event)
			if replay.Appended != 0 || replay.Duplicates != 1 || replay.Sequence != 1 {
				t.Fatalf("cache recovery replay = %+v", replay)
			}
		})
	}
}

func TestMemoryIDCacheRecoveryChecksFreshArchiveAndCommittedMarker(t *testing.T) {
	for _, target := range []string{"archive", "marker"} {
		t.Run(target, func(t *testing.T) {
			store := newMemoryStore(t.TempDir(), memoryTestKey)
			event := memoryEvent{ID: "empty", Message: json.RawMessage(`{"role":"assistant","content":[]}`)}
			mustMemoryAppend(t, store, "s", event)
			if _, err := store.read(context.Background(), "s", "empty"); err != nil {
				t.Fatal(err)
			}
			cachePath := memoryTestIDPath(t, store, "s", "empty")
			path := filepath.Join(store.sessionDir("s"), "events.log")
			if target == "marker" {
				err := store.withSession(context.Background(), "s", false, func(session *memorySession) error {
					hash := memoryTokenHash(session.key, "source-id", "empty")
					path = session.indexPath(int(hash[0]) % memoryIndexBuckets)
					return nil
				})
				if err != nil {
					t.Fatal(err)
				}
			}
			data, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			data[len(data)-1] ^= 0x40
			if err := os.WriteFile(path, data, 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.Remove(cachePath); err != nil {
				t.Fatal(err)
			}
			// Reuse the same store deliberately: an already warm raw cache must
			// not substitute for fresh source verification during ID recovery.
			if _, err := store.read(context.Background(), "s", "empty"); !errors.Is(err, errMemoryCorrupt) {
				t.Fatalf("%s source corruption accepted: %v", target, err)
			}
			if _, err := store.append(context.Background(), "s", []memoryEvent{event}); !errors.Is(err, errMemoryCorrupt) {
				t.Fatalf("%s replay bypassed corruption: %v", target, err)
			}
		})
	}
}

func TestMemoryReservedMarkerIsNeverReturnedAsLexicalEvidence(t *testing.T) {
	store := newMemoryStore(t.TempDir(), memoryTestKey)
	mustMemoryAppend(t, store, "s", memoryEvent{ID: "hidden", Message: json.RawMessage(`{"role":"assistant","content":[]}`)})
	err := store.withSession(context.Background(), "s", false, func(session *memorySession) error {
		writer := newMemoryIndexWriter(session)
		defer writer.close()
		// An authenticated reserved record must remain nonlexical even if its
		// token bytes happen to equal a query term's hash.
		if err := writer.post(memoryTokenHash(session.key, "term", "needle"), memoryTokenHash(session.key, "event-id", "hidden"),
			1, memoryIDMarkerField, 0, 0); err != nil {
			return err
		}
		if err := writer.finish(); err != nil {
			return err
		}
		return session.saveCheckpoint()
	})
	if err != nil {
		t.Fatal(err)
	}
	search, err := store.search(context.Background(), "s", "needle", 2048, 4)
	if err != nil || len(search.Hits) != 0 {
		t.Fatalf("reserved marker leaked = %+v, %v", search, err)
	}
}

func TestMemoryMissingMarkerFormatFailsClosed(t *testing.T) {
	store := newMemoryStore(t.TempDir(), memoryTestKey)
	mustMemoryAppend(t, store, "s", memoryFixtureEvent(t, "one", "user", "source"))
	err := store.withSession(context.Background(), "s", false, func(session *memorySession) error {
		session.checkpoint.Version = 1
		return session.saveCheckpoint()
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.status(context.Background(), "s"); !errors.Is(err, errMemoryCorrupt) {
		t.Fatalf("pre-marker storage format accepted: %v", err)
	}
}
