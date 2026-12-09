package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestMemorySearchFindsMiddleUTF8IdentifiersSymbolsAndSourceRanges(t *testing.T) {
	store := newMemoryStore(t.TempDir(), memoryTestKey)
	output := strings.Repeat("무관 로그 정상 처리. ", 1600) +
		"\n중요 결정: 배포설정은 /srv/app/config.yaml 의 AUTH_TIMEOUT=7300 과 pkg::Apply를 사용한다.\n" +
		strings.Repeat("다른 로그 계속 처리. ", 1600)
	raw, err := json.Marshal(map[string]any{"role": "tool", "tool_call_id": "call_middle", "content": output})
	if err != nil {
		t.Fatal(err)
	}
	call := memoryEvent{ID: "call-event", Message: json.RawMessage(`{"role":"assistant","content":null,"tool_calls":[{"id":"call_middle","type":"function","function":{"name":"read_file","arguments":"{\"path\":\"/srv/app/config.yaml\"}"}}]}`)}
	resultEvent := memoryEvent{ID: "result-event", Message: raw, SourceRefs: []memorySourceRef{{URI: "omp-session:s#result-event", StartLine: 101, EndLine: 101}}}
	mustMemoryAppend(t, store, "s", call, resultEvent)
	for _, query := range []string{"배포설정 AUTH_TIMEOUT", "pkg::Apply", "/srv/app/config.yaml"} {
		result, err := store.search(context.Background(), "s", query, 2048, 4)
		if err != nil || len(result.Hits) == 0 {
			t.Fatalf("%q search = %+v, %v", query, result, err)
		}
		found := false
		for _, hit := range result.Hits {
			if hit.ID != "result-event" {
				continue
			}
			found = true
			if hit.Role != "tool" || hit.ToolCallID != "call_middle" || hit.Field != "content" ||
				hit.StartByte < 1000 || hit.EndByte > len(output) || output[hit.StartByte:hit.EndByte] != hit.Excerpt ||
				!utf8.ValidString(hit.Excerpt) || len(hit.SourceRefs) != 1 || hit.SourceRefs[0] != resultEvent.SourceRefs[0] {
				t.Fatalf("source hit = %+v", hit)
			}
			if !strings.Contains(hit.Excerpt, "AUTH_TIMEOUT=7300") {
				t.Fatalf("middle fact omitted: %q", hit.Excerpt)
			}
		}
		if !found {
			t.Fatalf("raw tool result absent for query %q", query)
		}
		if result.Bytes > 2048 {
			t.Fatalf("result exceeded budget: %d", result.Bytes)
		}
	}
	read, err := store.read(context.Background(), "s", "call-event")
	if err != nil || !bytes.Equal(read.Message, call.Message) {
		t.Fatalf("tool call argument identity lost: %v", err)
	}
}

func TestMemoryNativeMessagesExcludeHiddenContentAndPreserveToolIdentity(t *testing.T) {
	store := newMemoryStore(t.TempDir(), memoryTestKey)
	call := memoryEvent{ID: "native-call", Message: json.RawMessage(`{
		"role":"assistant",
		"content":[
			{"type":"thinking","thinking":"HIDDEN_THINKING_SENTINEL"},
			{"type":"image","mimeType":"image/png","data":"HIDDEN_IMAGE_SENTINEL"},
			{"type":"toolCall","id":"native-pair","name":"read","arguments":{"path":"src/설정.go","pattern":"배송정책"}},
			{"type":"text","text":"공개 조사 단계"}
		],
		"reasoning":"HIDDEN_REASONING_SENTINEL",
		"thinkingSignature":"HIDDEN_SIGNATURE_SENTINEL"
	}`)}
	result := memoryEvent{ID: "native-result", Message: json.RawMessage(`{"role":"toolResult","toolCallId":"native-pair","content":[{"type":"text","text":"배송정책: 반품 가능 기간은 14일"}],"details":{"exitCode":0}}`)}
	mustMemoryAppend(t, store, "s", call, result)
	for _, query := range []string{"HIDDEN_THINKING_SENTINEL", "HIDDEN_IMAGE_SENTINEL", "HIDDEN_REASONING_SENTINEL", "HIDDEN_SIGNATURE_SENTINEL"} {
		search, err := store.search(context.Background(), "s", query, 2048, 4)
		if err != nil || len(search.Hits) != 0 {
			t.Fatalf("hidden content indexed for %q: %+v, %v", query, search, err)
		}
	}
	search, err := store.search(context.Background(), "s", "src/설정.go", 2048, 4)
	if err != nil || len(search.Hits) == 0 || search.Hits[0].ID != "native-call" || len(search.Hits[0].ToolCallIDs) != 1 || search.Hits[0].ToolCallIDs[0] != "native-pair" {
		t.Fatalf("native call search = %+v, %v", search, err)
	}
	search, err = store.search(context.Background(), "s", "반품 기간", 2048, 4)
	if err != nil || len(search.Hits) == 0 || search.Hits[0].Role != "toolResult" || search.Hits[0].ToolCallID != "native-pair" {
		t.Fatalf("native result search = %+v, %v", search, err)
	}
	read, err := store.read(context.Background(), "s", "native-call")
	if err != nil || !bytes.Equal(read.Message, call.Message) {
		t.Fatalf("native source was changed: %v", err)
	}
}

