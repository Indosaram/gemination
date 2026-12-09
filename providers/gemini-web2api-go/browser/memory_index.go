package main

import (
	"bytes"
	"container/heap"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"
)

const memoryPostingBytes = 50

type memoryField struct {
	name string
	text string
}

type memoryDocument struct {
	role        string
	toolCallID  string
	toolCallIDs []string
	fields      []memoryField
}

// Fields refer to decoded text strings, or to the exact JSON value bytes of
// native object-valued arguments. Byte ranges always address that named field,
// never an arbitrary byte position in the encrypted archive.
func memoryExtract(raw json.RawMessage) (memoryDocument, error) {
	var message struct {
		Role       string          `json:"role"`
		Content    json.RawMessage `json:"content"`
		ToolCallID string          `json:"tool_call_id"`
		NativeID   string          `json:"toolCallId"`
		ToolCalls  []struct {
			ID       string `json:"id"`
			Function struct {
				Name      string `json:"name"`
				Arguments string `json:"arguments"`
			} `json:"function"`
		} `json:"tool_calls"`
	}
	if json.Unmarshal(raw, &message) != nil {
		return memoryDocument{}, errMemoryInvalid
	}
	switch message.Role {
	case "system", "developer", "user", "assistant", "tool", "toolResult":
	default:
		return memoryDocument{}, errMemoryInvalid
	}
	document := memoryDocument{role: message.Role, toolCallID: message.ToolCallID}
	if document.toolCallID == "" {
		document.toolCallID = message.NativeID
	}
	add := func(name, value string) {
		if value != "" {
			document.fields = append(document.fields, memoryField{name: name, text: value})
		}
	}
	if len(message.Content) > 0 && !bytes.Equal(message.Content, []byte("null")) {
		var text string
		if json.Unmarshal(message.Content, &text) == nil {
			add("content", text)
		} else {
			var parts []struct {
				Type      string          `json:"type"`
				Text      string          `json:"text"`
				ID        string          `json:"id"`
				Name      string          `json:"name"`
				Arguments json.RawMessage `json:"arguments"`
			}
			if json.Unmarshal(message.Content, &parts) != nil || len(parts) > 4096 {
				return memoryDocument{}, errMemoryInvalid
			}
			for i, part := range parts {
				switch part.Type {
				case "text", "input_text", "output_text":
					add(fmt.Sprintf("content[%d].text", i), part.Text)
				case "toolCall":
					if part.ID != "" {
						document.toolCallIDs = append(document.toolCallIDs, part.ID)
					}
					add(fmt.Sprintf("content[%d].name", i), part.Name)
					var arguments string
					if json.Unmarshal(part.Arguments, &arguments) != nil {
						arguments = string(part.Arguments)
					}
					add(fmt.Sprintf("content[%d].arguments", i), arguments)
					// Thinking blocks, reasoning, image data and signatures are
					// retained in Message but never indexed or exposed as excerpts.
				}
			}
		}
	}
	if len(message.ToolCalls) > 4096 {
		return memoryDocument{}, errMemoryInvalid
	}
	for i, call := range message.ToolCalls {
		if call.ID != "" {
			document.toolCallIDs = append(document.toolCallIDs, call.ID)
		}
		add(fmt.Sprintf("tool_calls[%d].function.name", i), call.Function.Name)
		add(fmt.Sprintf("tool_calls[%d].function.arguments", i), call.Function.Arguments)
	}
	if len(document.fields) > 65535 {
		return memoryDocument{}, errMemoryInvalid
	}
	return document, nil
}

func memoryCJK(r rune) bool {
	return unicode.In(r, unicode.Hangul, unicode.Han, unicode.Hiragana, unicode.Katakana)
}

func memoryTermWeight(term string) int {
	for _, r := range term {
		if !unicode.IsLetter(r) && !unicode.IsDigit(r) {
			return 40
		}
		if unicode.IsDigit(r) {
			return 24
		}
	}
	if utf8.RuneCountInString(term) <= 2 {
		return 3
	}
	return 8
}

