package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
)

func TestSchemaContractRejectsUnsupportedAndMalformedSchemas(t *testing.T) {
	tests := []struct{ name, schema string }{
		{"unknown assertion", `{"type":"object","unevaluatedProperties":false}`},
		{"format assertion", `{"type":"string","format":"email"}`},
		{"unknown type", `{"type":"decimal"}`},
		{"duplicate type", `{"type":["string","string"]}`},
		{"empty types", `{"type":[]}`},
		{"required type", `{"required":"path"}`},
		{"required duplicate", `{"required":["path","path"]}`},
		{"properties type", `{"properties":[]}`},
		{"property schema type", `{"properties":{"path":3}}`},
		{"empty enum", `{"enum":[]}`},
		{"duplicate exact numeric enum", `{"enum":[9007199254740993,9007199254740993.0]}`},
		{"bound type", `{"minimum":"3"}`},
		{"unrepresentable bound", `{"minimum":1e99999999999999999999}`},
		{"negative count", `{"minLength":-1}`},
		{"fraction count", `{"minItems":0.1}`},
		{"empty branches", `{"anyOf":[]}`},
		{"invalid branch", `{"allOf":[4]}`},
		{"invalid not", `{"not":null}`},
		{"tuple items", `{"items":[{"type":"string"}]}`},
		{"unique items type", `{"uniqueItems":1}`},
		{"invalid regex", `{"pattern":"["}`},
		{"unsupported regex syntax", `{"pattern":"(?=a)a"}`},
		{"remote ref", `{"$ref":"https://example.invalid/schema.json"}`},
		{"missing ref", `{"$ref":"#/$defs/missing"}`},
		{"recursive ref", `{"$defs":{"node":{"$ref":"#/$defs/node"}},"$ref":"#/$defs/node"}`},
		{"root ref", `{"$ref":"#"}`},
		{"ref siblings", `{"$defs":{"value":{"type":"string"}},"$ref":"#/$defs/value","maxLength":2}`},
		{"ref escape", `{"$ref":"#/$defs/~2"}`},
		{"duplicate keys", `{"type":"string","type":"object"}`},
		{"unsupported dialect", `{"$schema":"http://json-schema.org/draft-04/schema#"}`},
		{"modern boolean exclusive", `{"$schema":"https://json-schema.org/draft/2020-12/schema","maximum":3,"exclusiveMaximum":true}`},
		{"title type", `{"title":42}`},
		{"examples type", `{"examples":{}}`},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if problem := validateSchemaContract(json.RawMessage(test.schema), false); problem == "" {
				t.Fatalf("unsupported/malformed schema accepted: %s", test.schema)
			}
		})
	}
}

func TestSchemaContractAcceptsAnnotationsAndEscapedLocalReferences(t *testing.T) {
	raw := json.RawMessage(`{
		"$schema":"https://json-schema.org/draft/2020-12/schema",
		"$comment":"Documentation only", "title":"Lookup", "description":"Find an item",
		"default":{"code":"A"}, "examples":[{"code":"B"}],
		"deprecated":false, "readOnly":false, "writeOnly":false,
		"type":"object","additionalProperties":false,"required":["code"],
		"$defs":{"a/b~c":{"type":["string","null"],"pattern":"^[A-Z]+$"}},
		"properties":{"code":{"$ref":"#/$defs/a~1b~0c","description":"Nullable optional value"}}
	}`)
	if problem := validateSchemaContract(raw, true); problem != "" {
		t.Fatal(problem)
	}
	for _, args := range []string{`{"code":"ABC"}`, `{"code":null}`} {
		if problem := checkArguments(raw, args); problem != "" {
			t.Fatalf("%s: %s", args, problem)
		}
	}
	for _, args := range []string{`{}`, `{"code":"abc"}`, `{"code":7}`, `{"code":"A","extra":1}`} {
		if problem := checkArguments(raw, args); problem == "" {
			t.Fatalf("invalid value accepted: %s", args)
		}
	}
}

