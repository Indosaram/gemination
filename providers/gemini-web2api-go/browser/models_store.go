package main

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
)

type persistedModel struct {
	ID   string  `json:"id"`
	Mode webMode `json:"mode"`
}

// modelsStorePath hashes the account lock so discovered Gemini picker modes
// survive gateway restarts without storing raw account identifiers on disk.
func modelsStorePath(stateDir, accountLock string) string {
	if stateDir == "" || accountLock == "" {
		return ""
	}
	digest := sha256.Sum256([]byte(accountLock))
	return filepath.Join(stateDir, "gemination", "models", fmt.Sprintf("%x.json", digest))
}

func loadWebModels(path string) []listedModel {
	if path == "" {
		return nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			slog.Warn("Unable to read persisted model cache; waiting for picker refresh", "error", err)
		}
		return nil
	}
	var records []persistedModel
	if json.Unmarshal(data, &records) != nil {
		return nil
	}
	seen := make(map[string]struct{}, len(records))
	models := make([]listedModel, 0, len(records))
	for _, rec := range records {
		if rec.ID == "" || rec.ID == modelID || rec.Mode.ID == "" || rec.Mode.Label == "" {
			continue
		}
		if _, dup := seen[rec.ID]; dup {
			continue
		}
		seen[rec.ID] = struct{}{}
		models = append(models, listedModel{id: rec.ID, mode: rec.Mode})
	}
	return models
}

func saveWebModels(path string, models []listedModel) {
	if path == "" {
		return
	}
	records := make([]persistedModel, 0, len(models))
	for _, model := range models {
		records = append(records, persistedModel{ID: model.id, Mode: model.mode})
	}
	if err := writeJSONAtomic(path, records); err != nil {
		slog.Warn("Persisted model cache could not be updated", "error", err)
	}
}

func (g *gateway) getModel(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == modelID {
		writeJSON(w, http.StatusOK, g.modelMetadata(listedModel{id: modelID}))
		return
	}
	g.webModelsMu.Lock()
	var found *listedModel
	for i := range g.webModels {
		if g.webModels[i].id == id {
			m := g.webModels[i]
			found = &m
			break
		}
	}
	g.webModelsMu.Unlock()
	if found == nil {
		writeAPIError(w, modelNotFound)
		return
	}
	writeJSON(w, http.StatusOK, g.modelMetadata(*found))
}
