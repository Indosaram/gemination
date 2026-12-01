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
	_, digits, exponent, ok := decimalParts(number)
	return ok && (digits == "" || exponent >= 0)
}

// decimalParts splits a JSON number into its sign, its significant digits
// without leading or trailing zeros, and a power of ten, so 300, 300.0 and 3e2
// give the same parts. Zero has no digits and no sign. ok is false when the
// power of ten does not fit in an int64; such a number matches nothing.
func decimalParts(number json.Number) (negative bool, digits string, exponent int64, ok bool) {
	text, negative := strings.CutPrefix(string(number), "-")
	power := ""
	if at := strings.IndexAny(text, "eE"); at >= 0 {
		text, power = text[:at], text[at+1:]
	}
	whole, fraction, _ := strings.Cut(text, ".")
	digits = strings.TrimLeft(whole+fraction, "0")
	significant := strings.TrimRight(digits, "0")
	if significant == "" {
		return false, "", 0, true
	}
	if power != "" {
		var err error
		if exponent, err = strconv.ParseInt(power, 10, 64); err != nil {
			return false, "", 0, false
		}
	}
	// Trailing zeros raise the power of ten; fraction digits lower it.
	shift := int64(len(digits)-len(significant)) - int64(len(fraction))
	if (shift > 0 && exponent > math.MaxInt64-shift) || (shift < 0 && exponent < math.MinInt64-shift) {
		return false, "", 0, false
	}
	return negative, significant, exponent + shift, true
}

func sameJSON(left, right any) bool {
	switch left := left.(type) {
	case json.Number:
		right, ok := right.(json.Number)
		if !ok {
			return false
		}
		leftNegative, leftDigits, leftExponent, leftOK := decimalParts(left)
		rightNegative, rightDigits, rightExponent, rightOK := decimalParts(right)
		return leftOK && rightOK && leftNegative == rightNegative &&
			leftDigits == rightDigits && leftExponent == rightExponent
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
