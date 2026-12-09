package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/url"
	"regexp"
	"slices"
	"strings"
)

const (
	maxSchemaBytes        = 256 << 10
	maxSchemaNodes        = 4096
	maxSchemaBranches     = 64
	maxSchemaEnumValues   = 256
	maxSchemaPatternBytes = 1024
	maxValidationDepth    = 64
	maxValidationSteps    = 100000
	maxPatternWork        = 16 << 20
)

var schemaAssertionKeywords = []string{
	"type", "enum", "const", "properties", "required", "additionalProperties", "items",
	"minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum",
	"minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties",
	"anyOf", "oneOf", "allOf", "not", "pattern", "uniqueItems", "$ref", "$defs", "definitions",
}

var schemaAnnotationKeywords = []string{
	"$schema", "$comment", "title", "description", "default", "examples", "deprecated", "readOnly", "writeOnly",
}

var schemaDialects = []string{
	"https://json-schema.org/draft/2020-12/schema",
	"https://json-schema.org/draft/2019-09/schema",
	"http://json-schema.org/draft-07/schema#",
}

// This describes the enforced subset, not constrained decoding by Gemini Web.
func schemaContractCapabilities() map[string]any {
	return map[string]any{
		"assertions":               slices.Clone(schemaAssertionKeywords),
		"annotations":              slices.Clone(schemaAnnotationKeywords),
		"dialects":                 slices.Clone(schemaDialects),
		"unknown_keywords":         "rejected_before_browser_send",
		"refs":                     "acyclic_local_object_key_json_pointers; array_targets_and_assertion_siblings_rejected",
		"pattern":                  "bounded_Go_RE2_subset; unsupported_syntax_rejected",
		"strict":                   "closed_objects_with_all_properties_required; no_argument_normalization; invalid_call_or_serial_multiple_calls_rejects_entire_batch",
		"non_strict_normalization": "omit_declared_optional_nonnullable_nulls; parallel_false_returns_first_valid_call",
		"enforcement":              "validate_completed_output; no_native_constrained_decoding",
		"max_schema_bytes":         maxSchemaBytes,
		"max_schema_depth":         maxSchemaDepth,
		"max_validation_depth":     maxValidationDepth,
		"max_validation_steps":     maxValidationSteps,
	}
}

// validateSchemaContract rejects malformed or unsupported schemas before any
// browser send. Strict mode additionally requires closed, fully-required object
// shapes. Nullable properties express optional values without dropping keys.
func validateSchemaContract(raw json.RawMessage, strict bool) string {
	if !present(raw) || len(raw) > maxSchemaBytes || !validToolSchema(raw) {
		return "schema must be a bounded JSON object"
	}
	var root any
	if err := decodeExact(raw, &root); err != nil {
		return "schema is not unambiguous JSON: " + err.Error()
	}
	c := schemaContract{root: root, strict: strict, states: make(map[string]uint8)}
	if object, ok := root.(map[string]any); ok {
		_, c.declaredDialect = object["$schema"]
	}
	if problem := c.visit(root, "#", 0); problem != "" {
		return problem
	}
	if strict {
		node := root
		for depth := 0; depth <= maxSchemaDepth; depth++ {
			object, ok := node.(map[string]any)
			if !ok {
				return "strict schema root must have type object"
			}
			if ref, ok := object["$ref"].(string); ok {
				node, _, _ = localSchemaReference(root, ref)
				continue
			}
			if object["type"] != "object" {
				return "strict schema root must have type object"
			}
			return ""
		}
		return "strict schema root exceeds the reference depth limit"
	}
	return ""
}

type schemaContract struct {
	root                    any
	strict, declaredDialect bool
	nodes                   int
	states                  map[string]uint8
}