// Keep exact identifiers/paths/operators as well as words. CJK bigrams avoid
// depending on spaces or an English-only tokenizer for Korean queries.
func memoryTerms(text string) map[string]int {
	out := make(map[string]int)
	add := func(term string, weight int) {
		if term == "" || len(term) > 512 {
			return
		}
		term = strings.ToLower(term)
		if out[term] < weight {
			out[term] = weight
		}
	}
	delimiter := func(r rune) bool {
		return unicode.IsSpace(r) || strings.ContainsRune("\"'`{}[](),;", r)
	}
	for _, raw := range strings.FieldsFunc(text, delimiter) {
		token := strings.Trim(raw, ".!?")
		if token != "" {
			add(token, memoryTermWeight(token))
		}
		for _, identifier := range strings.FieldsFunc(raw, func(r rune) bool {
			return !unicode.IsLetter(r) && !unicode.IsDigit(r) && r != '_'
		}) {
			add(identifier, memoryTermWeight(identifier))
		}
		for _, word := range strings.FieldsFunc(raw, func(r rune) bool {
			return !unicode.IsLetter(r) && !unicode.IsDigit(r)
		}) {
			add(word, 5)
		}
	}
	runes := []rune(text)
	for i := 0; i < len(runes); {
		if !memoryCJK(runes[i]) {
			i++
			continue
		}
		j := i + 1
		for j < len(runes) && memoryCJK(runes[j]) {
			j++
		}
		if j-i <= 32 {
			add(string(runes[i:j]), 8)
		}
		if j-i == 1 {
			add(string(runes[i:j]), 1)
		}
		for k := i; k+1 < j; k++ {
			add(string(runes[k:k+2]), 2)
		}
		i = j
	}
	return out
}

func memoryTokenHash(key [sha256.Size]byte, kind, token string) [16]byte {
	sum := memoryDerive(key, kind+"\x00"+token)
	var short [16]byte
	copy(short[:], sum[:16])
	return short
}

type memoryIndexWriter struct {
	session *memorySession
	buffers [memoryIndexBuckets][]byte
	files   [memoryIndexBuckets]*os.File
}

func newMemoryIndexWriter(session *memorySession) *memoryIndexWriter {
	return &memoryIndexWriter{session: session}
}

func (w *memoryIndexWriter) add(ctx context.Context, sequence uint64, eventID string, raw json.RawMessage) error {
	document, err := memoryExtract(raw)
	if err != nil {
		return err
	}
	idHash := memoryTokenHash(w.session.key, "event-id", eventID)
	for fieldNumber, field := range document.fields {
		for start := 0; start < len(field.text); {
			if err := ctx.Err(); err != nil {
				return err
			}
			end := min(start+memoryChunkBytes, len(field.text))
			for end < len(field.text) && !utf8.RuneStart(field.text[end]) {
				end--
			}
			for term := range memoryTerms(field.text[start:end]) {
				hash := memoryTokenHash(w.session.key, "term", term)
				if err := w.post(hash, idHash, sequence, uint16(fieldNumber), uint32(start), uint32(end)); err != nil {
					return err
				}
			}
			if end == len(field.text) {
				break
			}
			start = end - memoryChunkOverlap
			for start < end && !utf8.RuneStart(field.text[start]) {
				start++
			}
		}
	}
	// Even a source containing no searchable text needs an authoritative ID
	// record. It sorts after this event's lexical fields and is never a hit.
	return w.post(memoryTokenHash(w.session.key, "source-id", eventID), idHash, sequence, memoryIDMarkerField, 0, 0)
}