func TestMemoryVisibleAncestryFiltersBeforeTopK(t *testing.T) {
	store := newMemoryStore(t.TempDir(), memoryTestKey)
	mustMemoryAppend(t, store, "s",
		memoryFixtureEvent(t, "ancestor", "user", "RELEASE_FLAG common ancestor"),
		memoryFixtureEvent(t, "branch-a", "assistant", "RELEASE_FLAG branch A value 31"),
		memoryFixtureEvent(t, "branch-b", "assistant", "RELEASE_FLAG branch B private value 79"),
	)
	search, err := store.searchVisible(context.Background(), "s", "RELEASE_FLAG", 4096, 8, []string{"ancestor", "branch-a"})
	if err != nil || len(search.Hits) != 2 {
		t.Fatalf("visible search = %+v, %v", search, err)
	}
	for _, hit := range search.Hits {
		if hit.ID == "branch-b" || strings.Contains(hit.Excerpt, "79") {
			t.Fatal("sibling branch leaked")
		}
	}
	empty, err := store.searchVisible(context.Background(), "s", "RELEASE_FLAG", 4096, 8, []string{})
	if err != nil || len(empty.Hits) != 0 || empty.Sequence != 3 {
		t.Fatalf("empty visibility = %+v, %v", empty, err)
	}
	all, err := store.searchVisible(context.Background(), "s", "RELEASE_FLAG", 4096, 8, nil)
	if err != nil || len(all.Hits) != 3 {
		t.Fatalf("explicit whole session = %+v, %v", all, err)
	}
}

func TestMemoryCompleteScoresSurviveMoreThanCandidateCapDistractors(t *testing.T) {
	store := newMemoryStore(t.TempDir(), memoryTestKey)
	mustMemoryAppend(t, store, "s", memoryFixtureEvent(t, "old-intersection", "user", "cedar harbor decisive shared evidence"))
	batch := make([]memoryEvent, 0, maxMemoryBatchEvents)
	for i := 0; i < memoryMaxCandidates+32; i++ {
		for _, term := range []string{"cedar", "harbor"} {
			id := fmt.Sprintf("%s-only-%d", term, i)
			batch = append(batch, memoryFixtureEvent(t, id, "assistant", term+" irrelevant recent evidence"))
			if len(batch) == maxMemoryBatchEvents {
				mustMemoryAppend(t, store, "s", batch...)
				batch = batch[:0]
			}
		}
	}
	if len(batch) > 0 {
		mustMemoryAppend(t, store, "s", batch...)
	}
	search, err := store.search(context.Background(), "s", "cedar harbor", 2048, 1)
	if err != nil || len(search.Hits) != 1 || search.Hits[0].ID != "old-intersection" {
		t.Fatalf("partial score evicted old intersection = %+v, %v", search, err)
	}
}

func TestMemoryCropMapsCaseFoldBackToOriginalUTF8Bytes(t *testing.T) {
	store := newMemoryStore(t.TempDir(), memoryTestKey)
	text := strings.Repeat("İK", 140) + " NEEDLE_FACT=최종값 " + strings.Repeat("후속", 80)
	mustMemoryAppend(t, store, "s", memoryFixtureEvent(t, "unicode-fold", "assistant", text))
	search, err := store.search(context.Background(), "s", "NEEDLE_FACT", 512, 1)
	if err != nil || len(search.Hits) != 1 {
		t.Fatalf("cropped search = %+v, %v", search, err)
	}
	hit := search.Hits[0]
	if !strings.Contains(hit.Excerpt, "NEEDLE_FACT=최종값") || !utf8.ValidString(hit.Excerpt) ||
		text[hit.StartByte:hit.EndByte] != hit.Excerpt || search.Bytes > 512 {
		t.Fatalf("folded byte offset cropped wrong source = %+v", hit)
	}
}

func TestMemoryEqualRelevancePrefersLatestEvidenceAndRetainsOlderSource(t *testing.T) {
	store := newMemoryStore(t.TempDir(), memoryTestKey)
	mustMemoryAppend(t, store, "s",
		memoryFixtureEvent(t, "old", "user", "AUTH_TIMEOUT=30 was the old setting"),
		memoryFixtureEvent(t, "new", "user", "AUTH_TIMEOUT=75 is the final setting"),
		memoryFixtureEvent(t, "distractor", "assistant", "auth and timeout are related words"),
	)
	search, err := store.search(context.Background(), "s", "AUTH_TIMEOUT", 2048, 2)
	if err != nil || len(search.Hits) != 2 || search.Hits[0].ID != "new" || search.Hits[1].ID != "old" {
		t.Fatalf("source recency ordering = %+v, %v", search, err)
	}
}
