package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"time"
)

type persistedReceipt struct {
	KeyHex      string `json:"keyHex"`
	ID          string `json:"id"`
	Turns       int    `json:"turns"`
	ReplyHash   string `json:"replyHash"`
	PromptBytes int    `json:"promptBytes,omitempty"`
	Expires     string `json:"expires"`
}

// continuationStorePath stores only salted cryptographic hashes and opaque
// Gemini chat IDs per account lock, keeping raw prompts and addresses off disk.
func continuationStorePath(stateDir, accountLock string) string {
	if stateDir == "" || accountLock == "" {
		return ""
	}
	digest := sha256.Sum256([]byte(accountLock))
	return filepath.Join(stateDir, "gemination", "continuations", fmt.Sprintf("%x.json", digest))
}

func loadContinuationCache(path string, now time.Time) continuationCache {
	if path == "" {
		return nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			slog.Warn("Unable to read continuation cache; starting fresh", "error", err)
		}
		return nil
	}
	var records []persistedReceipt
	if json.Unmarshal(data, &records) != nil {
		return nil
	}
	cache := make(continuationCache, 0, min(len(records), maxContinuationReceipts))
	for _, record := range records {
		rawKey, err := hex.DecodeString(record.KeyHex)
		expires, timeErr := time.Parse(time.RFC3339Nano, record.Expires)
		if err != nil || len(rawKey) != len(continuationKey{}) || timeErr != nil || !now.Before(expires) {
			continue
		}
		if !savedConversationID.MatchString(record.ID) || record.Turns < 1 || record.Turns >= maxConversationTurns {
			continue
		}
		if rawHash, err := hex.DecodeString(record.ReplyHash); err != nil || len(rawHash) != sha256.Size {
			continue
		}
		var key continuationKey
		copy(key[:], rawKey)
		cache = append(cache, continuationReceipt{
			browserContinuation: browserContinuation{
				browserConversation: browserConversation{ID: record.ID, Turns: record.Turns},
				ReplyHash:           record.ReplyHash,
			},
			key:         key,
			promptBytes: record.PromptBytes,
			expires:     expires,
		})
	}
	if len(cache) > maxContinuationReceipts {
		cache = cache[len(cache)-maxContinuationReceipts:]
	}
	return cache
}

func saveContinuationCache(path string, cache continuationCache, now time.Time) {
	if path == "" {
		return
	}
	records := make([]persistedReceipt, 0, len(cache))
	for _, entry := range cache {
		if !now.Before(entry.expires) {
			continue
		}
		records = append(records, persistedReceipt{
			KeyHex:      hex.EncodeToString(entry.key[:]),
			ID:          entry.ID,
			Turns:       entry.Turns,
			ReplyHash:   entry.ReplyHash,
			PromptBytes: entry.promptBytes,
			Expires:     entry.expires.UTC().Format(time.RFC3339Nano),
		})
	}
	if err := writeJSONAtomic(path, records); err != nil {
		slog.Warn("Continuation cache could not be persisted", "error", err)
	}
}

func writeJSONAtomic(path string, value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return fmt.Errorf("encode state: %w", err)
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create state dir: %w", err)
	}
	tmp, err := os.CreateTemp(dir, ".state-*")
	if err != nil {
		return fmt.Errorf("create temp file: %w", err)
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("write temp file: %w", err)
	}
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("chmod temp file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close temp file: %w", err)
	}
	if err := renameWithRetry(tmpName, path); err != nil {
		return fmt.Errorf("publish state file: %w", err)
	}
	cleanup = false
	return nil
}

func renameWithRetry(src, dst string) error {
	var err error
	for attempt := range 4 {
		err = os.Rename(src, dst)
		if err == nil {
			return nil
		}
		if attempt < 3 {
			time.Sleep(20 * time.Millisecond)
		}
	}
	return err
}