func (w *memoryIndexWriter) post(hash, idHash [16]byte, sequence uint64, field uint16, start, end uint32) error {
	bucket := int(hash[0]) % memoryIndexBuckets
	if len(w.buffers[bucket])+memoryPostingBytes > memoryIndexBlockBytes {
		if err := w.flush(bucket); err != nil {
			return err
		}
	}
	var record [memoryPostingBytes]byte
	copy(record[:16], hash[:])
	copy(record[16:32], idHash[:])
	binary.BigEndian.PutUint64(record[32:40], sequence)
	binary.BigEndian.PutUint16(record[40:42], field)
	binary.BigEndian.PutUint32(record[42:46], start)
	binary.BigEndian.PutUint32(record[46:50], end)
	w.buffers[bucket] = append(w.buffers[bucket], record[:]...)
	return nil
}

func (w *memoryIndexWriter) flush(bucket int) error {
	data := w.buffers[bucket]
	if len(data) == 0 {
		return nil
	}
	file := w.files[bucket]
	if file == nil {
		var err error
		file, err = memoryOpenFile(w.session.indexPath(bucket), os.O_RDWR, true)
		if err != nil {
			return err
		}
		w.files[bucket] = file
	}
	frame, err := memoryEncodeFrame(w.session.key, w.session.aad(fmt.Sprintf("postings/%d", bucket)), data)
	if err != nil {
		return err
	}
	if _, err := file.WriteAt(frame, w.session.checkpoint.IndexBytes[bucket]); err != nil {
		return err
	}
	w.session.checkpoint.IndexBytes[bucket] += int64(len(frame))
	w.buffers[bucket] = data[:0]
	return nil
}

func (w *memoryIndexWriter) finish() error {
	for bucket := range memoryIndexBuckets {
		if err := w.flush(bucket); err != nil {
			return err
		}
		if w.files[bucket] != nil {
			if err := w.files[bucket].Sync(); err != nil {
				return err
			}
		}
	}
	return syncRequestDirectory(filepath.Join(w.session.dir, "index"))
}

func (w *memoryIndexWriter) close() {
	for _, file := range w.files {
		if file != nil {
			_ = file.Close()
		}
	}
}

type memoryCandidateKey struct {
	sequence uint64
	field    uint16
	start    uint32
}

type memoryCandidate struct {
	key   memoryCandidateKey
	end   uint32
	score int
	terms uint64
	index int
}

func memoryBetter(a, b *memoryCandidate) bool {
	if a.score != b.score {
		return a.score > b.score
	}
	if a.key.sequence != b.key.sequence {
		return a.key.sequence > b.key.sequence
	}
	return a.key.start > b.key.start
}

type memoryCandidateHeap []*memoryCandidate

func (h memoryCandidateHeap) Len() int           { return len(h) }
func (h memoryCandidateHeap) Less(i, j int) bool { return memoryBetter(h[j], h[i]) }
func (h memoryCandidateHeap) Swap(i, j int) {
	h[i], h[j] = h[j], h[i]
	h[i].index, h[j].index = i, j
}
func (h *memoryCandidateHeap) Push(value any) {
	item := value.(*memoryCandidate)
	item.index = len(*h)
	*h = append(*h, item)
}
func (h *memoryCandidateHeap) Pop() any {
	items := *h
	last := items[len(items)-1]
	items[len(items)-1] = nil
	*h = items[:len(items)-1]
	return last
}

type memoryQueryTerm struct {
	text   string
	weight int
	bit    uint64
}

type memoryPostingStream struct {
	file        *os.File
	session     *memorySession
	bucket      int
	offset      int64
	block       []byte
	position    int
	current     memoryCandidate
	weight      int
	bit         uint64
	previous    memoryCandidateKey
	hasPrevious bool
}

func memoryKeyLess(a, b memoryCandidateKey) bool {
	if a.sequence != b.sequence {
		return a.sequence < b.sequence
	}
	if a.field != b.field {
		return a.field < b.field
	}
	return a.start < b.start
}