func TestSchemaCombinatorsAndConstraintsAreEnforced(t *testing.T) {
	tests := []struct{ name, schema, accepted, rejected string }{
		{"anyOf", `{"properties":{"v":{"anyOf":[{"type":"integer"},{"type":"string"}]}}}`, `{"v":9007199254740993}`, `{"v":true}`},
		{"oneOf overlap", `{"properties":{"v":{"oneOf":[{"type":"integer"},{"type":"number"}]}}}`, `{"v":1.5}`, `{"v":1}`},
		{"allOf", `{"properties":{"v":{"allOf":[{"minimum":1},{"maximum":3}]}}}`, `{"v":3}`, `{"v":4}`},
		{"not", `{"properties":{"v":{"not":{"enum":["forbidden"]}}}}`, `{"v":"allowed"}`, `{"v":"forbidden"}`},
		{"unique numeric values", `{"properties":{"v":{"type":"array","uniqueItems":true}}}`, `{"v":[9007199254740992,9007199254740993]}`, `{"v":[1,1.0]}`},
		{"boolean schema", `{"properties":{"v":false}}`, `{}`, `{"v":0}`},
		{"property count", `{"minProperties":1,"maxProperties":2}`, `{"v":1}`, `{}`},
		{"local ref", `{"$defs":{"positive":{"type":"integer","minimum":1}},"properties":{"v":{"$ref":"#/$defs/positive"}}}`, `{"v":1}`, `{"v":0}`},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			raw := json.RawMessage(test.schema)
			if problem := validateSchemaContract(raw, false); problem != "" {
				t.Fatal(problem)
			}
			if problem := checkArguments(raw, test.accepted); problem != "" {
				t.Fatalf("valid value: %s", problem)
			}
			if problem := checkArguments(raw, test.rejected); problem == "" {
				t.Fatalf("invalid value accepted: %s", test.rejected)
			}
		})
	}
}

func TestSchemaContractStrictRequiresClosedCompleteObjects(t *testing.T) {
	for _, schema := range []string{
		`{}`,
		`{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}`,
		`{"type":"object","additionalProperties":false,"properties":{"path":{"type":"string"}}}`,
		`{"type":"object","additionalProperties":false,"required":["unknown"]}`,
		`{"type":"object","additionalProperties":false,"required":["child"],"properties":{"child":{"type":"object"}}}`,
	} {
		if problem := validateSchemaContract(json.RawMessage(schema), true); problem == "" {
			t.Fatalf("non-strict shape accepted: %s", schema)
		}
	}
	if problem := validateSchemaContract(json.RawMessage(`{"type":"object","additionalProperties":false}`), true); problem != "" {
		t.Fatal(problem)
	}
}

func TestSchemaValidationLimitsFailClosedInsideNot(t *testing.T) {
	schema := json.RawMessage(`{"properties":{"values":{"not":{"uniqueItems":true}}}}`)
	if problem := validateSchemaContract(schema, false); problem != "" {
		t.Fatal(problem)
	}
	values := make([]int, 1000)
	for i := range values {
		values[i] = i
	}
	arguments, err := json.Marshal(map[string]any{"values": values})
	if err != nil {
		t.Fatal(err)
	}
	if problem := checkArguments(schema, string(arguments)); !strings.Contains(problem, "complexity limit") {
		t.Fatalf("exhausted not branch did not fail closed: %q", problem)
	}
}

func TestSchemaValidationRejectsDuplicateArgumentMembers(t *testing.T) {
	for _, schema := range []json.RawMessage{nil, json.RawMessage(`{"type":"object"}`)} {
		if problem := checkArguments(schema, `{"path":"safe","path":"different"}`); problem == "" {
			t.Fatal("duplicate argument members were accepted")
		}
	}
}

