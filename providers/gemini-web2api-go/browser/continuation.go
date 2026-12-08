package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"slices"
	"time"

	"github.com/remorser58/gemination/providers/gemini-web2api-go/browser/internal/app"
)

const (
	maxContinuationReceipts = 64
	continuationTTL         = 10 * time.Minute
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

func (cache *continuationCache) remember(entry continuationReceipt, now time.Time) bool {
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
	entry.expires = now.Add(continuationTTL)
	*cache = append(*cache, entry)
	return true
}

// Bind even unrecognized client settings (including user and session identifiers).
// The delivery format can change independently of the conversation.
func continuationScope(body []byte) (continuationKey, bool) {
	fields, ok := receiptObject(body, true)
	if !ok {
		return continuationKey{}, false
	}
	delete(fields, "messages")
	delete(fields, "stream")
	delete(fields, "stream_options")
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
		return app.FormatContinuationPrompt(s.results, s.tools.choice, s.tools.nonce), receipt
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
	return app.FormatContinuationPrompt(delta, s.tools.choice, s.tools.nonce), receipt
}

func (s submission) rememberTurn(cache *continuationCache, mode *webModeChoice, issued requestMessage, conversation *browserConversation, replyHash [sha256.Size]byte, nextPromptBytes int, now time.Time) bool {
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
	}, now)
}