func (s *memoryPostingStream) advance(ctx context.Context, lookup map[[16]byte]memoryQueryTerm, visible map[[16]byte]struct{}, bytesRead *int64) (bool, error) {
	for {
		if s.position >= len(s.block) {
			if s.offset == s.session.checkpoint.IndexBytes[s.bucket] {
				return false, nil
			}
			if err := ctx.Err(); err != nil {
				return false, err
			}
			plain, size, _, err := memoryReadFrame(s.file, s.offset, s.session.checkpoint.IndexBytes[s.bucket],
				memoryIndexBlockBytes+1024, memoryIndexBlockBytes, s.session.key, s.session.aad(fmt.Sprintf("postings/%d", s.bucket)))
			if err != nil || len(plain)%memoryPostingBytes != 0 {
				return false, errMemoryCorrupt
			}
			*bytesRead += int64(size)
			s.offset += int64(size)
			s.block, s.position = plain, 0
			if len(plain) == 0 {
				continue
			}
		}
		record := s.block[s.position : s.position+memoryPostingBytes]
		s.position += memoryPostingBytes
		if memoryIsIDMarker(record) {
			if binary.BigEndian.Uint32(record[42:46]) != 0 || binary.BigEndian.Uint32(record[46:50]) != 0 {
				return false, errMemoryCorrupt
			}
			continue
		}
		var hash, idHash [16]byte
		copy(hash[:], record[:16])
		term, found := lookup[hash]
		if !found {
			continue
		}
		copy(idHash[:], record[16:32])
		if visible != nil {
			if _, found := visible[idHash]; !found {
				continue
			}
		}
		key := memoryCandidateKey{sequence: binary.BigEndian.Uint64(record[32:40]),
			field: binary.BigEndian.Uint16(record[40:42]), start: binary.BigEndian.Uint32(record[42:46])}
		end := binary.BigEndian.Uint32(record[46:50])
		if key.sequence == 0 || key.sequence > s.session.checkpoint.Sequence ||
			end <= key.start || end-key.start > memoryChunkBytes || s.hasPrevious && memoryKeyLess(key, s.previous) {
			return false, errMemoryCorrupt
		}
		s.previous, s.hasPrevious = key, true
		s.current = memoryCandidate{key: key, end: end}
		s.bit, s.weight = term.bit, term.weight
		return true, nil
	}
}

type memoryPostingHeap []*memoryPostingStream

func (h memoryPostingHeap) Len() int { return len(h) }
func (h memoryPostingHeap) Less(i, j int) bool {
	return memoryKeyLess(h[i].current.key, h[j].current.key)
}
func (h memoryPostingHeap) Swap(i, j int)   { h[i], h[j] = h[j], h[i] }
func (h *memoryPostingHeap) Push(value any) { *h = append(*h, value.(*memoryPostingStream)) }
func (h *memoryPostingHeap) Pop() any {
	items := *h
	last := items[len(items)-1]
	*h = items[:len(items)-1]
	return last
}

func memoryOfferCandidate(ranked *memoryCandidateHeap, candidate memoryCandidate) {
	if len(*ranked) == memoryMaxCandidates {
		if !memoryBetter(&candidate, (*ranked)[0]) {
			return
		}
		reuse := heap.Pop(ranked).(*memoryCandidate)
		*reuse = candidate
		heap.Push(ranked, reuse)
		return
	}
	heap.Push(ranked, &candidate)
}

func (s *memoryStore) search(ctx context.Context, sessionID, query string, maxBytes, limit int) (memorySearchResult, error) {
	return s.searchVisible(ctx, sessionID, query, maxBytes, limit, nil)
}

