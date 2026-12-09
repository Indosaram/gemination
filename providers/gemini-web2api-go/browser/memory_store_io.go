package main

import (
	"bytes"
	"compress/flate"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
)

const (
	memoryStorageVersion   = 2
	memoryFrameHeaderBytes = 40
	memoryMaxRecordBytes   = 16 << 20
	memoryMaxPlainBytes    = 12 << 20
	memoryIndexBlockBytes  = 16 << 10
	memoryPointerBytes     = 84
	memoryTailRecordBytes  = memoryPointerBytes + 12 + 16
)

var memoryEncoderPool = sync.Pool{New: func() any {
	writer, _ := flate.NewWriter(io.Discard, flate.BestSpeed)
	return writer
}}

var memoryDecoderPool = sync.Pool{New: func() any {
	return flate.NewReader(bytes.NewReader(nil))
}}

type memoryPointer struct {
	Sequence uint64
	Offset   int64
	Size     uint32
	Digest   [sha256.Size]byte
	EventSum [sha256.Size]byte
}

type memoryCheckpoint struct {
	Version      int                       `json:"version"`
	Sequence     uint64                    `json:"sequence"`
	ArchiveBytes int64                     `json:"archive_bytes"`
	IndexBytes   [memoryIndexBuckets]int64 `json:"index_bytes"`
}

type memoryDiskEvent struct {
	ID         string            `json:"id"`
	Message    []byte            `json:"message"`
	SourceRefs []memorySourceRef `json:"source_refs,omitempty"`
	Sequence   uint64            `json:"sequence"`
}

func memoryDerive(key [sha256.Size]byte, label string) [sha256.Size]byte {
	h := hmac.New(sha256.New, key[:])
	_, _ = h.Write([]byte(label))
	var out [sha256.Size]byte
	copy(out[:], h.Sum(nil))
	return out
}

func memoryHex(sum [sha256.Size]byte) string { return hex.EncodeToString(sum[:]) }

func memoryCipher(key [sha256.Size]byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key[:])
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

func memorySeal(key [sha256.Size]byte, aad string, plain []byte) ([]byte, error) {
	aead, err := memoryCipher(key)
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, aead.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return nil, err
	}
	return aead.Seal(nonce, nonce, plain, []byte(aad)), nil
}

func memoryOpenSealed(key [sha256.Size]byte, aad string, data []byte) ([]byte, error) {
	aead, err := memoryCipher(key)
	if err != nil {
		return nil, err
	}
	if len(data) < aead.NonceSize()+aead.Overhead() {
		return nil, errMemoryCorrupt
	}
	plain, err := aead.Open(nil, data[:aead.NonceSize()], data[aead.NonceSize():], []byte(aad))
	if err != nil {
		return nil, errMemoryCorrupt
	}
	return plain, nil
}

// Frames are append-only. A checksum catches torn ciphertext, and AEAD binds
// each complete frame to its session and record kind.
func memoryEncodeFrame(key [sha256.Size]byte, aad string, plain []byte) ([]byte, error) {
	var compressed bytes.Buffer
	writer := memoryEncoderPool.Get().(*flate.Writer)
	writer.Reset(&compressed)
	defer func() {
		writer.Reset(io.Discard)
		memoryEncoderPool.Put(writer)
	}()
	if _, err := writer.Write(plain); err != nil {
		writer.Close()
		return nil, err
	}
	if err := writer.Close(); err != nil {
		return nil, err
	}
	sealed, err := memorySeal(key, aad, compressed.Bytes())
	if err != nil {
		return nil, err
	}
	if len(sealed) > memoryMaxRecordBytes-memoryFrameHeaderBytes {
		return nil, fmt.Errorf("%w: encoded record too large", errMemoryInvalid)
	}
	digest := sha256.Sum256(sealed)
	out := make([]byte, memoryFrameHeaderBytes+len(sealed))
	copy(out, "GMM1")
	binary.BigEndian.PutUint32(out[4:8], uint32(len(sealed)))
	copy(out[8:40], digest[:])
	copy(out[memoryFrameHeaderBytes:], sealed)
	return out, nil
}

