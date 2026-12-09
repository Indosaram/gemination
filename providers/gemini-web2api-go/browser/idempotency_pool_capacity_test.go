package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestPoolAdmissionWithLargeCompletedResponsesAnd32Reservations(t *testing.T) {
	journal := newRequestJournal(t.TempDir(), "pool/v1/large-responses", sha256.Sum256([]byte("key")))
	journal.parallel = true
	now := time.Now()
	body := bytes.Repeat([]byte("x"), 3<<20)
	for index := range 8 {
		err := journal.transaction(context.Background(), func() error {
			return journal.save(journal.recordName(fmt.Sprintf("completed-%d", index)), requestRecord{
				Version: 1, Fingerprint: fmt.Sprintf("%064x", index), Started: now.Unix(), Completed: now.Unix(),
				Response: &storedHTTPResponse{Status: http.StatusOK, Header: make(http.Header), Body: body}})
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	var wait sync.WaitGroup
	errs := make(chan error, 32)
	for index := range 32 {
		wait.Add(1)
		go func(index int) {
			defer wait.Done()
			record := requestRecord{Version: 1, Fingerprint: fmt.Sprintf("%064x", index), Started: now.Unix(), Account: "a"}
			name := journal.recordName(fmt.Sprintf("pending-%d", index))
			errs <- journal.transaction(context.Background(), func() error {
				if err := journal.ensureCapacity(now); err != nil {
					return err
				}
				return journal.save(name, record)
			})
		}(index)
	}
	wait.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatalf("admission alongside large responses failed: %v", err)
		}
	}
	for index := range 32 {
		name := journal.recordName(fmt.Sprintf("pending-%d", index))
		record, err := journal.load(name)
		if err != nil || record == nil {
			t.Fatalf("reservation not readable: %v", err)
		}
		record.Completed = now.Unix()
		record.Response = &storedHTTPResponse{Status: http.StatusOK, Header: make(http.Header), Body: []byte("committed")}
		if err := journal.transaction(context.Background(), func() error { return journal.save(name, *record) }); err != nil {
			t.Fatalf("independent commit failed: %v", err)
		}
	}
	completed, err := journal.load(journal.recordName("completed-0"))
	if err != nil || completed == nil || completed.Response == nil || !bytes.Equal(completed.Response.Body, body) {
		t.Fatal("admission damaged an existing large response")
	}
}

func TestPendingRecordFormatHasStrictSmallBound(t *testing.T) {
	journal := newRequestJournal(t.TempDir(), "pool/v1/pending-bound", sha256.Sum256([]byte("key")))
	lease, err := journal.acquire()
	if err != nil {
		t.Fatal(err)
	}
	defer lease.Close()
	record := requestRecord{Version: 1, Fingerprint: fmt.Sprintf("%064x", 1), Started: time.Now().Unix()}
	name := journal.recordName("oversized-pending")
	plain, _ := json.Marshal(record)
	// Even authenticated JSON whitespace cannot make a valid oversized marker.
	plain = append(bytes.Repeat([]byte(" "), maxPendingRecordBytes), plain...)
	aead, err := journal.aead()
	if err != nil {
		t.Fatal(err)
	}
	nonce := make([]byte, aead.NonceSize())
	data := append([]byte(requestRecordMagic), nonce...)
	data = aead.Seal(data, nonce, plain, []byte(name))
	if err := os.WriteFile(filepath.Join(journal.dir, name), data, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := journal.load(name); err == nil {
		t.Fatal("oversized pending was accepted as a valid record")
	}
	record.Account = string(bytes.Repeat([]byte("x"), maxPendingRecordBytes))
	if err := journal.save(journal.recordName("oversized-save"), record); err == nil {
		t.Fatal("writer created an oversized pending marker")
	}
}
