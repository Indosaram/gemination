package main

import (
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
)

const (
	// Default client budgets align with Gemini Web's ~160k token multi-turn
	// operating envelope while keeping single-turn web paste bounded.
	defaultContextWindow         = 163_840
	defaultOutputTokens          = 16_384
	defaultMaxPromptBytes        = 512 << 10
	minConfigurablePromptBytes   = 4 << 10
	maxConfigurablePromptBytes   = 4 << 20
	maxPromptBytesEnv            = "GEMINATION_MAX_PROMPT_BYTES"
	contextCompactionEnv         = "GEMINATION_CONTEXT_COMPACTION"
)

type modelLimits struct {
	contextWindow uint64
	outputTokens  uint64
}

type gatewaySettings struct {
	traffic           trafficPolicy
	limits            modelLimits
	maxPromptBytes    int
	compactionEnabled bool
}

func gatewaySettingsFromEnv() (gatewaySettings, error) {
	traffic, err := trafficPolicyFromEnv()
	if err != nil {
		return gatewaySettings{}, err
	}
	contextWindow, err := tokenLimitFromEnv("GEMINATION_CONTEXT_WINDOW", defaultContextWindow)
	if err != nil {
		return gatewaySettings{}, err
	}
	outputTokens, err := tokenLimitFromEnv("GEMINATION_MAX_OUTPUT_TOKENS", defaultOutputTokens)
	if err != nil {
		return gatewaySettings{}, err
	}
	maxPrompt, err := promptByteLimitFromEnv()
	if err != nil {
		return gatewaySettings{}, err
	}
	compaction, err := compactionFromEnv()
	if err != nil {
		return gatewaySettings{}, err
	}
	return gatewaySettings{
		traffic:           traffic,
		limits:            modelLimits{contextWindow: contextWindow, outputTokens: min(outputTokens, contextWindow)},
		maxPromptBytes:    maxPrompt,
		compactionEnabled: compaction,
	}, nil
}

func tokenLimitFromEnv(name string, fallback uint64) (uint64, error) {
	value := strings.TrimSpace(os.Getenv(name))
	if value == "" {
		return fallback, nil
	}
	// All values through 2^53-1 survive JSON decoding in JavaScript clients.
	limit, err := strconv.ParseUint(value, 10, 53)
	if err != nil || limit == 0 {
		return 0, fmt.Errorf("%s must be a whole number from 1 through 9007199254740991", name)
	}
	return limit, nil
}

func promptByteLimitFromEnv() (int, error) {
	value := strings.TrimSpace(os.Getenv(maxPromptBytesEnv))
	if value == "" {
		return defaultMaxPromptBytes, nil
	}
	limit, err := strconv.Atoi(value)
	if err != nil || limit < minConfigurablePromptBytes || limit > maxConfigurablePromptBytes {
		return 0, fmt.Errorf("%s must be an integer from %d through %d", maxPromptBytesEnv, minConfigurablePromptBytes, maxConfigurablePromptBytes)
	}
	return limit, nil
}

func compactionFromEnv() (bool, error) {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(contextCompactionEnv))) {
	case "", "auto":
		return true, nil
	case "off":
		return false, nil
	default:
		return false, errors.New(contextCompactionEnv + " must be auto or off")
	}
}