func (c *schemaContract) visit(node any, path string, depth int) string {
	c.nodes++
	if depth > maxSchemaDepth || c.nodes > maxSchemaNodes {
		return "schema exceeds the validation complexity limit"
	}
	if c.states[path] == 1 {
		return path + " contains a recursive $ref; recursive schemas are unsupported"
	}
	if c.states[path] == 2 {
		return ""
	}
	c.states[path] = 1
	defer func() { c.states[path] = 2 }()
	if _, ok := node.(bool); ok {
		return ""
	}
	schema, ok := node.(map[string]any)
	if !ok {
		return path + " must be an object or boolean schema"
	}
	for _, key := range slices.Sorted(maps.Keys(schema)) {
		value := schema[key]
		where := path + "/" + schemaPointerToken(key)
		switch key {
		case "$schema":
			dialect, ok := value.(string)
			if path != "#" || !ok || !slices.Contains(schemaDialects, dialect) {
				return where + " declares an unsupported schema dialect"
			}
		case "$comment", "title", "description":
			if _, ok := value.(string); !ok {
				return where + " must be a string"
			}
		case "default":
		case "examples":
			if _, ok := value.([]any); !ok {
				return where + " must be an array"
			}
		case "deprecated", "readOnly", "writeOnly", "uniqueItems":
			if _, ok := value.(bool); !ok {
				return where + " must be boolean"
			}
		case "type":
			types, ok := schemaTypes(value)
			if !ok || len(types) > 7 {
				return where + " must name JSON types"
			}
			seen := make(map[string]bool)
			for _, name := range types {
				if !slices.Contains([]string{"object", "array", "string", "number", "integer", "boolean", "null"}, name) || seen[name] {
					return where + " contains an unknown or duplicate JSON type"
				}
				seen[name] = true
			}
		case "enum":
			values, ok := value.([]any)
			if !ok || len(values) == 0 || len(values) > maxSchemaEnumValues {
				return where + " must be a non-empty bounded array"
			}
			for i, candidate := range values {
				if !schemaLiteralNumbers(candidate) {
					return where + " contains a number outside the supported exponent range"
				}
				for _, earlier := range values[:i] {
					if sameJSON(earlier, candidate) {
						return where + " contains duplicate values"
					}
				}
			}
		case "const":
			if !schemaLiteralNumbers(value) {
				return where + " contains a number outside the supported exponent range"
			}
		case "required":
			if _, problem := schemaStringSet(value); problem != "" {
				return where + " " + problem
			}
		case "properties", "$defs", "definitions":
			children, ok := value.(map[string]any)
			if !ok {
				return where + " must be an object"
			}
			for _, name := range slices.Sorted(maps.Keys(children)) {
				if problem := c.visit(children[name], where+"/"+schemaPointerToken(name), depth+1); problem != "" {
					return problem
				}
			}
		case "additionalProperties", "items", "not":
			if problem := c.visit(value, where, depth+1); problem != "" {
				return problem
			}
		case "anyOf", "oneOf", "allOf":
			branches, ok := value.([]any)
			if !ok || len(branches) == 0 || len(branches) > maxSchemaBranches {
				return where + " must be a non-empty bounded array of schemas"
			}
			for i, branch := range branches {
				if problem := c.visit(branch, fmt.Sprintf("%s/%d", where, i), depth+1); problem != "" {
					return problem
				}
			}
		case "$ref":
			ref, ok := value.(string)
			if !ok {
				return where + " must be a local JSON Pointer string"
			}
			for sibling := range schema {
				if sibling != "$ref" && sibling != "$defs" && sibling != "definitions" && !slices.Contains(schemaAnnotationKeywords, sibling) {
					return where + " cannot have assertion siblings; use allOf"
				}
			}
			target, targetPath, problem := localSchemaReference(c.root, ref)
			if problem != "" {
				return where + " " + problem
			}
			if problem := c.visit(target, targetPath, depth+1); problem != "" {
				return problem
			}
		case "pattern":
			pattern, ok := value.(string)
			if !ok || len(pattern) > maxSchemaPatternBytes {
				return where + " must be a bounded RE2 pattern string"
			}
			if _, err := regexp.Compile(pattern); err != nil {
				return where + " uses invalid or unsupported RE2 syntax"
			}
		case "minimum", "maximum":
			if !schemaNumber(value, false) {
				return where + " must be a supported JSON number"
			}
		case "exclusiveMinimum", "exclusiveMaximum":
			if flag, legacy := value.(bool); legacy && !c.declaredDialect {
				bound := "minimum"
				if key == "exclusiveMaximum" {
					bound = "maximum"
				}
				if flag && !schemaNumber(schema[bound], false) {
					return where + " requires its corresponding numeric bound"
				}
			} else if !schemaNumber(value, false) {
				return where + " must be a supported JSON number"
			}
		case "minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties":
			if !schemaNumber(value, true) {
				return where + " must be a non-negative integer"
			}
		default:
			return where + " is an unsupported schema keyword"
		}
	}
	if c.strict {
		types, _ := schemaTypes(schema["type"])
		_, hasProperties := schema["properties"]
		_, hasRequired := schema["required"]
		_, hasAdditional := schema["additionalProperties"]
		if slices.Contains(types, "object") || hasProperties || hasRequired || hasAdditional {
			if schema["additionalProperties"] != false {
				return path + " strict objects require additionalProperties:false"
			}
			properties, _ := schema["properties"].(map[string]any)
			required := map[string]bool{}
			if value, exists := schema["required"]; exists {
				required, _ = schemaStringSet(value)
			}
			if len(required) != len(properties) {
				return path + " strict objects require every property and no undeclared required keys"
			}
			for key := range properties {
				if !required[key] {
					return path + " strict objects require every property"
				}
			}
		}
	}
	return ""
}

