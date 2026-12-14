package main

import (
	"fmt"
	"net/http"
	"strings"
	"unicode"
)

// modelID is the model that sends with the web mode the account's picker shows.
// Each mode the picker listed in the latest reply is modelID-<slug of its label>.
const modelID = "gemini-web"

type listedModel struct {
	id   string
	mode webMode
}

func (g *gateway) listModels(w http.ResponseWriter, _ *http.Request) {
	g.webModelsMu.Lock()
	models := g.webModels // Published slices and their levels are immutable.
	g.webModelsMu.Unlock()
	data := make([]map[string]any, len(models)+1)
	data[0] = g.modelMetadata(listedModel{id: modelID})
	for i, model := range models {
		data[i+1] = g.modelMetadata(model)
	}
	writeJSON(w, http.StatusOK, map[string]any{"object": "list", "data": data})
}

func (g *gateway) modelMetadata(model listedModel) map[string]any {
	return map[string]any{
		"id": model.id, "object": "model", "created": 0, "owned_by": "gemination",
		"max_model_len": g.limits.contextWindow, "max_output_tokens": g.limits.outputTokens, "reasoning": model.mode.supportsReasoning(),
		"input_modalities": []string{"text"}, "output_modalities": []string{"text"},
	}
}

// webModel finds the web mode a model ID names. The plain model names none.
// It reports false for an ID no reply listed.
func (g *gateway) webModel(id string) (*webMode, bool) {
	if id == modelID {
		return nil, true
	}
	g.webModelsMu.Lock()
	defer g.webModelsMu.Unlock()
	for _, model := range g.webModels {
		if model.id == id {
			mode := model.mode
			return &mode, true
		}
	}
	return nil, false
}

func (g *gateway) webModelForSubmission(req submission) (*webMode, string, bool) {
	rawID := req.model
	if req.modelFamilyFallback == "gemini" {
		rawID = stripGeminiModelPrefix(rawID)
	}
	if mode, listed := g.webModel(rawID); listed {
		return mode, rawID, true
	}
	lower := strings.ToLower(rawID)
	if req.modelFamilyFallback == "anthropic" && strings.HasPrefix(lower, "claude-") {
		var keywords []string
		switch {
		case strings.Contains(lower, "opus"):
			keywords = []string{"carbon", "ultra", "pro", "thinking"}
		case strings.Contains(lower, "haiku"):
			keywords = []string{"quick", "fast", "flash", "hydrogen", "lite"}
		default:
			keywords = []string{"neon", "pro", "thinking", "carbon"}
		}
		if mode, id := g.matchListedWebModel(keywords); id != "" {
			return mode, id, true
		}
		return nil, modelID, true
	}
	if req.modelFamilyFallback == "gemini" && strings.HasPrefix(lower, "gemini-") && !strings.HasPrefix(lower, "gemini-web-") {
		var keywords []string
		switch {
		case strings.Contains(lower, "flash"), strings.Contains(lower, "lite"):
			keywords = []string{"quick", "fast", "flash", "hydrogen", "lite"}
		case strings.Contains(lower, "ultra"), strings.Contains(lower, "deep"):
			keywords = []string{"carbon", "ultra", "pro", "thinking"}
		case strings.Contains(lower, "pro"), strings.Contains(lower, "thinking"):
			keywords = []string{"neon", "pro", "thinking", "carbon"}
		}
		if len(keywords) > 0 {
			if mode, id := g.matchListedWebModel(keywords); id != "" {
				return mode, id, true
			}
		}
		return nil, modelID, true
	}
	return nil, "", false
}

func (g *gateway) matchListedWebModel(keywords []string) (*webMode, string) {
	g.webModelsMu.Lock()
	defer g.webModelsMu.Unlock()
	for _, kw := range keywords {
		for _, model := range g.webModels {
			haystack := strings.ToLower(model.id + " " + model.mode.Label)
			if strings.Contains(haystack, kw) {
				mode := model.mode
				return &mode, model.id
			}
		}
	}
	return nil, ""
}

func stripGeminiModelPrefix(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if idx := strings.LastIndex(trimmed, "/models/"); idx >= 0 {
		return trimmed[idx+len("/models/"):]
	}
	return strings.TrimPrefix(trimmed, "models/")
}

