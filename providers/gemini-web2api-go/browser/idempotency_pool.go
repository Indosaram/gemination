package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"time"
)

const journalStripes = 4096

var journalStripeName = regexp.MustCompile("^request-([0-3][0-9]{3}|40[0-8][0-9]|409[0-5])\\.lock$")

// Legacy journals keep their namespace lease. Pool journals use a fixed
// number of permanent key stripes; a collision refuses another send.
func (j requestJournal) acquireRequest(key string) (*os.File, error) {
	if !j.parallel {
		return j.acquire()
	}
	lease, err := j.acquire()
	if err != nil {
		if !errors.Is(err, errDriverBusy) {
			return nil, err
		}
	} else {
		lease.Close()
	}
	stripe, _ := strconv.ParseUint(j.recordName(key)[:4], 16, 16)
	return tryBrowserAccountLock(filepath.Join(j.dir, fmt.Sprintf("request-%04d.lock", stripe%journalStripes)))
}

func (j requestJournal) transaction(ctx context.Context, operation func() error) error {
	if !j.parallel {
		return operation()
	}
	// Never hold this store lease while the browser runs.
	deadline := time.NewTimer(2 * time.Second)
	defer deadline.Stop()
	for {
		lease, err := j.acquire()
		if err == nil {
			defer lease.Close()
			return operation()
		}
		if !errors.Is(err, errDriverBusy) {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-deadline.C:
			return errors.New("journal store is busy")
		case <-time.After(5 * time.Millisecond):
		}
	}
}