func memoryReadFrame(file *os.File, offset, committed int64, maxFrame, maxPlain int, key [sha256.Size]byte, aad string) ([]byte, int, [sha256.Size]byte, error) {
	var digest [sha256.Size]byte
	if offset < 0 || committed < offset || committed-offset < memoryFrameHeaderBytes {
		return nil, 0, digest, errMemoryCorrupt
	}
	header := make([]byte, memoryFrameHeaderBytes)
	if _, err := file.ReadAt(header, offset); err != nil {
		return nil, 0, digest, fmt.Errorf("%w: frame header", errMemoryCorrupt)
	}
	length := int(binary.BigEndian.Uint32(header[4:8]))
	if string(header[:4]) != "GMM1" || length < 28 || length > maxFrame-memoryFrameHeaderBytes || int64(length) > committed-offset-memoryFrameHeaderBytes {
		return nil, 0, digest, errMemoryCorrupt
	}
	sealed := make([]byte, length)
	if _, err := file.ReadAt(sealed, offset+memoryFrameHeaderBytes); err != nil {
		return nil, 0, digest, fmt.Errorf("%w: frame body", errMemoryCorrupt)
	}
	digest = sha256.Sum256(sealed)
	if !hmac.Equal(digest[:], header[8:40]) {
		return nil, 0, digest, errMemoryCorrupt
	}
	compressed, err := memoryOpenSealed(key, aad, sealed)
	if err != nil {
		return nil, 0, digest, err
	}
	reader := memoryDecoderPool.Get().(io.ReadCloser)
	if err := reader.(flate.Resetter).Reset(bytes.NewReader(compressed), nil); err != nil {
		reader.Close()
		return nil, 0, digest, errMemoryCorrupt
	}
	plain, err := io.ReadAll(io.LimitReader(reader, int64(maxPlain)+1))
	closeErr := reader.Close()
	_ = reader.(flate.Resetter).Reset(bytes.NewReader(nil), nil)
	memoryDecoderPool.Put(reader)
	if err != nil || closeErr != nil || len(plain) > maxPlain {
		return nil, 0, digest, errMemoryCorrupt
	}
	return plain, memoryFrameHeaderBytes + length, digest, nil
}

func memoryEncodePointer(p memoryPointer) []byte {
	out := make([]byte, memoryPointerBytes)
	binary.BigEndian.PutUint64(out[:8], p.Sequence)
	binary.BigEndian.PutUint64(out[8:16], uint64(p.Offset))
	binary.BigEndian.PutUint32(out[16:20], p.Size)
	copy(out[20:52], p.Digest[:])
	copy(out[52:84], p.EventSum[:])
	return out
}

func memoryDecodePointer(data []byte) (memoryPointer, error) {
	if len(data) != memoryPointerBytes {
		return memoryPointer{}, errMemoryCorrupt
	}
	p := memoryPointer{
		Sequence: binary.BigEndian.Uint64(data[:8]),
		Offset:   int64(binary.BigEndian.Uint64(data[8:16])),
		Size:     binary.BigEndian.Uint32(data[16:20]),
	}
	copy(p.Digest[:], data[20:52])
	copy(p.EventSum[:], data[52:84])
	if p.Sequence == 0 || p.Offset < 0 || p.Size < memoryFrameHeaderBytes || p.Size > memoryMaxRecordBytes {
		return memoryPointer{}, errMemoryCorrupt
	}
	return p, nil
}

func memoryValidatePointer(p memoryPointer, checkpoint memoryCheckpoint) error {
	if p.Sequence == 0 || p.Sequence > checkpoint.Sequence || p.Offset < 0 ||
		p.Offset > checkpoint.ArchiveBytes || int64(p.Size) > checkpoint.ArchiveBytes-p.Offset {
		return errMemoryCorrupt
	}
	return nil
}

// The configured state directory may have ordinary parent permissions; every
// memory-owned directory/file is private. Only Darwin's fixed root aliases may
// be followed, after validating their exact target and its full parent chain.
func memoryDarwinSystemAlias(path, target string) bool {
	return (path == "/var" || path == "/tmp") &&
		(target == "private"+path || target == "/private"+path)
}

func memoryRejectSymlinks(path string) error {
	full, err := filepath.Abs(path)
	if err != nil {
		return err
	}
	volume := filepath.VolumeName(full)
	current := volume + string(filepath.Separator)
	for _, part := range strings.Split(strings.TrimPrefix(full, current), string(filepath.Separator)) {
		if part == "" {
			continue
		}
		current = filepath.Join(current, part)
		info, err := os.Lstat(current)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			if runtime.GOOS != "darwin" {
				return fmt.Errorf("%w: linked path", errMemoryUnavailable)
			}
			target, err := os.Readlink(current)
			if err != nil || !memoryDarwinSystemAlias(current, target) {
				return fmt.Errorf("%w: linked path", errMemoryUnavailable)
			}
			current = "/private" + current
			if err := memoryRejectSymlinks(current); err != nil {
				return err
			}
			if targetInfo, err := os.Lstat(current); err != nil || !targetInfo.IsDir() {
				return fmt.Errorf("%w: invalid system alias target", errMemoryUnavailable)
			}
		}
	}
	return nil
}

