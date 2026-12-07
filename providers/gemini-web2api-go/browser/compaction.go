package main

import (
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
			end := i + 1
			for end < len(history) && len(pending) > 0 {
				if history[end].Role == "tool" {
					delete(pending, history[end].ToolCallID)
				}
				end++
			}
			if len(pending) == 0 {
				units = append(units, turnUnit{start: i, end: end})
				i = end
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
	if len(units) < 3 {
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
	if headEnd >= len(units)-1 {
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

	memoryBudgets := []int{min(24<<10, max(1024, maxBytes/6)), 2048, 768, 384}
	for ; tailStart < len(units); tailStart++ {
		if tailStart <= headEnd {
			continue
		}
		middleStart := units[headEnd].start
		middleEnd := units[tailStart-1].end
		for _, memBudget := range memoryBudgets {
			memory := buildContextMemory(s.history[middleStart:middleEnd], tailStart-headEnd, memBudget)
			compacted := make([]map[string]any, 0, len(s.formatted))
			for _, u := range units[:headEnd] {
				compacted = append(compacted, s.formatted[u.start:u.end]...)
			}
			compacted = append(compacted, map[string]any{"role": "system", "content": memory})
			for _, u := range units[tailStart:] {
				compacted = append(compacted, s.formatted[u.start:u.end]...)
			}
			prompt := app.FormatPrompt(compacted, s.tools.definitions, s.tools.choice, s.tools.nonce)
			if len(prompt) <= maxBytes {
				return compactionResult{
					prompt:            prompt,
					compactedTurns:    tailStart - headEnd,
					compactedMessages: middleEnd - middleStart,
				}, true
			}
		}
	}
	return compactionResult{}, false
}
