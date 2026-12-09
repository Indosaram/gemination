package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"
)

type memoryCacheEntry struct {
	key   string
	event memoryStoredEvent
	bytes int
}

type memoryStore struct {
	dir        string
	key        [sha256.Size]byte
	mu         sync.Mutex
	cache      []memoryCacheEntry
	cacheBytes int
}

type memorySession struct {
	store      *memoryStore
	dir        string
	key        [sha256.Size]byte
	checkpoint memoryCheckpoint
}

func newMemoryStore(stateDir string, namespace [sha256.Size]byte) *memoryStore {
	key := memoryDerive(namespace, "gemination/local-memory/v1")
	store := &memoryStore{key: key}
	if stateDir != "" {
		name := memoryDerive(key, "namespace")
		store.dir = filepath.Join(stateDir, "gemination", "memory", memoryHex(name))
	}
	return store
}

func memoryValidID(id string) bool {
	if strings.TrimSpace(id) == "" || len(id) > 512 || !utf8.ValidString(id) {
		return false
	}
	for _, r := range id {
		if unicode.IsControl(r) {
			return false
		}
	}
	return true
}

func memoryValidateEvent(event memoryEvent) error {
	if !memoryValidID(event.ID) || len(event.Message) == 0 || len(event.Message) > maxMemoryEventBytes ||
		!utf8.Valid(event.Message) || !json.Valid(event.Message) || len(event.SourceRefs) > 32 {
		return errMemoryInvalid
	}
	if _, err := memoryExtract(event.Message); err != nil {
		return err
	}
	for _, ref := range event.SourceRefs {
		if ref.URI == "" || len(ref.URI) > 4096 || !utf8.ValidString(ref.URI) || ref.StartLine < 0 ||
			ref.EndLine < ref.StartLine || strings.ContainsAny(ref.URI, "\x00\r\n") {
			return errMemoryInvalid
		}
	}
	return nil
}

func (s *memoryStore) sessionDir(sessionID string) string {
	return filepath.Join(s.dir, memoryHex(memoryDerive(s.key, "session\x00"+sessionID)))
}

