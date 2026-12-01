package main

import (
	"errors"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
)

const (
	errorReplyRetryDelayEnv = "GEMINATION_ERROR_REPLY_RETRY_DELAY"
	errorReplyLimitEnv      = "GEMINATION_ERROR_REPLY_LIMIT"
	errorReplyCooldownEnv   = "GEMINATION_ERROR_REPLY_COOLDOWN"
)

// trafficPolicy bounds the Gemini Web sends of the gateway's account after
// Gemini ends turns with its own error sentence. OMP's HTTP transport sends
// one request up to 6 times while the responses allow a retry, so the gateway
// spaces those sends out and stops them at the limit.
type trafficPolicy struct {
	retryDelay time.Duration // minimum wait after an error turn before the account sends again
	limit      int           // consecutive error turns that start the cooldown
	cooldown   time.Duration // time the account sends nothing after reaching the limit
}

func trafficPolicyFromEnv() (trafficPolicy, error) {
	policy := trafficPolicy{retryDelay: 15 * time.Second, limit: 2, cooldown: 15 * time.Minute}
	if value := strings.TrimSpace(os.Getenv(errorReplyRetryDelayEnv)); value != "" {
		delay, err := time.ParseDuration(value)
		if err != nil || delay < 0 {
			return policy, errors.New(errorReplyRetryDelayEnv + " must be a duration of zero or more, such as 15s")
		}
		policy.retryDelay = delay
	}
	if value := strings.TrimSpace(os.Getenv(errorReplyLimitEnv)); value != "" {
		limit, err := strconv.Atoi(value)
		if err != nil || limit < 1 {
			return policy, errors.New(errorReplyLimitEnv + " must be a whole number of at least 1")
		}
		policy.limit = limit
	}
	if value := strings.TrimSpace(os.Getenv(errorReplyCooldownEnv)); value != "" {
		cooldown, err := time.ParseDuration(value)
		if err != nil || cooldown <= 0 {
			return policy, errors.New(errorReplyCooldownEnv + " must be a positive duration, such as 15m")
		}
		policy.cooldown = cooldown
	}
	return policy, nil
}

// refuseRetry tells the client not to send the request again on its own. A
// positive wait also tells it when the account sends again.
func refuseRetry(w http.ResponseWriter, wait time.Duration) {
	if wait > 0 {
		seconds := max(1, (wait+time.Second-1)/time.Second)
		w.Header().Set("Retry-After", strconv.FormatInt(int64(seconds), 10))
	}
	w.Header().Set("X-Should-Retry", "false")
}
