package main

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestRequestJournalNamespaceAndAuthenticatedRecordBinding(t *testing.T) {
	state := t.TempDir()
	digest := sha256.Sum256([]byte("key-one"))
	journal := newRequestJournal(state, "account-one", digest)
	lease, err := journal.acquire()
	if err != nil {
		t.Fatal(err)
	}
	defer lease.Close()
	record := requestRecord{Version: 1, Fingerprint: fmt.Sprintf("%064x", 1), Started: 10}
	name := journal.recordName("request-one")
	if err := journal.save(name, record); err != nil {
		t.Fatal(err)
	}
	read, err := journal.load(name)
	if err != nil || read == nil || read.Fingerprint != record.Fingerprint {
		t.Fatalf("round trip: %+v %v", read, err)
	}
	otherName := journal.recordName("request-two")
	disk, err := os.ReadFile(filepath.Join(journal.dir, name))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(journal.dir, otherName), disk, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := journal.load(otherName); err == nil {
		t.Fatal("record accepted under another request key")
	}
	if newRequestJournal(state, "account-two", digest).dir == journal.dir || newRequestJournal(state, "account-one", sha256.Sum256([]byte("key-two"))).dir == journal.dir {
		t.Fatal("journal namespace did not isolate account and gateway API key")
	}
	if bytes.Contains(disk, []byte(record.Fingerprint)) {
		t.Fatal("record fingerprint was stored in plaintext")
	}
}

func TestRequestJournalCrossProcessLockAndStagedFileRecovery(t *testing.T) {
	journal := newRequestJournal(t.TempDir(), "account", sha256.Sum256([]byte("key")))
	first, err := journal.acquire()
	if err != nil {
		t.Fatal(err)
	}
	second, err := journal.acquire()
	if second != nil {
		second.Close()
	}
	if !errors.Is(err, errDriverBusy) {
		t.Fatalf("second lease = %v", err)
	}
	pending := requestRecord{Version: 1, Fingerprint: fmt.Sprintf("%064x", 1), Started: time.Now().Add(-72 * time.Hour).Unix()}
	name := journal.recordName("unresolved")
	if err := journal.save(name, pending); err != nil {
		t.Fatal(err)
	}
	stage := filepath.Join(journal.dir, ".request-interrupted-commit")
	if err := os.WriteFile(stage, []byte("incomplete ciphertext"), 0o600); err != nil {
		t.Fatal(err)
	}
	first.Close()
	restarted, err := journal.acquire()
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.Close()
	if err := journal.ensureCapacity(time.Now()); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(stage); !os.IsNotExist(err) {
		t.Fatalf("orphaned stage remains: %v", err)
	}
	saved, err := journal.load(name)
	if err != nil || saved == nil || saved.Response != nil {
		t.Fatalf("uncertain marker removed during cleanup: %+v %v", saved, err)
	}
}

func TestRequestJournalCapacityNeverEvictsUnresolvedRecords(t *testing.T) {
	journal := newRequestJournal(t.TempDir(), "account", sha256.Sum256([]byte("key")))
	lease, err := journal.acquire()
	if err != nil {
		t.Fatal(err)
	}
	defer lease.Close()
	now := time.Now()
	for i := 0; i < maxIdempotencyRecords; i++ {
		name := journal.recordName(fmt.Sprint(i))
		record := requestRecord{Version: 1, Fingerprint: fmt.Sprintf("%064x", i), Started: now.Add(-72 * time.Hour).Unix()}
		if err := journal.save(name, record); err != nil {
			t.Fatal(err)
		}
		old := now.Add(-72 * time.Hour)
		if err := os.Chtimes(filepath.Join(journal.dir, name), old, old); err != nil {
			t.Fatal(err)
		}
	}
	if err := journal.ensureCapacity(now); err == nil {
		t.Fatal("full journal accepted another request")
	}
	for _, key := range []string{"0", fmt.Sprint(maxIdempotencyRecords - 1)} {
		record, err := journal.load(journal.recordName(key))
		if err != nil || record == nil || record.Response != nil {
			t.Fatalf("old unresolved request evicted: %+v %v", record, err)
		}
	}
}

