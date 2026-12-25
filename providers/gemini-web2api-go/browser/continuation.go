package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"slices"
	"strings"
	"time"

	"github.com/remorser58/gemination/providers/gemini-web2api-go/browser/internal/app"
)

const (
	maxContinuationReceipts = 64
	defaultContinuationTTL  = 10 * time.Minute
)

type continuationKey [sha256.Size]byte

type continuationReceipt struct {
	browserContinuation
	key         continuationKey
	promptBytes int
	expires     time.Time
}

// Only the holder of the gateway's active slot reads or changes these receipts.
// Neither the request settings nor any message content survives the request.
type continuationCache []continuationReceipt

func (cache continuationCache) find(key continuationKey, now time.Time) *continuationReceipt {
	for i := range cache {
		if cache[i].key == key && now.Before(cache[i].expires) {
			return &cache[i]
		}
	}
	return nil
}

func (cache *continuationCache) consume(key continuationKey) bool {
	before := len(*cache)
	*cache = slices.DeleteFunc(*cache, func(entry continuationReceipt) bool { return entry.key == key })
	return len(*cache) != before
}

func (cache *continuationCache) remember(entry continuationReceipt, ttl time.Duration, now time.Time) bool {
	conflict := false
	*cache = slices.DeleteFunc(*cache, func(old continuationReceipt) bool {
		if !now.Before(old.expires) {
			return true
		}
		if old.ID == entry.ID || old.key == entry.key {
			conflict = true
			return true
		}
		return false
	})
	if conflict {
		// Two fresh replies claim the same native chat or the same public history.
		return false
	}
	if len(*cache) == maxContinuationReceipts {
		*cache = slices.Delete(*cache, 0, 1)
	}
	if ttl <= 0 {
		ttl = defaultContinuationTTL
	}
	entry.expires = now.Add(ttl)
	*cache = append(*cache, entry)
	return true
}

// Bind persistent conversation settings (model, tools, user) while ignoring
// per-request sampling/storage/token-limit hints that commonly vary between SDK calls.
func continuationScope(body []byte) (continuationKey, bool) {
	return continuationScopeWithIgnored(body, "", nil, []string{
		"messages", "stream", "stream_options",
		"max_tokens", "max_completion_tokens", "temperature", "top_p",
		"stop", "store", "n", "seed",
		"frequency_penalty", "presence_penalty", "metadata", "service_tier",
	})
}

func continuationScopeWithIgnored(body []byte, protocolTag string, extra map[string]any, ignored []string) (continuationKey, bool) {
	rawFields, ok := receiptObject(body, false)
	if !ok {
		return continuationKey{}, false
	}
	// The request struct accepts case-insensitive top-level field names. Nested
	// keys belong to tool schemas and other JSON values, where case is semantic.
	// Folding those keys could bind a changed tool schema to an earlier chat.
	fields := make(map[string]any, len(rawFields)+len(extra)+1)
	for key, value := range rawFields {
		key = strings.ToLower(key)
		if _, duplicate := fields[key]; duplicate {
			return continuationKey{}, false
		}
		fields[key] = value
	}
	for _, key := range ignored {
		delete(fields, key)
	}
	if protocolTag != "" {
		fields["_protocol"] = protocolTag
	}
	for k, v := range extra {
		fields[k] = v
	}
	encoded, err := json.Marshal(fields)
	return sha256.Sum256(encoded), err == nil
}

func (s submission) transcriptKey(history []requestMessage, mode *webModeChoice) (continuationKey, bool) {
	h := sha256.New()
	h.Write(s.scope[:])
	encoder := json.NewEncoder(h)
	if encoder.Encode(mode) != nil {
		return continuationKey{}, false
	}
	for _, msg := range history {
		if len(msg.ToolCalls) == 0 {
			// Normalize empty and nil tool-call slices identically across turns.
			msg.ToolCalls = nil
		} else {
			// Arguments are a JSON object encoded inside an OpenAI string. Normalize
			// escapes, whitespace and object key order without rounding number literals.
			msg.ToolCalls = slices.Clone(msg.ToolCalls)
			for i := range msg.ToolCalls {
				msg.ToolCalls[i].Index = nil
				fn := &msg.ToolCalls[i].Function
				args, ok := receiptObject([]byte(fn.Arguments), false)
				if !ok {
					return continuationKey{}, false
				}
				canonical, err := json.Marshal(args)
				if err != nil {
					return continuationKey{}, false
				}
				fn.Arguments = string(canonical)
			}
		}
		if encoder.Encode(msg) != nil {
			return continuationKey{}, false
		}
	}
	return continuationKey(h.Sum(nil)), true
}

func (s submission) trailingFollowUp() []map[string]any {
	if len(s.results) > 0 || len(s.history) < 2 || len(s.formatted) != len(s.history) {
		return nil
	}
	pivot := -1
	for i := len(s.history) - 1; i >= 0; i-- {
		if s.history[i].Role == "assistant" {
			pivot = i
			break
		}
	}
	if pivot < 0 || pivot >= len(s.history)-1 || len(s.history[pivot].ToolCalls) > 0 {
		return nil
	}
	hasUser := false
	for _, msg := range s.history[pivot+1:] {
		switch msg.Role {
		case "user":
			hasUser = true
		case "system", "developer":
		default:
			return nil
		}
	}
	if !hasUser {
		return nil
	}
	return s.formatted[pivot+1:]
}

func (s submission) selectPrompt(cache continuationCache, mode *webModeChoice, now time.Time) (string, *continuationReceipt) {
	if !s.trackConversation {
		return s.prompt, nil
	}
	if len(s.results) > 0 {
		prefix := s.history[:len(s.history)-len(s.results)]
		key, ok := s.transcriptKey(prefix, mode)
		if !ok {
			return s.prompt, nil
		}
		receipt := cache.find(key, now)
		if receipt == nil {
			return s.prompt, nil
		}
		return appendResponseFormatPrompt(app.FormatContinuationPrompt(s.results, s.tools.choice, s.tools.nonce, s.tools.allowParallel), s.responseFormat), receipt
	}
	delta := s.trailingFollowUp()
	if len(delta) == 0 {
		return s.prompt, nil
	}
	prefix := s.history[:len(s.history)-len(delta)]
	key, ok := s.transcriptKey(prefix, mode)
	if !ok {
		return s.prompt, nil
	}
	receipt := cache.find(key, now)
	if receipt == nil {
		return s.prompt, nil
	}
	return appendResponseFormatPrompt(app.FormatContinuationPrompt(delta, s.tools.choice, s.tools.nonce, s.tools.allowParallel), s.responseFormat), receipt
}

func (s submission) rememberTurn(cache *continuationCache, mode *webModeChoice, issued requestMessage, conversation *browserConversation, replyHash [sha256.Size]byte, nextPromptBytes int, ttl time.Duration, now time.Time) bool {
	if !s.trackConversation || len(s.history) == 0 || conversation == nil || conversation.Turns >= maxConversationTurns {
		return false
	}
	if len(issued.ToolCalls) == 0 {
		issued.ToolCalls = nil
	}
	key, ok := s.transcriptKey(append(slices.Clone(s.history), issued), mode)
	if !ok {
		return false
	}
	return cache.remember(continuationReceipt{
		key:         key,
		promptBytes: nextPromptBytes,
		browserContinuation: browserContinuation{
			browserConversation: *conversation, ReplyHash: hex.EncodeToString(replyHash[:]),
		},
	}, ttl, now)
}