func TestSchemaContractBoundsPatternAndBranchSize(t *testing.T) {
	for _, schema := range []any{
		map[string]any{"pattern": strings.Repeat("a", maxSchemaPatternBytes+1)},
		map[string]any{"anyOf": make([]bool, maxSchemaBranches+1)},
	} {
		raw, err := json.Marshal(schema)
		if err != nil {
			t.Fatal(err)
		}
		if problem := validateSchemaContract(raw, false); problem == "" {
			t.Fatal("unbounded schema accepted")
		}
	}
	// Linear-time matching still has a bounded total input/pattern work budget.
	raw := json.RawMessage(`{"properties":{"value":{"pattern":"a{1}a{1}a{1}a{1}a{1}a{1}a{1}a{1}a{1}a{1}"}}}`)
	args, err := json.Marshal(map[string]any{"value": strings.Repeat("a", 1<<20)})
	if err != nil {
		t.Fatal(err)
	}
	if problem := checkArguments(raw, string(args)); !strings.Contains(problem, "pattern validation work limit") {
		t.Fatalf("pattern work was not bounded: %q", problem)
	}
}

func TestSchemaHTTPRejectsBeforeDriverStarts(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: "unused"})
	for _, schema := range []string{
		`{"type":"object","patternProperties":{"x":{"type":"string"}}}`,
		`{"type":"object","properties":{"path":{"type":"unknown"}}}`,
		`{"type":"object","properties":{"path":{"$ref":"https://example.invalid/x"}}}`,
		`{"type":"object","properties":{"path":{"anyOf":[]}}}`,
	} {
		definition := fmt.Sprintf(`{"type":"function","function":{"name":"read","parameters":%s}}`, schema)
		response, body := g.chat(t, toolChat(definition, "Inspect."))
		assertAPIError(t, response, body, http.StatusBadRequest, "invalid_request")
	}
	response, body := g.chat(t, toolChat(`{"type":"function","function":{"name":"read","strict":true}}`, "Inspect."))
	assertAPIError(t, response, body, http.StatusBadRequest, "invalid_request")
	g.assertNoDriver(t)
}

const strictReadDefinition = `{"type":"function","function":{"name":"read","strict":true,"parameters":{"type":"object","properties":{"path":{"type":"string"}},"required":["path"],"additionalProperties":false}}}`

func TestStrictToolBatchRejectsInvalidSiblings(t *testing.T) {
	for _, invalid := range []string{
		boundCall("read", `{"path":7}`),
		boundCall("not_allowed", `{}`),
		boundCall("read", `{"path":"a","path":"b"}`),
		"~~~\n{\"nonce\":\"{{NONCE}}\",\"name\":\"read\",\"arguments\":null}\n~~~",
	} {
		g := startTestGateway(t, driverPlan{Reply: boundCall("read", `{"path":"ok.txt"}`) + "\n" + invalid})
		response, body := g.chat(t, toolChat(strictReadDefinition, "Read files."))
		assertAPIError(t, response, body, http.StatusBadGateway, "invalid_browser_tool_reply")
		if strings.Contains(string(body), "call_") {
			t.Fatalf("partial tool call escaped rejection: %s", body)
		}
	}
}

func TestStrictToolBatchReturnsValidatedArguments(t *testing.T) {
	g := startTestGateway(t, driverPlan{Reply: boundCall("read", `{"path":"ok.txt"}`)})
	response, body := g.chat(t, toolChat(strictReadDefinition, "Read files."))
	choice := readCompletion(t, response, body)
	if choice.FinishReason != "tool_calls" || len(choice.Message.ToolCalls) != 1 ||
		choice.Message.ToolCalls[0].Function.Arguments != `{"path":"ok.txt"}` {
		t.Fatalf("valid strict call did not survive: %s", body)
	}
}

func TestDuplicateToolEnvelopeNeverBecomesACall(t *testing.T) {
	reply := "~~~tool_call\n{\"nonce\":\"{{NONCE}}\",\"name\":\"write\",\"name\":\"read\",\"arguments\":{\"path\":\"x\"}}\n~~~"
	for _, mode := range []string{"auto", "required", "strict"} {
		t.Run(mode, func(t *testing.T) {
			g := startTestGateway(t, driverPlan{Reply: reply})
			definition := strings.Replace(strictReadDefinition, `,"strict":true`, "", 1)
			if mode == "strict" {
				definition = strictReadDefinition
			}
			input := toolChat(definition, "Read file.")
			if mode == "required" {
				input = strings.TrimSuffix(input, "}") + `,"tool_choice":"required"}`
			}
			response, body := g.chat(t, input)
			if mode != "auto" {
				assertAPIError(t, response, body, http.StatusBadGateway, "invalid_browser_tool_reply")
				return
			}
			choice := readCompletion(t, response, body)
			if choice.FinishReason != "stop" || len(choice.Message.ToolCalls) != 0 || choice.Message.Content == nil {
				t.Fatalf("invalid auto envelope was dispatched: %s", body)
			}
		})
	}
}