func TestRequestJournalPrunesOnlyExpiredCompletedResponses(t *testing.T) {
	journal := newRequestJournal(t.TempDir(), "account", sha256.Sum256([]byte("key")))
	lease, err := journal.acquire()
	if err != nil {
		t.Fatal(err)
	}
	defer lease.Close()
	now := time.Now()
	old := now.Add(-25 * time.Hour)
	completed := requestRecord{Version: 1, Fingerprint: fmt.Sprintf("%064x", 1), Started: old.Unix(), Completed: old.Unix(),
		Response: &storedHTTPResponse{Status: http.StatusOK, Header: make(http.Header), Body: []byte("completed")}}
	expiredName := journal.recordName("expired")
	if err := journal.save(expiredName, completed); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(filepath.Join(journal.dir, expiredName), old, old); err != nil {
		t.Fatal(err)
	}
	pendingName := journal.recordName("pending")
	completed.Response = nil
	completed.Completed = 0
	if err := journal.save(pendingName, completed); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(filepath.Join(journal.dir, pendingName), old, old); err != nil {
		t.Fatal(err)
	}
	if err := journal.ensureCapacity(now); err != nil {
		t.Fatal(err)
	}
	if record, err := journal.load(expiredName); err != nil || record != nil {
		t.Fatalf("expired completed record retained: %+v %v", record, err)
	}
	if record, err := journal.load(pendingName); err != nil || record == nil {
		t.Fatalf("pending record lost: %+v %v", record, err)
	}
}

func TestIdempotencyRetentionWindowAndUncertainRetention(t *testing.T) {
	now := time.Unix(1700000000, 0)
	g := launchTestGateway(t, driverPlan{Reply: "First."}, func() time.Time { return now })
	response, body := g.keyedChat(t, "expiring", validChat)
	readCompletion(t, response, body)
	now = now.Add(idempotencyRetention + time.Second)
	g.replan(t, driverPlan{Reply: "New generation after the documented window."})
	response, body = g.keyedChat(t, "expiring", validChat)
	readCompletion(t, response, body)
	if g.runs(t) != 2 || response.Header.Get("X-Gemination-Idempotency") != "recorded" {
		t.Fatal("expired completed request was not eligible for a new generation")
	}
	g.replan(t, driverPlan{ExitCode: 1})
	response, body = g.keyedChat(t, "never-expire-unknown", validChat)
	assertAPIError(t, response, body, http.StatusBadGateway, "browser_failed")
	now = now.Add(30 * 24 * time.Hour)
	response, body = g.keyedChat(t, "never-expire-unknown", validChat)
	assertAPIError(t, response, body, http.StatusConflict, "idempotency_outcome_unknown")
	if g.runs(t) != 3 {
		t.Fatal("uncertain record expired and resent")
	}
}

func TestJournalDispatchWriteFailureStopsBeforeBrowser(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: "must not run"})
	driver, err := driverFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	settings, err := gatewaySettingsFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	core := newGateway(testAPIKey, driver, settings, time.Now)
	capture := &journalResponseWriter{headers: make(http.Header), prepare: func() error { return errors.New("disk write failed") }}
	req := g.makeRequest(t, httpRequest{method: http.MethodPost, path: chatPath, key: testAPIKey, body: validChat})
	core.complete(capture, req)
	if capture.status != http.StatusServiceUnavailable || capture.dispatched || capture.observed {
		t.Fatalf("unsafe disk-failure handling: %+v", capture)
	}
	g.assertNoDriver(t)
}

