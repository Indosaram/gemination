package main

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestPoolJournalReservesAtLeast32ConcurrentResponses(t *testing.T) {
	journal := newRequestJournal(t.TempDir(), "pool/v1/reservations", sha256.Sum256([]byte("key")))
	if journal.maxStoreBytes() != 128<<20 {
		t.Fatal("legacy journal capacity changed")
	}
	journal.parallel = true
	if journal.maxStoreBytes() != 512<<20 {
		t.Fatal("pool journal capacity does not fit 32 response reservations")
	}
	now := time.Now()
	errs := make(chan error, 32)
	var wait sync.WaitGroup
	for i := range 32 {
		wait.Add(1)
		go func(index int) {
			defer wait.Done()
			errs <- journal.transaction(context.Background(), func() error {
				if err := journal.ensureCapacity(now); err != nil {
					return err
				}
				return journal.save(journal.recordName(fmt.Sprint(index)), requestRecord{
					Version: 1, Fingerprint: fmt.Sprintf("%064x", index), Started: now.Unix(), Account: "a"})
			})
		}(i)
	}
	wait.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatalf("32 concurrent reservations failed: %v", err)
		}
	}
	capacity := maxPoolIdempotencyStoreBytes / maxIdempotencyRecordBytes
	for index := 32; index < capacity; index++ {
		err := journal.transaction(context.Background(), func() error {
			if err := journal.ensureCapacity(now); err != nil {
				return err
			}
			return journal.save(journal.recordName(fmt.Sprint(index)), requestRecord{
				Version: 1, Fingerprint: fmt.Sprintf("%064x", index), Started: now.Unix()})
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	if err := journal.transaction(context.Background(), func() error { return journal.ensureCapacity(now) }); err == nil {
		t.Fatal("pending reservations exceeded the pool disk budget")
	}
	record, err := journal.load(journal.recordName("0"))
	if err != nil || record == nil || record.Account != "a" || record.Response != nil {
		t.Fatalf("pending owner lost: %+v %v", record, err)
	}
	record.Completed = now.Unix()
	record.Response = &storedHTTPResponse{Status: http.StatusOK, Header: make(http.Header), Body: []byte("done")}
	if err := journal.transaction(context.Background(), func() error { return journal.save(journal.recordName("0"), *record) }); err != nil {
		t.Fatal(err)
	}
	if err := journal.transaction(context.Background(), func() error { return journal.ensureCapacity(now) }); err != nil {
		t.Fatal("committing a small reply did not release its excess reservation")
	}
}

func TestPoolJournalStoreLockProtectsActiveTemporaryFiles(t *testing.T) {
	journal := newRequestJournal(t.TempDir(), "pool/v1/staged", sha256.Sum256([]byte("key")))
	journal.parallel = true
	writer, err := journal.acquire()
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	stage := filepath.Join(journal.dir, ".request-active-writer")
	if err := os.WriteFile(stage, []byte("active encrypted publication"), 0o600); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		done <- journal.transaction(context.Background(), func() error { return journal.ensureCapacity(time.Now()) })
	}()
	select {
	case err := <-done:
		t.Fatalf("store transaction passed an active writer: %v", err)
	case <-time.After(20 * time.Millisecond):
	}
	if _, err := os.Stat(stage); err != nil {
		t.Fatal("active temporary file removed")
	}
	writer.Close()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(stage); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("orphaned temporary file was not recovered after writer release")
	}
}

func TestPoolStripeCollisionIsRetryableWithoutDispatch(t *testing.T) {
	p := startFixturePool(t, driverPlan{Reply: "answer"}, driverPlan{Reply: "other"}, 1)
	journal := p.pool.control.requests
	key := "held-stripe"
	lease, err := journal.acquireRequest(key)
	if err != nil {
		t.Fatal(err)
	}
	defer lease.Close()
	collision := collidingPoolStripe(journal, key)
	response, body := p.send(t, collision, "", validChat)
	assertAPIError(t, response, body, http.StatusServiceUnavailable, "journal_busy")
	if response.Header.Get("X-Should-Retry") != "true" || response.Header.Get("Retry-After") != "1" {
		t.Fatalf("safe stripe collision cannot be retried: %v", response.Header)
	}
	p.assertNoDriver(t)
	p.second.assertNoDriver(t)
	if record, err := journal.load(journal.recordName(collision)); err != nil || record != nil {
		t.Fatal("collision reserved an unsent request")
	}
	lease.Close()
	response, body = p.send(t, collision, "", validChat)
	if response.StatusCode != http.StatusOK || p.runs(t) != 1 {
		t.Fatalf("retry after stripe release failed: %d %s", response.StatusCode, body)
	}
}

func collidingPoolStripe(journal requestJournal, key string) string {
	var wanted int
	fmt.Sscanf(journal.recordName(key)[:4], "%x", &wanted)
	for index := 0; ; index++ {
		candidate := fmt.Sprintf("collision-%d", index)
		var stripe int
		fmt.Sscanf(journal.recordName(candidate)[:4], "%x", &stripe)
		if stripe%journalStripes == wanted%journalStripes {
			return candidate
		}
	}
}
