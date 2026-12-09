package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"sort"
	"strings"
)

func rawRole(raw json.RawMessage) string {
	var m struct {
		Role string `json:"role"`
	}
	_ = json.Unmarshal(raw, &m)
	return m.Role
}
func rawMessage(role, text string) json.RawMessage {
	data, _ := json.Marshal(map[string]any{"role": role, "content": text})
	return data
}

func rawMemoryEvidence(raw json.RawMessage) bool {
	var message struct {
		Recall bool `json:"_gemination_memory_recall"`
	}
	_ = json.Unmarshal(raw, &message)
	return message.Recall
}

func newMemoryEvidence(text string) json.RawMessage {
	data, _ := json.Marshal(map[string]any{"role": "user", "content": text, "_gemination_memory_recall": true})
	return data
}
func rawEqual(a, b json.RawMessage) bool {
	var aa, bb bytes.Buffer
	return json.Compact(&aa, a) == nil && json.Compact(&bb, b) == nil && bytes.Equal(aa.Bytes(), bb.Bytes())
}
func appendUniqueRaw(items []json.RawMessage, raw json.RawMessage) []json.RawMessage {
	for _, old := range items {
		if rawEqual(old, raw) {
			return items
		}
	}
	return append(items, append(json.RawMessage(nil), raw...))
}

func managedQuestion(incoming, active []json.RawMessage) string {
	for _, messages := range [][]json.RawMessage{incoming, active} {
		for i := len(messages) - 1; i >= 0; i-- {
			var message requestMessage
			if json.Unmarshal(messages[i], &message) == nil && message.Role == "user" {
				text, _ := textContent(message.Content)
				if !rawMemoryEvidence(messages[i]) {
					return truncateUTF8Prefix(text, memoryMaxQueryBytes)
				}
			}
		}
	}
	return ""
}

func compactManagedTool(raw json.RawMessage, eventID, query string, budget int) json.RawMessage {
	var message map[string]json.RawMessage
	if json.Unmarshal(raw, &message) != nil || rawRole(raw) != "tool" {
		return raw
	}
	var content any
	if json.Unmarshal(message["content"], &content) != nil {
		return raw
	}
	text, ok := textContent(content)
	if !ok || len(text) <= budget {
		return raw
	}
	var b strings.Builder
	fmt.Fprintf(&b, "Archived tool result: event %s; original text %d UTF-8 bytes. Exact original remains in local memory.\n", eventID, len(text))
	edge := max(128, budget/4)
	b.WriteString(truncateUTF8Prefix(text, edge))
	b.WriteString("\n[... archived middle ...]\n")
	remaining := budget / 3
	lower := strings.ToLower(text)
	for _, term := range strings.Fields(strings.ToLower(query)) {
		term = strings.Trim(term, ".,:;!?()[]{}\"'")
		if len(term) < 3 || remaining < 128 {
			continue
		}
		foldedAt := strings.Index(lower, term)
		if foldedAt < 0 {
			continue
		}
		at := memoryOriginalFoldOffset(text, foldedAt)
		if at < edge || at >= len(text)-edge {
			continue
		}
		start := max(0, at-128)
		for start > 0 && !isUTF8Boundary(text, start) {
			start--
		}
		excerpt := truncateUTF8Prefix(text[start:], min(512, remaining))
		fmt.Fprintf(&b, "[bytes %d..%d] %s\n", start, start+len(excerpt), excerpt)
		remaining -= len(excerpt)
	}
	start := max(0, len(text)-edge)
	for start < len(text) && !isUTF8Boundary(text, start) {
		start++
	}
	b.WriteString("[... tail ...]\n")
	b.WriteString(text[start:])
	message["content"], _ = json.Marshal(b.String())
	encoded, _ := json.Marshal(message)
	return encoded
}

