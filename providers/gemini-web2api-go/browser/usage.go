package main

// estimateTokenCount approximates token usage using the 3.5 UTF-8 bytes-per-token
// ratio used by OMP's context estimator so client compaction thresholds align.
func estimateTokenCount(text string) int {
	if len(text) == 0 {
		return 0
	}
	return max(1, (len(text)*2+6)/7)
}

func estimateCompletionUsage(prompt string, message completionMessage) map[string]int {
	promptTokens := estimateTokenCount(prompt)
	completionBytes := len(message.Content)
	for _, call := range message.ToolCalls {
		completionBytes += len(call.Function.Name) + len(call.Function.Arguments) + 16
	}
	completionTokens := 0
	if completionBytes > 0 {
		completionTokens = max(1, (completionBytes*2+6)/7)
	}
	return map[string]int{
		"prompt_tokens":     promptTokens,
		"completion_tokens": completionTokens,
		"total_tokens":      promptTokens + completionTokens,
	}
}
