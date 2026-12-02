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
	key     continuationKey
	expires time.Time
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

func (cache *continuationCache) consume(key continuationKey) {
	*cache = slices.DeleteFunc(*cache, func(entry continuationReceipt) bool { return entry.key == key })
}

func (cache *continuationCache) remember(entry continuationReceipt, now time.Time) {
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
		return
	}
	if len(*cache) == maxContinuationReceipts {
		*cache = slices.Delete(*cache, 0, 1)
	}
	entry.expires = now.Add(continuationTTL)
	*cache = append(*cache, entry)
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
		if encoder.Encode(msg) != nil {
			return continuationKey{}, false
		}
	}
	return continuationKey(h.Sum(nil)), true
}

// Return a complete trailing batch in the order Gemini issued its calls. The
// rendered results carry names but no IDs, so two calls to the same function
// depend on this ordering. Keep history in client order for transcriptKey.
func completedToolResults(history []requestMessage, formatted []map[string]any) []map[string]any {
	start := len(history)
	for start > 0 && history[start-1].Role == "tool" {
		start--
	}
	if start == 0 || start == len(history) {
		return nil
	}
	assistant := history[start-1]
	if assistant.Role != "assistant" || len(assistant.ToolCalls) != len(history)-start {
		return nil
	}
	byID := make(map[string]map[string]any, len(assistant.ToolCalls))
	for i := start; i < len(history); i++ {
		byID[history[i].ToolCallID] = formatted[i]
	}
	ordered := make([]map[string]any, 0, len(assistant.ToolCalls))
	for _, call := range assistant.ToolCalls {
		result, found := byID[call.ID]
		if !found {
			return nil
		}
		ordered = append(ordered, result)
	}
	return ordered
}

func (s submission) selectPrompt(cache continuationCache, mode *webModeChoice, now time.Time) (string, *continuationReceipt) {
	if len(s.results) == 0 {
		return s.prompt, nil
	}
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

func (s submission) rememberCalls(cache *continuationCache, mode *webModeChoice, issued requestMessage, conversation *browserConversation, replyHash [sha256.Size]byte, now time.Time) {
	if len(s.history) == 0 || len(issued.ToolCalls) == 0 || conversation == nil || conversation.Turns >= maxConversationTurns {
		return
	}
	key, ok := s.transcriptKey(append(s.history, issued), mode)
	if ok {
		cache.remember(continuationReceipt{key: key, browserContinuation: browserContinuation{
			browserConversation: *conversation, ReplyHash: hex.EncodeToString(replyHash[:]),
		}}, now)
	}
}