func memoryPrivateDir(path string, create bool) error {
	if err := memoryRejectSymlinks(path); err != nil {
		return err
	}
	if create {
		var created []string
		for current := path; ; current = filepath.Dir(current) {
			_, err := os.Lstat(current)
			if err == nil {
				break
			}
			if !errors.Is(err, os.ErrNotExist) {
				return err
			}
			created = append(created, current)
			if filepath.Dir(current) == current {
				break
			}
		}
		if err := os.MkdirAll(path, 0o700); err != nil {
			return err
		}
		for _, current := range created {
			if err := syncRequestDirectory(filepath.Dir(current)); err != nil {
				return err
			}
		}
	}
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
		return fmt.Errorf("%w: memory directory must be private and regular", errMemoryUnavailable)
	}
	return nil
}

func memoryOpenFile(path string, flags int, create bool) (*os.File, error) {
	if err := memoryRejectSymlinks(path); err != nil {
		return nil, err
	}
	before, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) && create {
		file, createErr := os.OpenFile(path, flags|os.O_CREATE|os.O_EXCL, 0o600)
		if createErr != nil {
			return nil, createErr
		}
		return file, nil
	}
	if err != nil {
		return nil, err
	}
	if !before.Mode().IsRegular() || runtime.GOOS != "windows" && before.Mode().Perm()&0o077 != 0 {
		return nil, fmt.Errorf("%w: memory file must be private and regular", errMemoryUnavailable)
	}
	file, err := os.OpenFile(path, flags, 0o600)
	if err != nil {
		return nil, err
	}
	after, err := file.Stat()
	current, currentErr := os.Lstat(path)
	if err != nil || currentErr != nil || current.Mode()&os.ModeSymlink != 0 ||
		!after.Mode().IsRegular() || !os.SameFile(before, after) || !os.SameFile(after, current) {
		file.Close()
		return nil, fmt.Errorf("%w: memory file changed while opening", errMemoryUnavailable)
	}
	return file, nil
}

func memoryReadSmall(path string, maximum int) ([]byte, error) {
	file, err := memoryOpenFile(path, os.O_RDONLY, false)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, int64(maximum)+1))
	if err != nil {
		return nil, err
	}
	if len(data) > maximum {
		return nil, errMemoryCorrupt
	}
	return data, nil
}

func memoryWriteAtomic(path string, data []byte) error {
	return memoryPublishFile(path, data, true)
}

// ID references are derived lookup caches. Their authenticated source marker,
// fixed sequence pointer and original archive record are committed durably
// before the checkpoint. Losing this cache cannot lose or duplicate a source.
func memoryWriteIDCache(path string, data []byte) error {
	return memoryPublishFile(path, data, false)
}

func memoryPublishFile(path string, data []byte, durable bool) error {
	dir := filepath.Dir(path)
	if err := memoryPrivateDir(dir, true); err != nil {
		return err
	}
	if err := memoryRejectSymlinks(path); err != nil {
		return err
	}
	if info, err := os.Lstat(path); err == nil {
		if !info.Mode().IsRegular() || runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
			return errMemoryUnavailable
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	file, err := os.CreateTemp(dir, ".memory-stage-*")
	if err != nil {
		return err
	}
	name := file.Name()
	defer os.Remove(name)
	if _, err := file.Write(data); err != nil {
		file.Close()
		return err
	}
	if durable {
		if err := file.Sync(); err != nil {
			file.Close()
			return err
		}
	}
	if err := file.Close(); err != nil {
		return err
	}
	if err := renameWithRetry(name, path); err != nil {
		return err
	}
	if !durable {
		return nil
	}
	return syncRequestDirectory(dir)
}

func memoryEventSum(event memoryEvent) [sha256.Size]byte {
	// Length prefixes make this unambiguous while retaining every original JSON
	// byte, including exact tool argument strings and native message metadata.
	h := sha256.New()
	var length [8]byte
	for _, data := range [][]byte{[]byte(event.ID), event.Message} {
		binary.BigEndian.PutUint64(length[:], uint64(len(data)))
		_, _ = h.Write(length[:])
		_, _ = h.Write(data)
	}
	refs := []byte("[]")
	if len(event.SourceRefs) > 0 {
		refs, _ = json.Marshal(event.SourceRefs)
	}
	_, _ = h.Write(refs)
	var out [sha256.Size]byte
	copy(out[:], h.Sum(nil))
	return out
}
