package main

import (
	"fmt"
	"os"
	"strconv"
	"strings"
)

const (
	// A client budget below Gemini Apps' smallest published plan window,
	// leaving room for formatting and tool instructions under maxPromptBytes.
	defaultContextWindow = 16_384
	defaultOutputTokens  = 4_096
)

type modelLimits struct {
	contextWindow uint64
	outputTokens  uint64
}

type gatewaySettings struct {
	traffic trafficPolicy
	limits  modelLimits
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
	return gatewaySettings{
		traffic: traffic,
		limits:  modelLimits{contextWindow: contextWindow, outputTokens: min(outputTokens, contextWindow)},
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