func TestSchemaNumericEvaluationFailureCannotBeInverted(t *testing.T) {
	for _, inner := range []string{
		`{"minimum":0}`,
		`{"const":0}`,
		`{"enum":[0]}`,
		`{"type":"integer"}`,
	} {
		for _, schema := range []string{
			`{"properties":{"x":{"not":` + inner + `}}}`,
			`{"anyOf":[{"properties":{"x":{"not":` + inner + `}}},{}]}`,
		} {
			raw := json.RawMessage(schema)
			if problem := validateSchemaContract(raw, false); problem != "" {
				t.Fatal(problem)
			}
			if problem := checkArguments(raw, `{"x":1e99999999999999999999}`); !strings.Contains(problem, "supported exponent range") {
				t.Fatalf("evaluation failure hidden by schema %s: %q", schema, problem)
			}
		}
	}
	// Equality walks literal objects itself, so this also covers numbers that
	// are nested beneath an equality assertion rather than properties/items.
	raw := json.RawMessage(`{"not":{"const":{"x":0}}}`)
	if problem := checkArguments(raw, `{"x":1e99999999999999999999}`); !strings.Contains(problem, "supported exponent range") {
		t.Fatalf("nested equality failure was hidden: %q", problem)
	}
	for _, schema := range []string{
		`{"not":{"const":1e99999999999999999999}}`,
		`{"enum":[{"x":[1e99999999999999999999]}]}`,
	} {
		if problem := validateSchemaContract(json.RawMessage(schema), false); problem == "" {
			t.Fatalf("unsupported literal was accepted: %s", schema)
		}
	}
}

func TestStrictBatchRejectsEscapedNonceInMalformedSibling(t *testing.T) {
	policy, problem := parseTools(&chatRequest{Tools: json.RawMessage("[" + strictReadDefinition + "]")})
	if problem != nil {
		t.Fatal(problem)
	}
	policy.nonce = "turn"
	valid := "~~~\n" + `{"nonce":"turn","name":"read","arguments":{"path":"ok"}}` + "\n~~~"
	for _, invalid := range []string{
		"~~~\n" + `{"nonce":"\u0074\u0075\u0072\u006e","name":"read","arguments":null}` + "\n~~~",
		"~~~\n" + `{"nonce":"\u0074\u0075\u0072\u006e","name":"read","arguments":{}}`,
		"~~~\n" + `{"nonce":"\u0074\u0075\u0072\u006e","nonce":"stale","name":"read","arguments":{}}` + "\n~~~",
		"~~~\n" + `{"arguments":oops,"nonce":"\u0074\u0075\u0072\u006e","name":"read"}` + "\n~~~",
		"~~~\n" + `{"arguments":"unterminated prose,"nonce":"\u0074\u0075\u0072\u006e","name":"read"}` + "\n~~~",
	} {
		if reply, valid := policy.parseReply(valid + "\n" + invalid); valid || len(reply.calls) != 0 {
			t.Fatalf("strict partial dispatch with escaped nonce: %+v valid=%v", reply, valid)
		}
	}
}