func chooseWebModelForSubmission(mode *webMode, req submission) (*webModeChoice, *apiError) {
	choice, problem := chooseWebModel(mode, req.effort)
	if problem != nil && req.allowEffortFallback {
		return chooseWebModel(mode, "")
	}
	return choice, problem
}

// rememberWebModels replaces the picker listing and persists it for warm restarts.
func (g *gateway) rememberWebModels(modes []webMode) {
	slugs := make(map[string]int, len(modes))
	for _, mode := range modes {
		slugs[webModelSlugForMode(mode)]++
	}
	g.webModelsMu.Lock()
	defer g.webModelsMu.Unlock()
	listed := make([]listedModel, 0, len(modes))
	for _, mode := range modes {
		slug := webModelSlugForMode(mode)
		if slug == "" || slugs[slug] != 1 {
			continue
		}
		if mode.Thinking == nil {
			for _, earlier := range g.webModels {
				if earlier.mode.ID == mode.ID && earlier.mode.Label == mode.Label {
					mode.Thinking = earlier.mode.Thinking
					break
				}
			}
		}
		listed = append(listed, listedModel{id: modelID + "-" + slug, mode: mode})
	}
	g.webModels = listed
	saveWebModels(g.modelsPath, listed)
}

func hasLetterOrDigit(label string) bool {
	for _, r := range label {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			return true
		}
	}
	return false
}

func webModelSlugForMode(mode webMode) string {
	if slug := webModelSlug(mode.Label); slug != "" {
		return slug
	}
	// Non-ASCII labels (e.g. Korean UI "빠른 모드"/"사고 모드") contain letters/digits
	// without ASCII runs; fall back to a deterministic ASCII mode ID while keeping
	// punctuation-only placeholders excluded.
	if hasLetterOrDigit(mode.Label) && mode.ID != "" {
		return "mode-" + strings.ToLower(mode.ID[:min(len(mode.ID), 6)])
	}
	return ""
}

// webModelSlug lowercases the ASCII letters and digits of label and joins
// their runs with hyphens.
func webModelSlug(label string) string {
	var slug strings.Builder
	gap := false
	for _, r := range strings.ToLower(label) {
		if (r < 'a' || r > 'z') && (r < '0' || r > '9') {
			gap = true
			continue
		}
		if gap && slug.Len() > 0 {
			slug.WriteByte('-')
		}
		gap = false
		slug.WriteRune(r)
	}
	return slug.String()
}

type thinkingLevel struct {
	effort string
	labels []string
}

var thinkingLevels = [...]thinkingLevel{
	{"low", []string{"Low", "낮음"}},
	{"medium", []string{"Medium", "중간", "Standard"}},
	{"high", []string{"High", "높음"}},
}

// observed returns the picker's exact label for this level, if shown.
func (level thinkingLevel) observed(labels []string) string {
	for _, shown := range labels {
		trimmed := strings.TrimSpace(shown)
		for _, label := range level.labels {
			if strings.EqualFold(trimmed, label) {
				return shown
			}
		}
	}
	return ""
}

func (mode webMode) supportsReasoning() bool {
	for _, level := range thinkingLevels {
		if level.observed(mode.Thinking) != "" {
			return true
		}
	}
	return false
}

var reasoningUnavailable = invalidRequest("Reasoning controls are unavailable for this model.")

// chooseWebModel names the mode and optional thinking level to confirm before
// sending. A nil mode corresponds to the plain gemini-web model.
func chooseWebModel(mode *webMode, effort string) (*webModeChoice, *apiError) {
	keepLevel := effort == "" || effort == "none"
	if mode == nil {
		if keepLevel {
			return nil, nil
		}
		return nil, reasoningUnavailable
	}
	if keepLevel {
		return &webModeChoice{ID: mode.ID, Label: mode.Label}, nil
	}

	supported := make([]string, 0, len(thinkingLevels))
	for _, level := range thinkingLevels {
		label := level.observed(mode.Thinking)
		if label == "" {
			continue
		}
		if effort == level.effort {
			return &webModeChoice{ID: mode.ID, Label: mode.Label, Thinking: label}, nil
		}
		supported = append(supported, level.effort)
	}
	if len(supported) == 0 {
		return nil, reasoningUnavailable
	}
	quoted := `"` + strings.Join(supported, `", "`) + `"`
	return nil, invalidRequest(fmt.Sprintf("reasoning_effort %q is not supported for this model; supported values are %s.", effort, quoted))
}