func (s *memoryStore) searchVisible(ctx context.Context, sessionID, query string, maxBytes, limit int, allowedEventIDs []string) (memorySearchResult, error) {
	result := memorySearchResult{Hits: []memoryHit{}}
	maxBytes, limit, err := memoryResultLimits(maxBytes, limit)
	if err != nil || strings.TrimSpace(query) == "" || !utf8.ValidString(query) || len(query) > memoryMaxQueryBytes || len(allowedEventIDs) > memoryMaxVisibleIDs {
		return result, errMemoryInvalid
	}
	for _, id := range allowedEventIDs {
		if !memoryValidID(id) {
			return result, errMemoryInvalid
		}
	}
	err = s.withSession(ctx, sessionID, false, func(session *memorySession) error {
		result.Sequence = session.checkpoint.Sequence
		if allowedEventIDs != nil && len(allowedEventIDs) == 0 {
			return nil
		}
		var visible map[[16]byte]struct{}
		var visibleIDs map[string]struct{}
		if allowedEventIDs != nil {
			visible, visibleIDs = make(map[[16]byte]struct{}, len(allowedEventIDs)), make(map[string]struct{}, len(allowedEventIDs))
			for _, id := range allowedEventIDs {
				visible[memoryTokenHash(session.key, "event-id", id)] = struct{}{}
				visibleIDs[id] = struct{}{}
			}
		}
		terms := make([]memoryQueryTerm, 0)
		for term, weight := range memoryTerms(query) {
			terms = append(terms, memoryQueryTerm{text: term, weight: weight})
		}
		sort.Slice(terms, func(i, j int) bool {
			if terms[i].weight != terms[j].weight {
				return terms[i].weight > terms[j].weight
			}
			if len(terms[i].text) != len(terms[j].text) {
				return len(terms[i].text) > len(terms[j].text)
			}
			return terms[i].text < terms[j].text
		})
		if len(terms) > 64 {
			terms = terms[:64]
			result.Truncated = true
		}
		lookup := make(map[[16]byte]memoryQueryTerm, len(terms))
		var buckets [memoryIndexBuckets]bool
		for i := range terms {
			terms[i].bit = uint64(1) << i
			hash := memoryTokenHash(session.key, "term", terms[i].text)
			lookup[hash] = terms[i]
			buckets[int(hash[0])%memoryIndexBuckets] = true
		}
		ranked := memoryCandidateHeap{}
		streams := memoryPostingHeap{}
		var opened []*memoryPostingStream
		defer func() {
			for _, stream := range opened {
				stream.file.Close()
			}
		}()
		for bucket, relevant := range buckets {
			if !relevant || session.checkpoint.IndexBytes[bucket] == 0 {
				continue
			}
			file, err := memoryOpenFile(session.indexPath(bucket), os.O_RDONLY, false)
			if err != nil {
				return err
			}
			stream := &memoryPostingStream{file: file, session: session, bucket: bucket}
			opened = append(opened, stream)
			ready, err := stream.advance(ctx, lookup, visible, &result.IndexBytesRead)
			if err != nil {
				return err
			}
			if ready {
				heap.Push(&streams, stream)
			}
		}
		// Every bucket is appended in source sequence/field/range order.
		// Merge those streams so all matching terms for a chunk are scored
		// before the bounded top-k decision. Partial scores must never evict
		// an older multi-term hit in favor of newer one-term distractors.
		var complete memoryCandidate
		haveComplete := false
		for len(streams) > 0 {
			stream := heap.Pop(&streams).(*memoryPostingStream)
			if !haveComplete || stream.current.key != complete.key {
				if haveComplete {
					if len(ranked) == memoryMaxCandidates {
						result.Truncated = true
					}
					memoryOfferCandidate(&ranked, complete)
				}
				complete = stream.current
				haveComplete = true
			} else if stream.current.end != complete.end {
				return errMemoryCorrupt
			}
			if complete.terms&stream.bit == 0 {
				complete.score += stream.weight
				complete.terms |= stream.bit
			}
			ready, err := stream.advance(ctx, lookup, visible, &result.IndexBytesRead)
			if err != nil {
				return err
			}
			if ready {
				heap.Push(&streams, stream)
			}
		}
		if haveComplete {
			if len(ranked) == memoryMaxCandidates {
				result.Truncated = true
			}
			memoryOfferCandidate(&ranked, complete)
		}
		ordered := make([]*memoryCandidate, 0, len(ranked))
		for _, candidate := range ranked {
			ordered = append(ordered, candidate)
		}
		sort.Slice(ordered, func(i, j int) bool { return memoryBetter(ordered[i], ordered[j]) })
		seenEvents := make(map[uint64]struct{})
		for _, candidate := range ordered {
			if err := ctx.Err(); err != nil {
				return err
			}
			if _, seen := seenEvents[candidate.key.sequence]; seen {
				continue
			}
			if len(result.Hits) >= limit {
				result.Truncated = true
				break
			}
			pointer, err := session.pointerAt(candidate.key.sequence)
			if err != nil {
				return err
			}
			event, bytesRead, err := session.readPointer(pointer)
			if err != nil {
				return err
			}
			result.ArchiveBytesRead += bytesRead
			if visibleIDs != nil {
				if _, found := visibleIDs[event.ID]; !found {
					return errMemoryCorrupt
				}
			}
			document, err := memoryExtract(event.Message)
			if err != nil || int(candidate.key.field) >= len(document.fields) {
				return errMemoryCorrupt
			}
			field := document.fields[candidate.key.field]
			start, end := int(candidate.key.start), int(candidate.end)
			if end > len(field.text) || !utf8.ValidString(field.text[start:end]) {
				return errMemoryCorrupt
			}
			hit := memoryHit{ID: event.ID, Sequence: event.Sequence, Role: document.role,
				ToolCallID: document.toolCallID, ToolCallIDs: document.toolCallIDs,
				Field: field.name, StartByte: start, EndByte: end, Excerpt: strings.Clone(field.text[start:end]),
				SourceRefs: event.SourceRefs, Score: candidate.score}
			hit, size, fits := memoryFitHit(hit, terms, maxBytes-result.Bytes)
			if !fits {
				result.Truncated = true
				break
			}
			result.Hits = append(result.Hits, hit)
			result.Bytes += size
			seenEvents[event.Sequence] = struct{}{}
		}
		return nil
	})
	if errors.Is(err, errMemoryNotFound) {
		return result, nil
	}
	return result, err
}

