package main

import "net/http"

// capabilities describes this browser gateway, not the separately downloaded
// upstream gateway. Clients can select a compatible contract without probing a
// signed-in browser or assuming that an accepted option controls generation.
func (g *gateway) capabilities(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, g.capabilityData())
}

func (g *gateway) capabilityData() map[string]any {
	return map[string]any{
		"object":                     "gemination.capabilities",
		"contract_version":           1,
		"backend":                    "browser",
		"max_concurrent_per_account": cap(g.active),
		"local_memory": map[string]any{"supported": g.policy.stateDir != "", "version": 1, "local": true, "encrypted": true,
			"extra_model_calls": false, "api": "/v1/memory/sessions/{session}", "managed_completions": "/v1/sessions/{session}/chat/completions",
			"session_is_authentication": false, "physical_context_expansion": false},
		"protocols": map[string]any{
			"chat_completions": map[string]any{"supported": true, "path": "/v1/chat/completions"},
			"responses":        map[string]any{"supported": true, "path": "/v1/responses"},
			"anthropic_messages": map[string]any{
				"supported":         true,
				"path":              "/v1/messages",
				"count_tokens_path": "/v1/messages/count_tokens",
			},
			"gemini_generate_content": map[string]any{
				"supported":   true,
				"path":        "/v1beta/models",
				"vertex_path": "/v1beta1/projects/{project}/locations/{location}/publishers/google/models",
			},
		},
		"input_modalities":  []string{"text"},
		"output_modalities": []string{"text"},
		"tool_calling": map[string]any{
			"supported":                          true,
			"implementation":                     "prompt_emulation",
			"execution_owner":                    "client",
			"native_schema_constrained_decoding": false,
			"tool_choice":                        []string{"auto", "none", "required", "named_function"},
			"parallel_tool_calls":                true,
			"arguments_delivery":                 "after_validation",
			"history": map[string]any{
				"unique_call_ids":    "provided_history",
				"results":            "one_per_call_in_contiguous_complete_batch",
				"result_order":       "any",
				"empty_text_results": true,
			},
		},
		"json_schema": schemaContractCapabilities(),
		"structured_outputs": map[string]any{
			"formats":     []string{"text", "json_object", "json_schema"},
			"enforcement": "validate_completed_reply",
			"applies_to":  "replies_without_tool_calls",
		},
		"streaming": map[string]any{
			"transport":                   "sse",
			"delivery":                    "buffered",
			"token_streaming":             false,
			"tool_calls_after_validation": true,
			"include_usage":               true,
			"keepalive": map[string]any{
				"enabled":                               g.streamKeepalive > 0,
				"interval_ms":                           g.streamKeepalive.Milliseconds(),
				"commits_http_status_before_completion": g.streamKeepalive > 0,
			},
		},
		"controls": map[string]any{
			"accepted_ignored": []string{
				"temperature", "top_p", "max_tokens", "max_completion_tokens", "stop", "seed",
				"frequency_penalty", "presence_penalty", "service_tier", "store",
			},
			"reasoning_effort":   "available_web_model_menu_levels_only",
			"native_system_role": false,
		},
		"usage": map[string]any{
			"source":                   "estimated",
			"provider_reported":        false,
			"provider_billable_tokens": false,
		},
		"continuation": map[string]any{
			"persisted":                           true,
			"client_namespace_fields":             []string{"user", "prompt_cache_key"},
			"client_isolation":                    "supply_distinct_user_or_prompt_cache_key",
			"namespace_is_authentication":         false,
			"changed_model_or_tool_configuration": "new_conversation",
		},
		"idempotency": map[string]any{
			"supported":                   true,
			"opt_in":                      true,
			"header":                      "Idempotency-Key",
			"key_max_bytes":               128,
			"key_pattern":                 idempotencyKeyPattern.String(),
			"scope":                       []string{"api_key", "account"},
			"fingerprint":                 "json_whitespace_ignored_object_order_preserved",
			"replay_completed":            true,
			"completed_retention_seconds": int64(idempotencyRetention.Seconds()),
			"unknown_retention":           "no_automatic_expiry",
			"max_records":                 maxIdempotencyRecords,
			"max_store_bytes":             maxIdempotencyStoreBytes,
			"persistence":                 "process_restart; arbitrary_power_loss_not_guaranteed",
			"streaming": map[string]any{
				"delivery":  "buffered_until_committed",
				"keepalive": false,
			},
			"different_body_status":       http.StatusConflict,
			"unknown_outcome_status":      http.StatusConflict,
			"unknown_outcome":             "not_resent",
			"exactly_once_tool_execution": false,
		},
		"limits": map[string]any{
			"max_request_bytes":              maxRequestBytes,
			"max_prompt_bytes":               g.maxPromptBytes,
			"context_window_budget":          g.limits.contextWindow,
			"max_output_tokens_budget":       g.limits.outputTokens,
			"provider_token_limits_enforced": false,
			"context_compaction":             g.compactionEnabled,
		},
	}
}
