package main

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
)

// This field number is outside the searchable field range. Markers are emitted
// after an event's ordinary fields, preserving the index merge ordering.
const memoryIDMarkerField = uint16(65535)

type memoryIDLookup struct {
	id     string
	idHash [16]byte
}

func memoryIsIDMarker(record []byte) bool {
	return binary.BigEndian.Uint16(record[40:42]) == memoryIDMarkerField
}

func (s *memorySession) pointerForID(ctx context.Context, id string) (*memoryPointer, error) {
	pointers, err := s.pointersForIDs(ctx, []string{id})
	if err != nil {
		return nil, err
	}
	pointer, exists := pointers[id]
	if !exists {
		return nil, nil
	}
	return &pointer, nil
}

// Lookup all cache misses in a request together. Each relevant authenticated
// bucket is scanned at most once, and only the requested IDs are retained.
// Newly appended sources do not trigger an archive-wide history rebuild.
func (s *memorySession) pointersForIDs(ctx context.Context, ids []string) (map[string]memoryPointer, error) {
	if len(ids) > maxMemoryBatchEvents {
		return nil, errMemoryInvalid
	}
	pointers := make(map[string]memoryPointer, len(ids))
	var wanted [memoryIndexBuckets]map[[16]byte]memoryIDLookup
	for _, id := range ids {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		pointer, err := s.cachedPointerForID(id)
		if err != nil {
			return nil, err
		}
		if pointer != nil {
			pointers[id] = *pointer
			continue
		}
		hash := memoryTokenHash(s.key, "source-id", id)
		bucket := int(hash[0]) % memoryIndexBuckets
		if wanted[bucket] == nil {
			wanted[bucket] = make(map[[16]byte]memoryIDLookup)
		}
		wanted[bucket][hash] = memoryIDLookup{id: id, idHash: memoryTokenHash(s.key, "event-id", id)}
	}
	recovered := make(map[string]memoryPointer)
	for bucket, lookup := range wanted {
		if len(lookup) == 0 || s.checkpoint.IndexBytes[bucket] == 0 {
			continue
		}
		file, err := memoryOpenFile(s.indexPath(bucket), os.O_RDONLY, false)
		if err != nil {
			return nil, err
		}
		scanErr := func() error {
			var priorSequence uint64
			for offset := int64(0); offset < s.checkpoint.IndexBytes[bucket]; {
				if err := ctx.Err(); err != nil {
					return err
				}
				plain, size, _, err := memoryReadFrame(file, offset, s.checkpoint.IndexBytes[bucket],
					memoryIndexBlockBytes+1024, memoryIndexBlockBytes, s.key, s.aad(fmt.Sprintf("postings/%d", bucket)))
				if err != nil || len(plain)%memoryPostingBytes != 0 {
					return errMemoryCorrupt
				}
				offset += int64(size)
				for pos := 0; pos < len(plain); pos += memoryPostingBytes {
					record := plain[pos : pos+memoryPostingBytes]
					if !memoryIsIDMarker(record) {
						continue
					}
					sequence := binary.BigEndian.Uint64(record[32:40])
					if sequence == 0 || sequence > s.checkpoint.Sequence || sequence < priorSequence ||
						binary.BigEndian.Uint32(record[42:46]) != 0 || binary.BigEndian.Uint32(record[46:50]) != 0 {
						return errMemoryCorrupt
					}
					priorSequence = sequence
					var hash, idHash [16]byte
					copy(hash[:], record[:16])
					source, exists := lookup[hash]
					if !exists {
						continue
					}
					copy(idHash[:], record[16:32])
					if idHash != source.idHash {
						return errMemoryCorrupt
					}
					if _, already := recovered[source.id]; already {
						return errMemoryCorrupt
					}
					pointer, err := s.pointerAt(sequence)
					if err != nil {
						return err
					}
					// A missing or damaged ID cache is never enough evidence.
					// Authenticate the committed source freshly and verify its
					// original ID before accepting or regenerating a reference.
					event, _, err := s.readPointerWithCache(pointer, false)
					if err != nil {
						return err
					}
					if event.ID != source.id {
						return errMemoryCorrupt
					}
					recovered[source.id] = pointer
				}
			}
			return nil
		}()
		file.Close()
		if scanErr != nil {
			return nil, scanErr
		}
	}
	for id, pointer := range recovered {
		pointers[id] = pointer
		path, name := s.idPath(id)
		encoded, err := memorySeal(s.key, s.aad("id/"+name), memoryEncodePointer(pointer))
		if err != nil {
			return nil, err
		}
		// A read remains possible on a full/read-only filesystem after its
		// source was verified. A linked or nonprivate cache path still fails
		// closed; recovering a projection never relaxes path security.
		if err := memoryWriteIDCache(path, encoded); errors.Is(err, errMemoryUnavailable) {
			return nil, err
		}
	}
	return pointers, nil
}