func memoryFitHit(hit memoryHit, terms []memoryQueryTerm, budget int) (memoryHit, int, bool) {
	full, _ := json.Marshal(hit)
	if len(full) <= budget {
		return hit, len(full), true
	}
	original, origin := hit.Excerpt, hit.StartByte
	target := 0
	lower := strings.ToLower(original)
	for _, term := range terms {
		if pos := strings.Index(lower, term.text); pos >= 0 {
			target = memoryOriginalFoldOffset(original, pos)
			break
		}
	}
	limit := len(original) - (len(full) - budget) - 8
	for limit > 0 {
		start := max(0, min(target-limit/3, len(original)-limit))
		end := min(len(original), start+limit)
		for start < end && !utf8.RuneStart(original[start]) {
			start++
		}
		for end > start && end < len(original) && !utf8.RuneStart(original[end]) {
			end--
		}
		if end <= start {
			return memoryHit{}, 0, false
		}
		hit.StartByte, hit.EndByte = origin+start, origin+end
		hit.Excerpt = strings.Clone(original[start:end])
		encoded, _ := json.Marshal(hit)
		if len(encoded) <= budget {
			return hit, len(encoded), true
		}
		limit -= len(encoded) - budget + 8
	}
	return memoryHit{}, 0, false
}

func memoryOriginalFoldOffset(original string, foldedOffset int) int {
	folded := 0
	for offset, r := range original {
		width := utf8.RuneLen(unicode.ToLower(r))
		if folded+width > foldedOffset {
			return offset
		}
		folded += width
	}
	return len(original)
}
