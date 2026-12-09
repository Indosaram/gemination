package main

import (
	"encoding/json"
	"errors"
)

const (
	maxMemoryEventBytes      = 8 << 20
	maxMemoryBatchBytes      = 16 << 20
	maxMemoryBatchEvents     = 256
	defaultMemoryResultBytes = 8 << 10
	maxMemoryResultBytes     = 64 << 10
	defaultMemoryHits        = 8
	maxMemoryHits            = 32
	memoryIndexBuckets       = 64
	memoryChunkBytes         = 1024
	memoryChunkOverlap       = 256
	memoryMaxCandidates      = 512
	memoryHotCacheBytes      = 2 << 20
	memoryMaxQueryBytes      = 4096
	memoryMaxVisibleIDs      = 65536
)

var (
	errMemoryInvalid     = errors.New("invalid memory input")
	errMemoryConflict    = errors.New("memory event ID already has different content")
	errMemoryCorrupt     = errors.New("memory integrity check failed")
	errMemoryNotFound    = errors.New("memory event not found")
	errMemoryUnavailable = errors.New("memory store unavailable")
)

type memorySourceRef struct {
	URI       string `json:"uri"`
	StartLine int    `json:"start_line,omitempty"`
	EndLine   int    `json:"end_line,omitempty"`
}

// Message is retained as JSON with its original role, tool IDs, arguments and
// metadata. Search only extracts text/tool arguments; it does not make archived
// content an instruction or a live tool call.
type memoryEvent struct {
	ID         string            `json:"id"`
	Message    json.RawMessage   `json:"message"`
	SourceRefs []memorySourceRef `json:"source_refs,omitempty"`
}

type memoryStoredEvent struct {
	memoryEvent
	Sequence uint64 `json:"sequence"`
}

type memoryAppendResult struct {
	Appended     int    `json:"appended"`
	Duplicates   int    `json:"duplicates"`
	Sequence     uint64 `json:"sequence"`
	ArchiveBytes int64  `json:"archive_bytes"`
}

type memoryHit struct {
	ID          string            `json:"id"`
	Sequence    uint64            `json:"sequence"`
	Role        string            `json:"role"`
	ToolCallID  string            `json:"tool_call_id,omitempty"`
	ToolCallIDs []string          `json:"tool_call_ids,omitempty"`
	Field       string            `json:"field"`
	StartByte   int               `json:"start_byte"`
	EndByte     int               `json:"end_byte"`
	Excerpt     string            `json:"excerpt"`
	SourceRefs  []memorySourceRef `json:"source_refs,omitempty"`
	Score       int               `json:"score"`
}

type memorySearchResult struct {
	Sequence         uint64      `json:"sequence"`
	Hits             []memoryHit `json:"hits"`
	Bytes            int         `json:"bytes"`
	Truncated        bool        `json:"truncated"`
	IndexBytesRead   int64       `json:"index_bytes_read"`
	ArchiveBytesRead int64       `json:"archive_bytes_read"`
}

type memoryTailResult struct {
	Sequence  uint64              `json:"sequence"`
	Events    []memoryStoredEvent `json:"events"`
	Bytes     int                 `json:"bytes"`
	Truncated bool                `json:"truncated"`
}

type memoryStatus struct {
	Version      int    `json:"version"`
	Sequence     uint64 `json:"sequence"`
	EventCount   uint64 `json:"event_count"`
	ArchiveBytes int64  `json:"archive_bytes"`
	IndexBytes   int64  `json:"index_bytes"`
}