func TestNormalizeArgumentsPreservesRootReferencesAndRequirements(t *testing.T) {
	tests := []struct {
		name, schema, arguments, want string
	}{
		{
			name:      "nullable local reference preserves explicit null",
			schema:    `{"type":"object","$defs":{"Nullable":{"type":["string","null"]}},"properties":{"value":{"$ref":"#/$defs/Nullable"}}}`,
			arguments: `{"value":null}`,
			want:      `{"value":null}`,
		},
		{
			name:      "nonnullable local reference drops only optional null",
			schema:    `{"type":"object","$defs":{"Text":{"type":"string"}},"properties":{"value":{"$ref":"#/$defs/Text"},"count":{"type":"integer"}},"required":["count"]}`,
			arguments: `{"value":null,"count":9007199254740993}`,
			want:      `{"count":9007199254740993}`,
		},
		{
			name:      "anyOf nullable reference preserves null",
			schema:    `{"$defs":{"Text":{"type":"string"}},"properties":{"value":{"anyOf":[{"$ref":"#/$defs/Text"},{"type":"null"}]}}}`,
			arguments: `{"value":null}`,
			want:      `{"value":null}`,
		},
		{
			name:      "required property inherited through allOf stays present",
			schema:    `{"properties":{"value":{"type":"string"}},"allOf":[{"required":["value"]}]}`,
			arguments: `{"value":null}`,
			want:      `{"value":null}`,
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			schema := json.RawMessage(test.schema)
			if problem := validateSchemaContract(schema, false); problem != "" {
				t.Fatal(problem)
			}
			if got := normalizeArguments(schema, test.arguments); got != test.want {
				t.Fatalf("normalized arguments = %s, want %s", got, test.want)
			}
		})
	}
	// The request preflight blocks this schema, but normalization itself must
	// never reinterpret an evaluation failure as proof that null is forbidden.
	invalid := json.RawMessage(`{"properties":{"value":{"$ref":"#/$defs/missing"}}}`)
	if got := normalizeArguments(invalid, `{"value":null}`); got != `{"value":null}` {
		t.Fatalf("failed schema evaluation removed the value: %s", got)
	}
}

func TestStrictSerialToolBatchRejectsMultipleCallsWithoutPartialDispatch(t *testing.T) {
	for _, strict := range []bool{false, true} {
		t.Run(fmt.Sprintf("strict=%t", strict), func(t *testing.T) {
			definition := strictReadDefinition
			if !strict {
				definition = strings.Replace(definition, `,"strict":true`, "", 1)
			}
			reply := boundCall("read", `{"path":"first.txt"}`) + "\n" +
				boundCall("read", `{"path":"second.txt"}`)
			g := startTestGateway(t, driverPlan{Reply: reply})
			input := strings.TrimSuffix(toolChat(definition, "Read files."), "}") + `,"parallel_tool_calls":false}`
			response, body := g.chat(t, input)
			if strict {
				assertAPIError(t, response, body, http.StatusBadGateway, "invalid_browser_tool_reply")
				if strings.Contains(string(body), "tool_calls") || strings.Contains(string(body), "first.txt") {
					t.Fatalf("strict serial policy leaked partial dispatch: %s", body)
				}
				return
			}
			choice := readCompletion(t, response, body)
			if choice.FinishReason != "tool_calls" || len(choice.Message.ToolCalls) != 1 ||
				choice.Message.ToolCalls[0].Function.Arguments != `{"path":"first.txt"}` {
				t.Fatalf("non-strict serial compatibility changed: %s", body)
			}
		})
	}
}

func TestStrictToolNullArgumentsAreValidatedWithoutCoercion(t *testing.T) {
	for _, nullable := range []bool{false, true} {
		t.Run(fmt.Sprintf("nullable=%t", nullable), func(t *testing.T) {
			definition := strictReadDefinition
			if nullable {
				definition = strings.Replace(definition, `"type":"string"`, `"type":["string","null"]`, 1)
			}
			g := startTestGateway(t, driverPlan{Reply: boundCall("read", `{"path":null}`)})
			response, body := g.chat(t, toolChat(definition, "Read file."))
			if !nullable {
				assertAPIError(t, response, body, http.StatusBadGateway, "invalid_browser_tool_reply")
				return
			}
			choice := readCompletion(t, response, body)
			if len(choice.Message.ToolCalls) != 1 || choice.Message.ToolCalls[0].Function.Arguments != `{"path":null}` {
				t.Fatalf("strict nullable arguments were transformed: %s", body)
			}
		})
	}
}