func schemaNumber(value any, count bool) bool {
	number, ok := value.(json.Number)
	if !ok {
		return false
	}
	if _, _, _, ok := decimalParts(number); !ok {
		return false
	}
	if !count {
		return true
	}
	order, ok := compareNumbers(number, json.Number("0"))
	return ok && order >= 0 && isInteger(number)
}

func schemaLiteralNumbers(value any) bool {
	switch value := value.(type) {
	case json.Number:
		_, _, _, ok := decimalParts(value)
		return ok
	case map[string]any:
		for _, child := range value {
			if !schemaLiteralNumbers(child) {
				return false
			}
		}
	case []any:
		for _, child := range value {
			if !schemaLiteralNumbers(child) {
				return false
			}
		}
	}
	return true
}

func schemaStringSet(value any) (map[string]bool, string) {
	values, ok := value.([]any)
	if !ok {
		return nil, "must be an array of unique strings"
	}
	set := make(map[string]bool, len(values))
	for _, entry := range values {
		name, ok := entry.(string)
		if !ok || set[name] {
			return nil, "must be an array of unique strings"
		}
		set[name] = true
	}
	return set, ""
}

func schemaPointerToken(token string) string {
	return strings.ReplaceAll(strings.ReplaceAll(token, "~", "~0"), "/", "~1")
}

func localSchemaReference(root any, ref string) (any, string, string) {
	if !strings.HasPrefix(ref, "#") {
		return nil, "", "must be local; external references are unsupported"
	}
	pointer, err := url.PathUnescape(strings.TrimPrefix(ref, "#"))
	if err != nil || pointer != "" && !strings.HasPrefix(pointer, "/") {
		return nil, "", "must use a valid local JSON Pointer"
	}
	if pointer == "" {
		return root, "#", ""
	}
	node, canonical := root, "#"
	for _, encoded := range strings.Split(pointer[1:], "/") {
		for i := 0; i < len(encoded); i++ {
			if encoded[i] == '~' {
				if i+1 == len(encoded) || encoded[i+1] != '0' && encoded[i+1] != '1' {
					return nil, "", "has an invalid JSON Pointer escape"
				}
				i++
			}
		}
		token := strings.ReplaceAll(strings.ReplaceAll(encoded, "~1", "/"), "~0", "~")
		canonical += "/" + schemaPointerToken(token)
		object, ok := node.(map[string]any)
		if !ok {
			return nil, "", "points outside an object schema; array references are unsupported"
		}
		var found bool
		node, found = object[token]
		if !found {
			return nil, "", "points to a missing schema"
		}
	}
	return node, canonical, ""
}

// validateJSONEncoding checks duplicate object names and resource bounds before
// decoding into maps. No number is ever converted through float64.
func validateJSONEncoding(data []byte) error {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	remaining := maxValidationSteps
	var value func(int) error
	value = func(depth int) error {
		remaining--
		if remaining < 0 || depth > maxValidationDepth {
			return errors.New("JSON exceeds the validation complexity limit")
		}
		token, err := decoder.Token()
		if err != nil {
			return err
		}
		switch token {
		case json.Delim('{'):
			seen := make(map[string]bool)
			for decoder.More() {
				key, err := decoder.Token()
				if err != nil {
					return err
				}
				name, ok := key.(string)
				if !ok || seen[name] {
					return errors.New("JSON object names must be unique")
				}
				seen[name] = true
				if err := value(depth + 1); err != nil {
					return err
				}
			}
			end, err := decoder.Token()
			if err != nil {
				return err
			}
			if end != json.Delim('}') {
				return errors.New("invalid JSON object")
			}
		case json.Delim('['):
			for decoder.More() {
				if err := value(depth + 1); err != nil {
					return err
				}
			}
			end, err := decoder.Token()
			if err != nil {
				return err
			}
			if end != json.Delim(']') {
				return errors.New("invalid JSON array")
			}
		default:
			if _, ok := token.(json.Delim); ok {
				return errors.New("invalid JSON value")
			}
		}
		return nil
	}
	if err := value(0); err != nil {
		return err
	}
	if _, err := decoder.Token(); !errors.Is(err, io.EOF) {
		return errors.New("expected one JSON value")
	}
	return nil
}
