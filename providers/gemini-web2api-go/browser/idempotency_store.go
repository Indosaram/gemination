package main

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const (
	idempotencyRetention         = 24 * time.Hour
	maxIdempotencyRecords        = 256
	maxIdempotencyRecordBytes    = 12 << 20
	maxIdempotencyStoreBytes     = 128 << 20
	maxPoolIdempotencyStoreBytes = 512 << 20
	maxPendingRecordBytes        = 1024
	requestRecordMagic           = "GMI1"
)

type requestRecord struct {
	Version     int                 `json:"version"`
	Fingerprint string              `json:"fingerprint"`
	Started     int64               `json:"started"`
	Completed   int64               `json:"completed,omitempty"`
	Response    *storedHTTPResponse `json:"response,omitempty"`
	Account     string              `json:"account,omitempty"`
}

type requestJournal struct {
	dir        string
	key        [sha256.Size]byte
	parallel   bool
	poolScoped bool
}

func newRequestJournal(stateDir, accountLock string, apiKeyDigest [sha256.Size]byte) requestJournal {
	if stateDir == "" || accountLock == "" {
		return requestJournal{}
	}
	derive := hmac.New(sha256.New, apiKeyDigest[:])
	derive.Write([]byte("gemination/request-journal/v1\x00" + accountLock))
	var key [sha256.Size]byte
	copy(key[:], derive.Sum(nil))
	scope := sha256.Sum256(key[:])
	return requestJournal{
		poolScoped: strings.HasPrefix(accountLock, "pool/v1/"),
		dir:        filepath.Join(stateDir, "gemination", "requests", hex.EncodeToString(scope[:])),
		key:        key,
	}
}

func (j requestJournal) acquire() (*os.File, error) {
	if j.dir == "" {
		return nil, errors.New("request journal has no state directory")
	}
	if err := os.MkdirAll(j.dir, 0o700); err != nil {
		return nil, err
	}
	info, err := os.Lstat(j.dir)
	if err != nil || !info.IsDir() {
		return nil, errors.New("request journal must be a regular directory")
	}
	if runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
		return nil, errors.New("request journal must be private")
	}
	// One permanent lock per account/API-key namespace bounds lock files and
	// coordinates both records and capacity across gateway processes.
	return tryBrowserAccountLock(filepath.Join(j.dir, "journal.lock"))
}

func (j requestJournal) recordName(key string) string {
	h := hmac.New(sha256.New, j.key[:])
	h.Write([]byte("request-key\x00" + key))
	return hex.EncodeToString(h.Sum(nil)) + ".record"
}

func (j requestJournal) aead() (cipher.AEAD, error) {
	block, err := aes.NewCipher(j.key[:])
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

func (j requestJournal) load(name string) (*requestRecord, error) {
	path := filepath.Join(j.dir, name)
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > maxIdempotencyRecordBytes {
		return nil, errors.New("invalid request record file")
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, maxIdempotencyRecordBytes+1))
	if err != nil {
		return nil, err
	}
	aead, err := j.aead()
	if err != nil {
		return nil, err
	}
	prefix := len(requestRecordMagic) + aead.NonceSize()
	if len(data) > maxIdempotencyRecordBytes || len(data) < prefix+aead.Overhead() || !bytes.HasPrefix(data, []byte(requestRecordMagic)) {
		return nil, errors.New("invalid request record encoding")
	}
	plain, err := aead.Open(nil, data[len(requestRecordMagic):prefix], data[prefix:], []byte(name))
	if err != nil {
		return nil, errors.New("request record authentication failed")
	}
	var record requestRecord
	if strictJSON(plain, &record) != nil || record.Version != 1 || len(record.Fingerprint) != 64 {
		return nil, errors.New("invalid request record")
	}
	if _, err := hex.DecodeString(record.Fingerprint); err != nil {
		return nil, errors.New("invalid request fingerprint")
	}
	if record.Account != "" && !poolIDPattern.MatchString(record.Account) {
		return nil, errors.New("invalid request account")
	}
	if record.Response == nil && len(data) > maxPendingRecordBytes {
		return nil, errors.New("invalid pending request record")
	}
	if response := record.Response; response != nil {
		if response.Status < 200 || response.Status > 599 || len(response.Body) > maxIdempotencyResponseBytes || record.Completed < record.Started {
			return nil, errors.New("invalid saved response")
		}
	}
	return &record, nil
}

