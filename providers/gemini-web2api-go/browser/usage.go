package main

// estimateBytesTokens approximates token usage using the 3.5 UTF-8 bytes-per-token
// ratio used by OMP's context estimator so client compaction thresholds align.
func estimateBytesTokens(byteCount int) int {
	if byteCount <= 0 {
		return 0
	}
	return max(1, (byteCount*2+6)/7)
}

func estimateCompletionUsage(effectivePromptBytes int, message completionMessage) (map[string]int, int) {
	promptTokens := estimateBytesTokens(effectivePromptBytes)
	completionBytes := len(message.Content)
	for _, call := range message.ToolCalls {
		completionBytes += len(call.Function.Name) + len(call.Function.Arguments) + 16
	}
	completionTokens := estimateBytesTokens(completionBytes)
	return map[string]int{
		"prompt_tokens":     promptTokens,
		"completion_tokens": completionTokens,
		"total_tokens":      promptTokens + completionTokens,
	}, completionBytes
}
