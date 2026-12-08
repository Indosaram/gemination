package main

import (
	"strconv"
	"testing"
	"time"
)

func TestContinuationEvictsTheOldestOfSixtyFiveToolTurns(t *testing.T) {
	now := time.Unix(1700000000, 0)
	var cache continuationCache
	for i := byte(0); i < 65; i++ {
		cache.remember(continuationReceipt{
			key:                 continuationKey{i},
			browserContinuation: browserContinuation{browserConversation: browserConversation{ID: strconv.Itoa(int(i)), Turns: 1}},
		}, defaultContinuationTTL, now)
	}
	if cache.find(continuationKey{0}, now) != nil {
		t.Fatal("the oldest receipt survived capacity eviction")
	}
	for i := byte(1); i < 65; i++ {
		if cache.find(continuationKey{i}, now) == nil {
			t.Fatalf("receipt %d was evicted before the oldest", i)
		}
	}
}
