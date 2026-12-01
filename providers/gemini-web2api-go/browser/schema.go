package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"maps"
	"math"
	"slices"
	"strconv"
	"strings"
)

// checkArguments reports why arguments break a tool's parameters schema, or
// "" when they fit. It applies the keywords tool schemas rely on: type, enum,
// properties, required, additionalProperties, and items. Other keywords are
// not checked. Numbers are compared without rounding them first.
func checkArguments(schema json.RawMessage, arguments string) string {
	if !present(schema) {
		return ""
	}
	var rules, value any
	if decodeExact(schema, &rules) != nil || decodeExact([]byte(arguments), &value) != nil {
		return "its arguments are not valid JSON"
	}
	return checkValue(rules, value, "arguments")
}

func decodeExact(data []byte, target any) error {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	return decoder.Decode(target)
}

func checkValue(rules, value any, path string) string {
	schema, ok := rules.(map[string]any)
	if !ok {
		if rules == false {
			return path + " is not allowed"
		}
		return ""
	}
	if types, ok := schemaTypes(schema["type"]); ok &&
		!slices.ContainsFunc(types, func(name string) bool { return hasType(value, name) }) {
		return fmt.Sprintf("%s must be %s", path, strings.Join(types, " or "))
	}
	if options, ok := schema["enum"].([]any); ok &&
		!slices.ContainsFunc(options, func(option any) bool { return sameJSON(option, value) }) {
		return path + " is not one of the allowed values"
	}
	switch value := value.(type) {
	case map[string]any:
		return checkObject(schema, value, path)
	case []any:
		for index, item := range value {
			if problem := checkValue(schema["items"], item, fmt.Sprintf("%s[%d]", path, index)); problem != "" {
				return problem
			}
		}
	}
	return ""
}

func checkObject(schema, value map[string]any, path string) string {
	required, _ := schema["required"].([]any)
	for _, name := range required {
		if name, ok := name.(string); ok {
			if _, found := value[name]; !found {
				return fmt.Sprintf("%s is missing property %q", path, name)
			}
		}
	}
	properties, _ := schema["properties"].(map[string]any)
	for _, key := range slices.Sorted(maps.Keys(value)) {
		rules, declared := properties[key]
		if !declared {
			rules = schema["additionalProperties"]
			if rules == false {
				return fmt.Sprintf("%s has unexpected property %q", path, key)
			}
		}
		if problem := checkValue(rules, value[key], path+"."+key); problem != "" {
			return problem
		}
	}
	return ""
}

func schemaTypes(rule any) ([]string, bool) {
	switch rule := rule.(type) {
	case string:
		return []string{rule}, true
	case []any:
		types := make([]string, 0, len(rule))
		for _, name := range rule {
			name, ok := name.(string)
			if !ok {
				return nil, false
			}
			types = append(types, name)
		}
		return types, len(types) > 0
	}
	return nil, false
}

func hasType(value any, name string) bool {
	switch name {
	case "object":
		_, ok := value.(map[string]any)
		return ok
	case "array":
		_, ok := value.([]any)
		return ok
	case "string":
		_, ok := value.(string)
		return ok
	case "boolean":
		_, ok := value.(bool)
		return ok
	case "null":
		return value == nil
	case "number":
		_, ok := value.(json.Number)
		return ok
	case "integer":
		number, ok := value.(json.Number)
		return ok && isInteger(number)
	}
	// Unknown type names are not checked.
	return true
}

// isInteger accepts 3, 3.0 and 3e2 without rounding long digit strings.
func isInteger(number json.Number) bool {
	text := string(number)
	if strings.ContainsAny(text, "eE") {
		value, err := strconv.ParseFloat(text, 64)
		return err == nil && value == math.Trunc(value)
	}
	_, fraction, _ := strings.Cut(text, ".")
	return strings.Trim(fraction, "0") == ""
}

func sameJSON(left, right any) bool {
	switch left := left.(type) {
	case json.Number:
		right, ok := right.(json.Number)
		if !ok {
			return false
		}
		if left == right {
			return true
		}
		a, errA := strconv.ParseFloat(string(left), 64)
		b, errB := strconv.ParseFloat(string(right), 64)
		return errA == nil && errB == nil && a == b
	case map[string]any:
		right, ok := right.(map[string]any)
		if !ok || len(left) != len(right) {
			return false
		}
		for key, value := range left {
			other, found := right[key]
			if !found || !sameJSON(value, other) {
				return false
			}
		}
		return true
	case []any:
		right, ok := right.([]any)
		return ok && slices.EqualFunc(left, right, sameJSON)
	default:
		return left == right
	}
}