func (j requestJournal) save(name string, record requestRecord) error {
	plain, err := json.Marshal(record)
	if err != nil {
		return err
	}
	aead, err := j.aead()
	if err != nil {
		return err
	}
	nonce := make([]byte, aead.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return err
	}
	data := append([]byte(requestRecordMagic), nonce...)
	data = aead.Seal(data, nonce, plain, []byte(name))
	if len(data) > maxIdempotencyRecordBytes {
		return errors.New("request record too large")
	}
	if record.Response == nil && len(data) > maxPendingRecordBytes {
		return errors.New("pending request record too large")
	}
	file, err := os.CreateTemp(j.dir, ".request-*")
	if err != nil {
		return err
	}
	path := file.Name()
	defer os.Remove(path)
	if _, err := file.Write(data); err != nil {
		file.Close()
		return err
	}
	if err := file.Sync(); err != nil {
		file.Close()
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	if err := renameWithRetry(path, filepath.Join(j.dir, name)); err != nil {
		return err
	}
	return syncRequestDirectory(j.dir)
}

func (j requestJournal) remove(name string) error {
	if err := os.Remove(filepath.Join(j.dir, name)); err != nil {
		return err
	}
	return syncRequestDirectory(j.dir)
}

func syncRequestDirectory(path string) error {
	// Windows does not expose a portable directory fsync through os.File.
	// File.Sync + atomic replacement supports process-restart recovery there;
	// it is not a promise of persistence across power loss on every filesystem.
	if runtime.GOOS == "windows" {
		return nil
	}
	dir, err := os.Open(path)
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}

func (j requestJournal) ensureCapacity(now time.Time) error {
	entries, err := os.ReadDir(j.dir)
	if err != nil {
		return err
	}
	count, size := 0, int64(0)
	for _, entry := range entries {
		name := entry.Name()
		if name == "journal.lock" || journalStripeName.MatchString(name) {
			continue
		}
		info, err := entry.Info()
		if err != nil || !info.Mode().IsRegular() {
			return errors.New("invalid journal entry")
		}
		if strings.HasPrefix(name, ".request-") {
			// No writer can be active under our namespace lock. A staged file
			// is never authoritative: before dispatch, the pending record was
			// atomically published; after dispatch, that record must remain.
			if err := j.remove(name); err != nil {
				return err
			}
			continue
		}
		if !strings.HasSuffix(name, ".record") || len(name) != 64+len(".record") {
			return errors.New("unrecognized journal entry")
		}
		if now.Sub(info.ModTime()) >= idempotencyRetention {
			record, err := j.load(name)
			if err != nil || record == nil {
				return errors.New("unverifiable journal record")
			}
			if record.Response != nil && now.Sub(time.Unix(record.Completed, 0)) >= idempotencyRetention {
				if err := j.remove(name); err != nil {
					return err
				}
				continue
			}
		}
		count++
		if j.parallel && info.Size() <= maxPendingRecordBytes {
			record, err := j.load(name)
			if err != nil || record == nil {
				return errors.New("unverifiable journal record")
			}
			if record.Response == nil {
				// Reserve a full response before dispatch, not just the marker.
				size += maxIdempotencyRecordBytes
			} else {
				size += info.Size()
			}
		} else {
			// A valid pending marker is bounded to 1 KiB at save/load. Larger
			// records account for their actual bytes without decoding their
			// response body under the admission lease. Replay and expired GC
			// still authenticate and validate those completed responses.
			size += info.Size()
		}
	}
	if count >= maxIdempotencyRecords || size > j.maxStoreBytes()-maxIdempotencyRecordBytes {
		return errors.New("request journal capacity reached")
	}
	return nil
}

func (j requestJournal) maxStoreBytes() int64 {
	if j.parallel && j.poolScoped {
		return maxPoolIdempotencyStoreBytes
	}
	return maxIdempotencyStoreBytes
}