func (s *memoryStore) withSession(ctx context.Context, sessionID string, create bool, fn func(*memorySession) error) error {
	if s == nil || s.dir == "" {
		return errMemoryUnavailable
	}
	if !memoryValidID(sessionID) {
		return errMemoryInvalid
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := memoryPrivateDir(s.dir, create); err != nil {
		if !create && errors.Is(err, os.ErrNotExist) {
			return errMemoryNotFound
		}
		return err
	}
	dir := s.sessionDir(sessionID)
	if err := memoryPrivateDir(dir, create); err != nil {
		if !create && errors.Is(err, os.ErrNotExist) {
			return errMemoryNotFound
		}
		return err
	}
	lockPath := filepath.Join(dir, "session.lock")
	if err := memoryRejectSymlinks(lockPath); err != nil {
		return err
	}
	var lease *os.File
	for {
		var err error
		lease, err = tryBrowserAccountLock(lockPath)
		if err == nil {
			break
		}
		if !errors.Is(err, errDriverBusy) {
			return err
		}
		timer := time.NewTimer(10 * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
	}
	defer lease.Close()
	if info, err := lease.Stat(); err != nil || !info.Mode().IsRegular() || runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
		return errMemoryUnavailable
	}
	session := &memorySession{store: s, dir: dir, key: memoryDerive(s.key, "session-key\x00"+sessionID)}
	if err := session.loadCheckpoint(create); err != nil {
		return err
	}
	if err := session.recover(); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return fn(session)
}

func (s *memorySession) aad(kind string) string {
	return "gemination-memory/v1/" + filepath.Base(s.dir) + "/" + kind
}

func (s *memorySession) loadCheckpoint(create bool) error {
	data, err := memoryReadSmall(filepath.Join(s.dir, "committed"), 16<<10)
	if errors.Is(err, os.ErrNotExist) {
		// A zero checkpoint is durable before the first append. A missing
		// checkpoint with existing data is ambiguous and fails closed.
		for _, name := range []string{"events.log", "events.idx"} {
			if info, statErr := os.Lstat(filepath.Join(s.dir, name)); statErr == nil && info.Size() != 0 {
				return errMemoryCorrupt
			} else if statErr != nil && !errors.Is(statErr, os.ErrNotExist) {
				return statErr
			}
		}
		s.checkpoint = memoryCheckpoint{Version: memoryStorageVersion}
		if create {
			return s.saveCheckpoint()
		}
		return nil
	}
	if err != nil {
		return err
	}
	plain, err := memoryOpenSealed(s.key, s.aad("checkpoint"), data)
	if err != nil || json.Unmarshal(plain, &s.checkpoint) != nil {
		return errMemoryCorrupt
	}
	cp := s.checkpoint
	if cp.Version != memoryStorageVersion || cp.ArchiveBytes < 0 || cp.Sequence > uint64((1<<63-1)/memoryTailRecordBytes) ||
		cp.Sequence == 0 && cp.ArchiveBytes != 0 || cp.Sequence > 0 && cp.ArchiveBytes < memoryFrameHeaderBytes {
		return errMemoryCorrupt
	}
	for _, size := range cp.IndexBytes {
		if size < 0 {
			return errMemoryCorrupt
		}
	}
	return nil
}

func (s *memorySession) saveCheckpoint() error {
	data, err := json.Marshal(s.checkpoint)
	if err != nil {
		return err
	}
	sealed, err := memorySeal(s.key, s.aad("checkpoint"), data)
	if err != nil {
		return err
	}
	return memoryWriteAtomic(filepath.Join(s.dir, "committed"), sealed)
}

func (s *memorySession) indexPath(bucket int) string {
	return filepath.Join(s.dir, "index", fmt.Sprintf("%02x.postings", bucket))
}

func memoryRecoverFile(path string, committed int64) error {
	file, err := memoryOpenFile(path, os.O_RDWR, false)
	if errors.Is(err, os.ErrNotExist) && committed == 0 {
		return nil
	}
	if err != nil {
		return err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return err
	}
	if info.Size() < committed {
		return errMemoryCorrupt
	}
	if info.Size() > committed {
		// Everything past the durable checkpoint is uncommitted, regardless
		// of whether the interrupted final write happened to finish its frame.
		if err := file.Truncate(committed); err != nil {
			return err
		}
		return file.Sync()
	}
	return nil
}

func (s *memorySession) recover() error {
	if err := memoryRecoverFile(filepath.Join(s.dir, "events.log"), s.checkpoint.ArchiveBytes); err != nil {
		return err
	}
	if err := memoryRecoverFile(filepath.Join(s.dir, "events.idx"), int64(s.checkpoint.Sequence)*memoryTailRecordBytes); err != nil {
		return err
	}
	for bucket, size := range s.checkpoint.IndexBytes {
		if err := memoryRecoverFile(s.indexPath(bucket), size); err != nil {
			return err
		}
	}
	if s.checkpoint.Sequence == 0 {
		return nil
	}
	last, err := s.pointerAt(s.checkpoint.Sequence)
	if err != nil || last.Offset+int64(last.Size) != s.checkpoint.ArchiveBytes {
		return errMemoryCorrupt
	}
	archive, err := memoryOpenFile(filepath.Join(s.dir, "events.log"), os.O_RDONLY, false)
	if err != nil {
		return err
	}
	defer archive.Close()
	header := make([]byte, memoryFrameHeaderBytes)
	if _, err := archive.ReadAt(header, last.Offset); err != nil || string(header[:4]) != "GMM1" || !hmac.Equal(header[8:40], last.Digest[:]) {
		return errMemoryCorrupt
	}
	return nil
}

func (s *memorySession) idPath(id string) (string, string) {
	name := memoryHex(memoryDerive(s.key, "event-id\x00"+id))
	return filepath.Join(s.dir, "ids", name[:2], name+".ref"), name
}

func (s *memorySession) cachedPointerForID(id string) (*memoryPointer, error) {
	path, name := s.idPath(id)
	data, err := memoryReadSmall(path, memoryTailRecordBytes)
	if errors.Is(err, os.ErrNotExist) || errors.Is(err, errMemoryCorrupt) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	plain, err := memoryOpenSealed(s.key, s.aad("id/"+name), data)
	if errors.Is(err, errMemoryCorrupt) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	pointer, err := memoryDecodePointer(plain)
	if errors.Is(err, errMemoryCorrupt) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if pointer.Sequence > s.checkpoint.Sequence {
		return nil, nil
	}
	canonical, err := s.pointerAt(pointer.Sequence)
	if err != nil {
		return nil, err
	}
	if canonical != pointer {
		// A crash may leave an ID pointer beyond the old checkpoint. After
		// that sequence is reused, only the committed sequence index is
		// authoritative; the abandoned pointer must not become a duplicate.
		return nil, nil
	}
	if err := memoryValidatePointer(pointer, s.checkpoint); err != nil {
		return nil, err
	}
	return &pointer, nil
}

func (s *memorySession) pointerAt(sequence uint64) (memoryPointer, error) {
	if sequence == 0 || sequence > s.checkpoint.Sequence {
		return memoryPointer{}, errMemoryNotFound
	}
	file, err := memoryOpenFile(filepath.Join(s.dir, "events.idx"), os.O_RDONLY, false)
	if err != nil {
		return memoryPointer{}, err
	}
	defer file.Close()
	data := make([]byte, memoryTailRecordBytes)
	if _, err := file.ReadAt(data, int64(sequence-1)*memoryTailRecordBytes); err != nil {
		return memoryPointer{}, errMemoryCorrupt
	}
	plain, err := memoryOpenSealed(s.key, s.aad(fmt.Sprintf("sequence/%d", sequence)), data)
	if err != nil {
		return memoryPointer{}, err
	}
	pointer, err := memoryDecodePointer(plain)
	if err != nil || pointer.Sequence != sequence {
		return memoryPointer{}, errMemoryCorrupt
	}
	if err := memoryValidatePointer(pointer, s.checkpoint); err != nil {
		return memoryPointer{}, err
	}
	return pointer, nil
}

func (s *memorySession) readPointer(pointer memoryPointer) (memoryStoredEvent, int64, error) {
	return s.readPointerWithCache(pointer, true)
}

func (s *memorySession) readPointerWithCache(pointer memoryPointer, allowCache bool) (memoryStoredEvent, int64, error) {
	if err := memoryValidatePointer(pointer, s.checkpoint); err != nil {
		return memoryStoredEvent{}, 0, err
	}
	cacheKey := s.dir + "/" + memoryHex(pointer.Digest)
	if allowCache {
		if event, found := s.store.cacheGet(cacheKey); found {
			return event, 0, nil
		}
	}
	file, err := memoryOpenFile(filepath.Join(s.dir, "events.log"), os.O_RDONLY, false)
	if err != nil {
		return memoryStoredEvent{}, 0, err
	}
	defer file.Close()
	plain, size, digest, err := memoryReadFrame(file, pointer.Offset, s.checkpoint.ArchiveBytes,
		memoryMaxRecordBytes, memoryMaxPlainBytes, s.key, s.aad("archive"))
	if err != nil || size != int(pointer.Size) || digest != pointer.Digest {
		return memoryStoredEvent{}, int64(size), errMemoryCorrupt
	}
	var disk memoryDiskEvent
	if json.Unmarshal(plain, &disk) != nil || disk.Sequence != pointer.Sequence {
		return memoryStoredEvent{}, int64(size), errMemoryCorrupt
	}
	event := memoryStoredEvent{
		memoryEvent: memoryEvent{ID: disk.ID, Message: json.RawMessage(disk.Message), SourceRefs: disk.SourceRefs},
		Sequence:    disk.Sequence,
	}
	if memoryEventSum(event.memoryEvent) != pointer.EventSum || memoryValidateEvent(event.memoryEvent) != nil {
		return memoryStoredEvent{}, int64(size), errMemoryCorrupt
	}
	s.store.cachePut(cacheKey, event)
	return event, int64(size), nil
}

func cloneMemoryEvent(event memoryStoredEvent) memoryStoredEvent {
	event.Message = slices.Clone(event.Message)
	event.SourceRefs = slices.Clone(event.SourceRefs)
	return event
}

func (s *memoryStore) cacheGet(key string) (memoryStoredEvent, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i, item := range s.cache {
		if item.key == key {
			copy(s.cache[i:], s.cache[i+1:])
			s.cache[len(s.cache)-1] = item
			return cloneMemoryEvent(item.event), true
		}
	}
	return memoryStoredEvent{}, false
}

func (s *memoryStore) cachePut(key string, event memoryStoredEvent) {
	cost := len(event.Message) + len(event.ID) + len(key) + 128
	for _, ref := range event.SourceRefs {
		cost += len(ref.URI) + 32
	}
	if cost > memoryHotCacheBytes/2 {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, item := range s.cache {
		if item.key == key {
			return
		}
	}
	for len(s.cache) > 0 && (s.cacheBytes+cost > memoryHotCacheBytes || len(s.cache) >= 32) {
		s.cacheBytes -= s.cache[0].bytes
		s.cache[0] = memoryCacheEntry{}
		s.cache = s.cache[1:]
	}
	s.cache = append(s.cache, memoryCacheEntry{key: key, event: cloneMemoryEvent(event), bytes: cost})
	s.cacheBytes += cost
}

func (s *memoryStore) append(ctx context.Context, sessionID string, events []memoryEvent) (memoryAppendResult, error) {
	result := memoryAppendResult{}
	if len(events) > maxMemoryBatchEvents {
		return result, errMemoryInvalid
	}
	bytes := 0
	sums := make([][sha256.Size]byte, len(events))
	for i, event := range events {
		if err := memoryValidateEvent(event); err != nil {
			return result, err
		}
		bytes += len(event.Message) + len(event.ID)
		for _, ref := range event.SourceRefs {
			bytes += len(ref.URI) + 32
		}
		if bytes > maxMemoryBatchBytes {
			return result, errMemoryInvalid
		}
		sums[i] = memoryEventSum(event)
	}
	err := s.withSession(ctx, sessionID, true, func(session *memorySession) error {
		pending := make([]int, 0, len(events))
		unique := make([]int, 0, len(events))
		ids := make([]string, 0, len(events))
		seen := make(map[string][sha256.Size]byte, len(events))
		for i, event := range events {
			if prior, found := seen[event.ID]; found {
				if prior != sums[i] {
					return errMemoryConflict
				}
				result.Duplicates++
				continue
			}
			seen[event.ID] = sums[i]
			unique = append(unique, i)
			ids = append(ids, event.ID)
		}
		pointers, err := session.pointersForIDs(ctx, ids)
		if err != nil {
			return err
		}
		for _, i := range unique {
			if pointer, exists := pointers[events[i].ID]; exists {
				if pointer.EventSum != sums[i] {
					return errMemoryConflict
				}
				result.Duplicates++
				continue
			}
			pending = append(pending, i)
		}
		if len(pending) == 0 {
			result.Sequence, result.ArchiveBytes = session.checkpoint.Sequence, session.checkpoint.ArchiveBytes
			return nil
		}
		if err := memoryPrivateDir(filepath.Join(session.dir, "index"), true); err != nil {
			return err
		}
		archive, err := memoryOpenFile(filepath.Join(session.dir, "events.log"), os.O_RDWR, true)
		if err != nil {
			return err
		}
		defer archive.Close()
		tail, err := memoryOpenFile(filepath.Join(session.dir, "events.idx"), os.O_RDWR, true)
		if err != nil {
			return err
		}
		defer tail.Close()
		writer := newMemoryIndexWriter(session)
		defer writer.close()
		type stagedID struct {
			id      string
			pointer memoryPointer
		}
		staged := make([]stagedID, 0, len(pending))
		for _, i := range pending {
			if err := ctx.Err(); err != nil {
				return err
			}
			event := events[i]
			sequence := session.checkpoint.Sequence + 1
			disk := memoryDiskEvent{ID: event.ID, Message: event.Message, SourceRefs: event.SourceRefs, Sequence: sequence}
			plain, err := json.Marshal(disk)
			if err != nil || len(plain) > memoryMaxPlainBytes {
				return errMemoryInvalid
			}
			frame, err := memoryEncodeFrame(session.key, session.aad("archive"), plain)
			if err != nil {
				return err
			}
			pointer := memoryPointer{Sequence: sequence, Offset: session.checkpoint.ArchiveBytes, Size: uint32(len(frame)), EventSum: sums[i]}
			copy(pointer.Digest[:], frame[8:40])
			if _, err := archive.WriteAt(frame, pointer.Offset); err != nil {
				return err
			}
			encoded, err := memorySeal(session.key, session.aad(fmt.Sprintf("sequence/%d", sequence)), memoryEncodePointer(pointer))
			if err != nil {
				return err
			}
			if _, err := tail.WriteAt(encoded, int64(sequence-1)*memoryTailRecordBytes); err != nil {
				return err
			}
			session.checkpoint.Sequence = sequence
			session.checkpoint.ArchiveBytes += int64(len(frame))
			if err := writer.add(ctx, sequence, event.ID, event.Message); err != nil {
				return err
			}
			staged = append(staged, stagedID{id: event.ID, pointer: pointer})
		}
		if err := writer.finish(); err != nil {
			return err
		}
		if err := archive.Sync(); err != nil {
			return err
		}
		if err := tail.Sync(); err != nil {
			return err
		}
		for _, item := range staged {
			path, name := session.idPath(item.id)
			encoded, err := memorySeal(session.key, session.aad("id/"+name), memoryEncodePointer(item.pointer))
			if err != nil {
				return err
			}
			if err := memoryWriteIDCache(path, encoded); err != nil {
				return err
			}
		}
		if err := syncRequestDirectory(filepath.Join(session.dir, "ids")); err != nil {
			return err
		}
		if err := syncRequestDirectory(session.dir); err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := session.saveCheckpoint(); err != nil {
			return err
		}
		result.Appended = len(staged)
		result.Sequence, result.ArchiveBytes = session.checkpoint.Sequence, session.checkpoint.ArchiveBytes
		return nil
	})
	if err != nil {
		return memoryAppendResult{}, err
	}
	return result, nil
}

func (s *memoryStore) read(ctx context.Context, sessionID, eventID string) (memoryStoredEvent, error) {
	var result memoryStoredEvent
	if !memoryValidID(eventID) {
		return result, errMemoryInvalid
	}
	err := s.withSession(ctx, sessionID, false, func(session *memorySession) error {
		pointer, err := session.pointerForID(ctx, eventID)
		if err != nil {
			return err
		}
		if pointer == nil {
			return errMemoryNotFound
		}
		result, _, err = session.readPointer(*pointer)
		if err == nil && result.ID != eventID {
			return errMemoryCorrupt
		}
		return err
	})
	return result, err
}

func memoryResultLimits(maxBytes, limit int) (int, int, error) {
	if maxBytes == 0 {
		maxBytes = defaultMemoryResultBytes
	}
	if limit == 0 {
		limit = defaultMemoryHits
	}
	if maxBytes < 1 || maxBytes > maxMemoryResultBytes || limit < 1 || limit > maxMemoryHits {
		return 0, 0, errMemoryInvalid
	}
	return maxBytes, limit, nil
}

func (s *memoryStore) tail(ctx context.Context, sessionID string, limit, maxBytes int) (memoryTailResult, error) {
	result := memoryTailResult{Events: []memoryStoredEvent{}}
	maxBytes, limit, err := memoryResultLimits(maxBytes, limit)
	if err != nil {
		return result, err
	}
	err = s.withSession(ctx, sessionID, false, func(session *memorySession) error {
		result.Sequence = session.checkpoint.Sequence
		for sequence := session.checkpoint.Sequence; sequence > 0; sequence-- {
			if err := ctx.Err(); err != nil {
				return err
			}
			if len(result.Events) >= limit {
				result.Truncated = true
				break
			}
			pointer, err := session.pointerAt(sequence)
			if err != nil {
				return err
			}
			event, _, err := session.readPointer(pointer)
			if err != nil {
				return err
			}
			encoded, err := json.Marshal(event)
			if err != nil {
				return err
			}
			if len(encoded) > maxBytes-result.Bytes {
				result.Truncated = true
				break
			}
			result.Bytes += len(encoded)
			result.Events = append(result.Events, event)
		}
		slices.Reverse(result.Events)
		return nil
	})
	if errors.Is(err, errMemoryNotFound) {
		return result, nil
	}
	return result, err
}

func (s *memoryStore) status(ctx context.Context, sessionID string) (memoryStatus, error) {
	result := memoryStatus{Version: 1}
	err := s.withSession(ctx, sessionID, false, func(session *memorySession) error {
		cp := session.checkpoint
		result.Sequence, result.EventCount, result.ArchiveBytes = cp.Sequence, cp.Sequence, cp.ArchiveBytes
		result.IndexBytes = int64(cp.Sequence) * memoryTailRecordBytes * 2
		for _, size := range cp.IndexBytes {
			result.IndexBytes += size
		}
		return nil
	})
	if errors.Is(err, errMemoryNotFound) {
		return result, nil
	}
	return result, err
}
