package main

import (
	"maps"
	"slices"

	"github.com/remorser58/gemination/providers/gemini-web2api-go/browser/internal/app"
)

type compactionResult struct {
	prompt            string
	compactedTurns    int
	compactedMessages int
}

type turnUnit struct {
	start int
	end   int
}

// partitionTurnUnits groups each assistant tool-call batch together with its
// matching tool results (including interleaved turns) so compaction never splits pairs.
func partitionTurnUnits(history []requestMessage) []turnUnit {
	units := make([]turnUnit, 0, len(history))
	for i := 0; i < len(history); {
		msg := history[i]
		if msg.Role == "assistant" && len(msg.ToolCalls) > 0 {
			pending := make(map[string]struct{}, len(msg.ToolCalls))
			for _, call := range msg.ToolCalls {
				pending[call.ID] = struct{}{}
			}
			lastToolEnd := i + 1
			for end := i + 1; end < len(history) && len(pending) > 0; end++ {
				if history[end].Role == "tool" {
					if _, matched := pending[history[end].ToolCallID]; matched {
						delete(pending, history[end].ToolCallID)
						lastToolEnd = end + 1
					}
				}
			}
			if lastToolEnd > i+1 {
				units = append(units, turnUnit{start: i, end: lastToolEnd})
				i = lastToolEnd
				continue
			}
		}
		units = append(units, turnUnit{start: i, end: i + 1})
		i++
	}
	return units
}

func estimateFormattedUnitBytes(formatted []map[string]any, unit turnUnit) int {
	total := 0
	for i := unit.start; i < unit.end; i++ {
		if text, ok := formatted[i]["content"].(string); ok {
			total += len(text) + 32
		}
		if tcs, ok := formatted[i]["tool_calls"].([]any); ok {
			for _, tc := range tcs {
				if m, ok := tc.(map[string]any); ok {
					if fn, ok := m["function"].(map[string]any); ok {
						if name, ok := fn["name"].(string); ok {
							total += len(name)
						}
						if args, ok := fn["arguments"].(string); ok {
							total += len(args) + 48
						}
					}
				}
			}
		}
	}
	return total
}

// compactSubmission applies OMP-style rolling structured compaction when a
// cold-start or failover prompt exceeds maxBytes: it preserves pinned system
// instructions + initial goal, summarizes middle turns into a deterministic
// ledger, and retains complete recent turn units.
func compactSubmission(s submission, maxBytes int) (compactionResult, bool) {
	if len(s.history) < 2 || len(s.formatted) != len(s.history) || maxBytes <= 0 {
		return compactionResult{}, false
	}
	units := partitionTurnUnits(s.history)
	if len(units) < 2 {
		return compactionResult{}, false
	}

	headEnd := 0
	for headEnd < len(units)-1 {
		u := units[headEnd]
		role := s.history[u.start].Role
		if role == "system" || role == "developer" {
			headEnd++
			continue
		}
		break
	}
	if headEnd < len(units)-1 && s.history[units[headEnd].start].Role == "user" {
		headEnd++
	}
	if headEnd >= len(units) {
		return compactionResult{}, false
	}

	tailBudget := max(1024, (maxBytes*60)/100)
	tailStart := len(units) - 1
	keptBytes := estimateFormattedUnitBytes(s.formatted, units[tailStart])
	for tailStart-1 > headEnd {
		nextBytes := estimateFormattedUnitBytes(s.formatted, units[tailStart-1])
		if keptBytes+nextBytes > tailBudget {
			break
		}
		tailStart--
		keptBytes += nextBytes
	}

	// The pinned head is every message before unit headEnd. It is empty when
	// nothing is pinned, as for a history that starts with an assistant message.
	verbatimHead := s.formatted[:units[headEnd].start]
	memoryBudgets := []int{min(24<<10, max(1024, maxBytes/6)), 2048, 768, 384}
	if res, ok := searchCompactedTail(s, verbatimHead, units, headEnd, tailStart, maxBytes, memoryBudgets); ok { return res, true }
	if shrunkHead, ok := shrinkPinnedUserHead(s, units, headEnd, maxBytes); ok {
		if res, ok := searchCompactedTail(s, shrunkHead, units, headEnd, tailStart, maxBytes, []int{2048, 768, 384}); ok { return res, true }
		if tailStart == headEnd {
			if res, ok := formatCompactedCandidate(s, shrunkHead, units, headEnd, tailStart, 384, maxBytes, nil); ok { return res, true }
		}
		if res, ok := shrinkTrailingToolOutputs(s, shrunkHead, units, headEnd, maxBytes); ok { return res, true }
	}
	if res, ok := shrinkTrailingToolOutputs(s, verbatimHead, units, headEnd, maxBytes); ok { return res, true }
	return compactionResult{}, false
}

