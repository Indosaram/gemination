package main

import (
	"fmt"
	"strings"
	"unicode/utf8"
)

func buildContextMemory(middle []requestMessage, compactedTurns, maxBytes int) string {
	var userNotes []string
	var assistantNotes []string
	var artifacts []string
	seenArtifacts := make(map[string]struct{})
	toolCount, errorCount := 0, 0

	addArtifact := func(label, val string) {
		val = sanitizeSingleLine(val, 140)
		if val == "" || len(artifacts) >= 24 {
			return
		}
		item := label + ": " + val
		if _, exists := seenArtifacts[item]; exists {
			return
		}
		seenArtifacts[item] = struct{}{}
		artifacts = append(artifacts, item)
	}

	for _, msg := range middle {
		text, _ := textContent(msg.Content)
		switch msg.Role {
		case "user":
			if line := sanitizeSingleLine(text, 160); line != "" && len(userNotes) < 12 {
				userNotes = append(userNotes, "- "+line)
			}
		case "assistant":
			if line := sanitizeSingleLine(text, 180); line != "" && len(assistantNotes) < 12 {
				assistantNotes = append(assistantNotes, "- "+line)
			}
			for _, call := range msg.ToolCalls {
				toolCount++
				if args, ok := receiptObject([]byte(call.Function.Arguments), false); ok {
					for _, key := range []string{"path", "file", "target_file", "cwd", "command", "pattern", "work_key"} {
						if s, ok := args[key].(string); ok {
							addArtifact(call.Function.Name+"."+key, s)
						}
					}
				}
			}
		case "tool":
			lower := strings.ToLower(text)
			if strings.Contains(lower, "\"error\"") || strings.Contains(lower, "exited with code") && !strings.Contains(lower, "exited with code 0") {
				errorCount++
			}
		}
	}

	var b strings.Builder
	fmt.Fprintf(&b, "[System instruction — Compacted Session Memory]:\n<gemination-context-memory compacted_turns=%q compacted_messages=%q tool_calls=%q tool_errors=%q>\n",
		fmt.Sprintf("%d", compactedTurns), fmt.Sprintf("%d", len(middle)), fmt.Sprintf("%d", toolCount), fmt.Sprintf("%d", errorCount))
	if len(userNotes) > 0 {
		b.WriteString("User milestones:\n")
		b.WriteString(strings.Join(userNotes, "\n"))
		b.WriteByte('\n')
	}
	if len(artifacts) > 0 {
		b.WriteString("Files and commands touched:\n- ")
		b.WriteString(strings.Join(artifacts, "\n- "))
		b.WriteByte('\n')
	}
	if len(assistantNotes) > 0 {
		b.WriteString("Prior findings and actions:\n")
		b.WriteString(strings.Join(assistantNotes, "\n"))
		b.WriteByte('\n')
	}
	b.WriteString("</gemination-context-memory>")
	return truncateValidUTF8(b.String(), maxBytes)
}

func sanitizeSingleLine(text string, maxRunes int) string {
	fields := strings.Fields(text)
	if len(fields) == 0 {
		return ""
	}
	joined := strings.Join(fields, " ")
	if utf8.RuneCountInString(joined) <= maxRunes {
		return joined
	}
	runes := []rune(joined)
	return string(runes[:max(1, maxRunes-3)]) + "..."
}

func truncateValidUTF8(text string, maxBytes int) string {
	if len(text) <= maxBytes {
		return text
	}
	const closing = "\n...[truncated]\n</gemination-context-memory>"
	limit := max(64, maxBytes-len(closing))
	for limit > 0 && !utf8.RuneStart(text[limit]) {
		limit--
	}
	return text[:limit] + closing
}