// A single serialized budget covers all explicitly selected sources, including
// provenance and framing. Source count must not multiply the prompt budget.
func boundedManagedEvidence(hits []memoryHit, budget int) string {
	sort.SliceStable(hits, func(i, j int) bool { return hits[i].Score > hits[j].Score })
	selected := make([]memoryHit, 0, len(hits))
	for _, hit := range hits {
		for {
			candidate := append(append([]memoryHit(nil), selected...), hit)
			if len(memoryEvidenceText(candidate)) <= budget {
				selected = candidate
				break
			}
			if len(hit.Excerpt) <= 64 {
				break
			}
			hit.Excerpt = truncateUTF8Prefix(hit.Excerpt, max(64, len(hit.Excerpt)/2))
			hit.EndByte = hit.StartByte + len(hit.Excerpt)
		}
	}
	return memoryEvidenceText(selected)
}

func (g *gateway) compileManaged(ctx context.Context, id string, state *managedState, fields map[string]json.RawMessage, incoming []json.RawMessage, operation string) ([]json.RawMessage, []json.RawMessage, json.RawMessage, uint64, []byte, *apiError) {
	fail := func(problem *apiError) ([]json.RawMessage, []json.RawMessage, json.RawMessage, uint64, []byte, *apiError) {
		return nil, nil, nil, 0, nil, problem
	}
	budget := min(g.maxPromptBytes, max(1024, g.limits.nativeContextBytes()*2/3))
	pins := append([]json.RawMessage(nil), state.Pins...)
	anchor := append(json.RawMessage(nil), state.Anchor...)
	query := managedQuestion(incoming, state.Active)
	fresh := make([]json.RawMessage, len(incoming))
	for i, raw := range incoming {
		switch rawRole(raw) {
		case "system", "developer":
			pins = appendUniqueRaw(pins, raw)
		case "user":
			if len(anchor) == 0 {
				anchor = append(json.RawMessage(nil), raw...)
			}
		}
		fresh[i] = compactManagedTool(raw, g.managedID(id, operation+"/input/"+fmt.Sprint(i)), query, max(512, budget/12))
	}
	active := append([]json.RawMessage(nil), state.Active...)
	incomingStart := len(active)
	latestUser := -1
	for i, raw := range incoming {
		if rawRole(raw) == "user" {
			latestUser = i
		}
	}
	// Recall once per user turn, then persist that exact data message in the active
	// epoch. It remains stable across native continuation, tool loops and retries.
	if latestUser >= 0 && strings.TrimSpace(query) != "" {
		evidenceBudget := min(12<<10, budget/8)
		sources := []string{g.managedID(id, "archive")}
		seen := map[string]bool{sources[0]: true}
		for _, source := range state.Sources {
			if !seen[source] {
				sources = append(sources, source)
				seen[source] = true
			}
		}
		var hits []memoryHit
		for _, source := range sources {
			result, err := g.memory.search(ctx, source, query, max(512, evidenceBudget), min(8, maxMemoryHits))
			if err != nil {
				return fail(&apiError{http.StatusServiceUnavailable, "memory_error", "memory_retrieval_failed", "Local historical evidence could not be verified. Nothing was sent."})
			}
			for _, hit := range result.Hits {
				hit.SourceRefs = append([]memorySourceRef{{URI: "gemination-memory:" + source + "#" + hit.ID}}, hit.SourceRefs...)
				hits = append(hits, hit)
			}
		}
		if evidence := boundedManagedEvidence(hits, evidenceBudget); evidence != "" {
			// Evidence belongs to this turn and must survive the same rollover as
			// its question. Insert only after any preceding complete tool batch.
			withEvidence := append([]json.RawMessage(nil), fresh[:latestUser]...)
			withEvidence = append(withEvidence, newMemoryEvidence(evidence))
			fresh = append(withEvidence, fresh[latestUser:]...)
		}
	}
	active = append(active, fresh...)
	fields["_gemination_session"], _ = json.Marshal(g.managedID(id, "continuation"))
	encode := func(candidate []json.RawMessage) ([]byte, submission, *apiError) {
		public := append([]json.RawMessage(nil), candidate...)
		for i, raw := range public {
			if rawMemoryEvidence(raw) {
				var message struct {
					Content string `json:"content"`
				}
				if json.Unmarshal(raw, &message) != nil {
					return nil, submission{}, invalidRequest("Invalid local evidence.")
				}
				public[i] = rawMessage("user", message.Content)
			}
		}
		fields["messages"], _ = json.Marshal(public)
		encoded, err := json.Marshal(fields)
		if err != nil {
			return nil, submission{}, invalidRequest("Cannot encode managed context.")
		}
		s, problem := parseSubmission(encoded)
		return encoded, s, problem
	}
	encoded, submission, problem := encode(active)
	if problem != nil {
		return fail(problem)
	}
	epoch := max(uint64(1), state.Epoch)
	if len(submission.prompt) <= budget {
		return active, pins, anchor, epoch, encoded, nil
	}
	units := partitionTurnUnits(submission.history)
	var currentTask, currentEvidence json.RawMessage
	for i := len(active) - 1; i >= 0; i-- {
		if rawRole(active[i]) == "user" && !rawMemoryEvidence(active[i]) {
			currentTask = active[i]
			if i > 0 && rawMemoryEvidence(active[i-1]) {
				currentEvidence = active[i-1]
			}
			break
		}
	}
	mandatory := len(units) - 1
	for i, u := range units {
		if u.end > incomingStart {
			mandatory = i
			break
		}
	}
	// All instructions remain verbatim; preserve the original goal and a complete
	// recent suffix. Older records remain addressable in the immutable archive.
	candidate := func(start int) []json.RawMessage {
		out := append([]json.RawMessage(nil), pins...)
		tail := active[units[start].start:]
		hasAnchor := len(anchor) == 0
		for _, raw := range tail {
			if rawEqual(raw, anchor) {
				hasAnchor = true
				break
			}
		}
		if !hasAnchor && !rawEqual(anchor, currentTask) {
			out = append(out, anchor)
		}
		// A long tool loop can span several context epochs after a later user
		// question. Keep that task and its frozen evidence, not only the first goal.
		for _, protected := range []json.RawMessage{currentEvidence, currentTask} {
			if len(protected) == 0 {
				continue
			}
			found := false
			for _, raw := range tail {
				if rawEqual(raw, protected) {
					found = true
					break
				}
			}
			if !found {
				out = appendUniqueRaw(out, protected)
			}
		}
		for _, raw := range tail {
			if role := rawRole(raw); role != "system" && role != "developer" {
				out = append(out, raw)
			}
		}
		return out
	}
	minimal := candidate(mandatory)
	minimalBytes, minimalSubmission, problem := encode(minimal)
	if problem != nil {
		return fail(problem)
	}
	if len(minimalSubmission.prompt) > budget {
		return fail(&apiError{http.StatusBadRequest, "invalid_request_error", "context_budget_exceeded", "Current instructions, goal, tool definitions and unfinished/new work exceed the safe context budget. They were not silently truncated."})
	}
	start, used := mandatory, 0
	for i := len(units) - 1; i >= 0; i-- {
		unit := units[i]
		size := 0
		for _, raw := range active[unit.start:unit.end] {
			size += len(raw)
		}
		if i < mandatory && used+size > budget*3/5 {
			break
		}
		used += size
		start = i
	}
	// Bounded halving creates headroom without repeatedly parsing every possible
	// suffix. Every proposed cut was produced by partitionTurnUnits.
	for start < mandatory {
		selected := candidate(start)
		payload, s, problem := encode(selected)
		if problem != nil {
			return fail(problem)
		}
		if len(s.prompt) <= budget {
			return selected, pins, anchor, state.Epoch + 1, payload, nil
		}
		start += (mandatory - start + 1) / 2
	}
	return minimal, pins, anchor, state.Epoch + 1, minimalBytes, nil
}