func TestIdempotencyFinalCommitFailureWithholdsCallsAndPreservesPending(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fixture moves a directory holding an open journal lock; Windows denies that rename")
	}
	for _, stream := range []bool{false, true} {
		t.Run(fmt.Sprintf("stream=%t", stream), func(t *testing.T) {
			release := make(chan struct{})
			var releaseOnce sync.Once
			releaseGate := func() { releaseOnce.Do(func() { close(release) }) }
			started := make(chan struct{})
			gate := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				close(started)
				<-release
				w.WriteHeader(http.StatusNoContent)
			}))
			defer gate.Close()
			defer releaseGate()
			g := startTestGateway(t, driverPlan{
				Reply: boundCall("read", `{"path":"must-not-dispatch.txt"}`), GateURL: gate.URL,
			})
			request := toolChat(fileToolDefinitions, "Read must-not-dispatch.txt.")
			if stream {
				request = strings.TrimSuffix(request, "}") + `,"stream":true}`
			}
			req := g.makeRequest(t, httpRequest{method: http.MethodPost, path: chatPath, key: testAPIKey, body: request})
			req.Header.Set(idempotencyHeader, "final-commit-failure")
			type result struct {
				response *http.Response
				body     []byte
				err      error
			}
			done := make(chan result, 1)
			go func() {
				response, err := g.server.Client().Do(req)
				if err != nil {
					done <- result{err: err}
					return
				}
				body, err := io.ReadAll(response.Body)
				response.Body.Close()
				done <- result{response: response, body: body, err: err}
			}()
			select {
			case <-started:
			case <-time.After(5 * time.Second):
				t.Fatal("fixture driver did not reach its post-dispatch gate")
			}
			journal := fixtureRequestJournal(t)
			name := journal.recordName("final-commit-failure")
			pending, err := journal.load(name)
			if err != nil || pending == nil || pending.Response != nil {
				t.Fatalf("driver started without a durable pending marker: %+v %v", pending, err)
			}
			// Make only the final journal publication fail, without depending on
			// UID/chmod semantics or introducing a production fault-injection hook.
			// The real encrypted pending marker remains intact in the moved dir.
			displaced := journal.dir + ".fixture-unavailable"
			if err := os.Rename(journal.dir, displaced); err != nil {
				t.Fatal(err)
			}
			active, blocker := true, false
			restore := func() error {
				if !active {
					return nil
				}
				if blocker {
					if err := os.Remove(journal.dir); err != nil {
						return err
					}
					blocker = false
				}
				if err := os.Rename(displaced, journal.dir); err != nil {
					return err
				}
				active = false
				return nil
			}
			defer func() {
				if err := restore(); err != nil {
					t.Errorf("restore journal: %v", err)
				}
			}()
			if err := os.WriteFile(journal.dir, []byte("fixture journal outage"), 0o600); err != nil {
				t.Fatal(err)
			}
			blocker = true
			releaseGate()
			var first result
			select {
			case first = <-done:
			case <-time.After(5 * time.Second):
				t.Fatal("failed commit did not finish")
			}
			if first.err != nil {
				t.Fatal(first.err)
			}
			assertAPIError(t, first.response, first.body, http.StatusServiceUnavailable, "idempotency_commit_failed")
			if first.response.Header.Get("Content-Type") != "application/json" ||
				first.response.Header.Get("X-Should-Retry") != "false" ||
				bytes.Contains(first.body, []byte("tool_calls")) || bytes.Contains(first.body, []byte("data:")) ||
				bytes.Contains(first.body, []byte("must-not-dispatch.txt")) {
				t.Fatalf("uncommitted call leaked: headers=%v body=%s", first.response.Header, first.body)
			}
			if err := restore(); err != nil {
				t.Fatal(err)
			}
			pending, err = journal.load(name)
			if err != nil || pending == nil || pending.Response != nil {
				t.Fatalf("failed final publication discarded pending marker: %+v %v", pending, err)
			}
			g.replan(t, driverPlan{Reply: "The uncertain generation must not be repeated."})
			again, body := g.keyedChat(t, "final-commit-failure", request)
			assertAPIError(t, again, body, http.StatusConflict, "idempotency_outcome_unknown")
			if g.runs(t) != 1 {
				t.Fatalf("failed commit regenerated: %d driver runs", g.runs(t))
			}
		})
	}
}