func searchCompactedTail(s submission, head []map[string]any, units []turnUnit, headEnd, tailStart, maxBytes int, memoryBudgets []int) (compactionResult, bool) {
	for ; tailStart < len(units); tailStart++ {
		if tailStart <= headEnd {
			continue
		}
		for _, memBudget := range memoryBudgets {
			if res, ok := formatCompactedCandidate(s, head, units, headEnd, tailStart, memBudget, maxBytes, nil); ok {
				return res, true
			}
		}
	}
	return compactionResult{}, false
}

func shrinkTrailingToolOutputs(s submission, head []map[string]any, units []turnUnit, headEnd, maxBytes int) (compactionResult, bool) {
	last := units[len(units)-1]
	if headEnd >= len(units) || last.end <= last.start {
		return compactionResult{}, false
	}
	tail := make([]map[string]any, 0, last.end-last.start)
	for _, msg := range s.formatted[last.start:last.end] {
		tail = append(tail, maps.Clone(msg))
	}
	orig := make([]string, len(tail))
	toolCount := 0
	for i, cloned := range tail {
		if cloned["role"] == "tool" {
			toolCount++
			orig[i], _ = cloned["content"].(string)
		}
	}
	if toolCount == 0 {
		return compactionResult{}, false
	}
	for _, capBytes := range []int{max(256, maxBytes/(4*toolCount)), 256, 128} {
		for i, cloned := range tail {
			if cloned["role"] == "tool" && len(orig[i]) > capBytes {
				cloned["content"] = truncateUTF8Prefix(orig[i], capBytes) + "\n...[tool output truncated]"
			}
		}
		if res, ok := formatCompactedCandidate(s, head, units, headEnd, len(units)-1, 384, maxBytes, tail); ok {
			return res, true
		}
	}
	return compactionResult{}, false
}

func formatCompactedCandidate(s submission, head []map[string]any, units []turnUnit, headEnd, tailStart, memBudget, maxBytes int, tailOverride []map[string]any) (compactionResult, bool) {
	middleStart, middleEnd := 0, 0
	compacted := make([]map[string]any, 0, len(head)+1+len(s.formatted)-units[tailStart].start)
	compacted = append(compacted, head...)
	if tailStart > headEnd {
		middleStart, middleEnd = units[headEnd].start, units[tailStart-1].end
		memory := buildContextMemory(s.history[middleStart:middleEnd], tailStart-headEnd, memBudget)
		compacted = append(compacted, map[string]any{"role": "system", "content": memory})
	}
	if tailOverride != nil {
		compacted = append(compacted, tailOverride...)
	} else {
		for _, u := range units[tailStart:] {
			compacted = append(compacted, s.formatted[u.start:u.end]...)
		}
	}
	prompt := appendResponseFormatPrompt(
		app.FormatPrompt(compacted, s.tools.definitions, s.tools.choice, s.tools.nonce, s.tools.allowParallel),
		s.responseFormat,
	)
	if len(prompt) > maxBytes {
		return compactionResult{}, false
	}
	return compactionResult{prompt: prompt, compactedTurns: tailStart - headEnd, compactedMessages: middleEnd - middleStart}, true
}

func shrinkPinnedUserHead(s submission, units []turnUnit, headEnd, maxBytes int) ([]map[string]any, bool) {
	if headEnd <= 0 || s.history[units[headEnd-1].start].Role != "user" { return nil, false }
	userIdx := units[headEnd-1].start
	capBytes := max(256, maxBytes/6)
	raw, ok := s.formatted[userIdx]["content"].(string)
	if !ok || len(raw) <= capBytes { return nil, false }
	head := slices.Clone(s.formatted[units[0].start:units[headEnd-1].end])
	cloned := maps.Clone(s.formatted[userIdx])
	cloned["content"] = truncateUTF8Prefix(raw, capBytes) + "\n...[initial message truncated]"
	head[len(head)-1] = cloned
	return head, true
}
