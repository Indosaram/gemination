package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestMain(m *testing.M) {
	// Re-execute this binary as the configured Bun driver so tests exercise the
	// real HTTP handler, child process, and JSON pipes without needing a browser.
	if len(os.Args) > 1 && os.Args[1] == "run" {
		os.Exit(runDriverFixture())
	}
	os.Exit(m.Run())
}

func runDriverFixture() int {
	if len(os.Args) != 4 || os.Args[2] != "--no-env-file" {
		return 1
	}
	scriptPath := os.Args[3]
	if err := os.WriteFile(scriptPath+".started", nil, 0o600); err != nil {
		return 1
	}
	runs, err := os.OpenFile(scriptPath+".runs", os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600)
	if err != nil {
		return 1
	}
	if _, err := runs.WriteString("run " + os.Getenv("GEMINATION_ASIDE_PROFILE") + "\n"); err != nil || runs.Close() != nil {
		return 1
	}
	for _, key := range secretEnvironment {
		if _, leaked := os.LookupEnv(key); leaked {
			return 1
		}
	}
	if account, known := fixtureSlots[os.Getenv("GEMINATION_ASIDE_PROFILE")]; !known || os.Getenv("GEMINATION_GOOGLE_ACCOUNT") != account ||
		!filepath.IsAbs(os.Getenv("GEMINATION_ASIDE_BIN")) || os.Getenv("HOME") != filepath.Dir(scriptPath) {
		return 1
	}
	var input struct {
		Prompt              string               `json:"prompt"`
		TurnNonce           string               `json:"turnNonce"`
		AllowResend         *bool                `json:"allowResend"`
		BrowserTimeoutMS    int64                `json:"browserTimeoutMs"`
		CooldownPath        string               `json:"cooldownPath"`
		WebModel            *webModeChoice       `json:"webModel"`
		ListModels          bool                 `json:"listModels"`
		IncludeConversation bool                 `json:"includeConversation"`
		Continuation        *browserContinuation `json:"continuation"`
	}
	if err := json.NewDecoder(os.Stdin).Decode(&input); err != nil || strings.TrimSpace(input.Prompt) == "" || input.AllowResend == nil {
		return 1
	}
	if input.CooldownPath != googleCooldownPath(os.Getenv("XDG_STATE_HOME")) {
		return 1
	}
	resends, err := os.OpenFile(scriptPath+".allow-resend", os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600)
	if err != nil {
		return 1
	}
	if _, err := fmt.Fprintln(resends, *input.AllowResend); err != nil || resends.Close() != nil {
		return 1
	}
	if err := os.WriteFile(scriptPath+".prompt", []byte(input.Prompt), 0o600); err != nil {
		return 1
	}
	continuation, err := json.Marshal(input.Continuation)
	if err != nil || os.WriteFile(scriptPath+".continuation", continuation, 0o600) != nil {
		return 1
	}
	webModels, err := os.OpenFile(scriptPath+".web-model", os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600)
	if err != nil {
		return 1
	}
	if json.NewEncoder(webModels).Encode(map[string]any{"webModel": input.WebModel, "listModels": input.ListModels}) != nil || webModels.Close() != nil {
		return 1
	}
	data, err := os.ReadFile(scriptPath)
	if err != nil {
		return 1
	}
	var plan driverPlan
	if json.Unmarshal(data, &plan) != nil {
		return 1
	}
	if plan.WantTimeoutMS != 0 && input.BrowserTimeoutMS != plan.WantTimeoutMS {
		return 1
	}
	if plan.UntilParentCloses {
		if os.WriteFile(scriptPath+".waiting-cancel", nil, 0o600) != nil {
			return 1
		}
		if _, err := io.Copy(io.Discard, os.Stdin); err != nil || os.WriteFile(scriptPath+".cancel-cleaned", nil, 0o600) != nil {
			return 1
		}
		return plan.ExitCode
	}
	if plan.GateURL != "" {
		client := &http.Client{Timeout: 5 * time.Second}
		res, err := client.Get(plan.GateURL)
		if err != nil {
			return 1
		}
		if res.Body.Close() != nil || res.StatusCode != http.StatusNoContent {
			return 1
		}
	}
	if plan.ExitCode != 0 {
		return plan.ExitCode
	}
	if plan.RawReply != "" {
		fmt.Fprintln(os.Stderr, input.Prompt)
		fmt.Fprint(os.Stdout, plan.RawReply)
		return 0
	}
	if plan.Overflow {
		plan.Reply = strings.Repeat("x", maxDriverOutput)
	}
	if input.TurnNonce != "" {
		if !strings.Contains(input.Prompt, `"nonce": "`+input.TurnNonce+`"`) {
			return 1
		}
		plan.Reply = strings.ReplaceAll(plan.Reply, "{{NONCE}}", input.TurnNonce)
	}
	reply := map[string]any{"text": plan.Reply, "sends": max(plan.Sends, 1), "lastSendAgeMs": plan.LastSendAgeMS}
	if plan.Models != nil {
		reply["models"] = plan.Models
	}
	if input.IncludeConversation && plan.Conversation != nil {
		reply["conversation"] = plan.Conversation
		if plan.UnavailableForNextTurn {
			reply["resumable"] = false
		}
	}
	if json.NewEncoder(os.Stdout).Encode(reply) != nil {
		return 1
	}
	return 0
}
