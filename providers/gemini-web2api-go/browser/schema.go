package main

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"math/big"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"
)

// normalizeArguments strips explicit null fields for declared optional
// properties whose schema forbids null while preserving required nulls,
// undeclared keys, and exact numeric literals.
func normalizeArguments(schema json.RawMessage, arguments string) string {
	if !present(schema) {
		return arguments
	}
	var rules any
	var fields map[string]json.RawMessage
	if decodeExact(schema, &rules) != nil || decodeExact([]byte(arguments), &fields) != nil || len(fields) == 0 {
		return arguments
	}
	rulesMap, ok := rules.(map[string]any)
	if !ok {
		return arguments
	}
	props, ok := rulesMap["properties"].(map[string]any)
	if !ok || len(props) == 0 {
		return arguments
	}
	required := make(map[string]bool)
	if reqList, ok := rulesMap["required"].([]any); ok {
		for _, name := range reqList {
			if key, ok := name.(string); ok {
				required[key] = true
			}
		}
	}
	dropped := false
	for key, raw := range fields {
		if required[key] || !bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
			continue
		}
		propRules, declared := props[key]
		if declared && checkValue(propRules, nil, "arguments."+key) != "" {
			delete(fields, key)
			dropped = true
		}
	}
	if !dropped {
		return arguments
	}
	encoded, err := json.Marshal(fields)
	if err != nil {
		return arguments
	}
	var compact bytes.Buffer
	if json.Compact(&compact, encoded) != nil {
		return arguments
	}
	return compact.String()
}

// checkArguments reports why arguments break a tool's parameters schema, or
// "" when they fit. It applies the keywords tool schemas rely on: type, enum,
// const, properties, required, additionalProperties, items, minimum, maximum,
// exclusiveMinimum, exclusiveMaximum, minLength, maxLength, minItems, and
// maxItems. Other keywords are left to the client that receives the call.
// Numbers are compared without rounding them first.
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

// decodeExact decodes data as exactly one JSON value. Text or a second value
// after it is an error, as in strictJSON.
func decodeExact(data []byte, target any) error {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	if err := decoder.Decode(target); err != nil {
		return err
	}
	if err := decoder.Decode(new(json.RawMessage)); !errors.Is(err, io.EOF) {
		return errors.New("expected one JSON value")
	}
	return nil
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
	if expected, ok := schema["const"]; ok && !sameJSON(expected, value) {
		return path + " is not the allowed value"
	}
	switch value := value.(type) {
	case map[string]any:
		return checkObject(schema, value, path)
	case []any:
		if problem := checkCount(schema, "Items", len(value), path, "have %s %s items"); problem != "" {
			return problem
		}
		for index, item := range value {
			if problem := checkValue(schema["items"], item, fmt.Sprintf("%s[%d]", path, index)); problem != "" {
				return problem
			}
		}
	case string:
		// JSON Schema counts a string's length in characters, not bytes.
		return checkCount(schema, "Length", utf8.RuneCountInString(value), path, "be %s %s characters long")
	case json.Number:
		return checkBounds(schema, value, path)
	}
	return ""
}

// checkBounds applies minimum and maximum, and exclusiveMinimum and
// exclusiveMaximum in both their draft 4 boolean and later number forms. A
// bound that cannot be compared exactly rejects the value.
func checkBounds(schema map[string]any, value json.Number, path string) string {
	limits := []struct {
		keyword, exclusive  string
		outside             int
		inclusive, strictly string
	}{
		{"minimum", "exclusiveMinimum", -1, "at least", "greater than"},
		{"maximum", "exclusiveMaximum", 1, "at most", "less than"},
	}
	for _, limit := range limits {
		if bound, ok := schema[limit.keyword].(json.Number); ok {
			strict := schema[limit.exclusive] == true
			if order, ok := compareNumbers(value, bound); !ok || order == limit.outside || strict && order == 0 {
				relation := limit.inclusive
				if strict {
					relation = limit.strictly
				}
				return fmt.Sprintf("%s must be %s %s", path, relation, bound)
			}
		}
		if bound, ok := schema[limit.exclusive].(json.Number); ok {
			if order, ok := compareNumbers(value, bound); !ok || order != -limit.outside {
				return fmt.Sprintf("%s must be %s %s", path, limit.strictly, bound)
			}
		}
	}
	return ""
}

// checkCount applies the min and max forms of keyword, such as minLength and
// maxLength, to count. phrase completes "<path> must ".
func checkCount(schema map[string]any, keyword string, count int, path, phrase string) string {
	size := json.Number(strconv.Itoa(count))
	if bound, ok := schema["min"+keyword].(json.Number); ok {
		if order, ok := compareNumbers(size, bound); !ok || order < 0 {
			return fmt.Sprintf("%s must "+phrase, path, "at least", bound)
		}
	}
	if bound, ok := schema["max"+keyword].(json.Number); ok {
		if order, ok := compareNumbers(size, bound); !ok || order > 0 {
			return fmt.Sprintf("%s must "+phrase, path, "at most", bound)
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
	// Trailing zeros raise the power of ten; fraction digits lower it.
	shift := int64(len(digits)-len(significant)) - int64(len(fraction))
	if power == "" {
		return negative, significant, shift, true
	}
	// The written power may lie past the int64 range while the number's power
	// of ten does not, as in 0.1e9223372036854775808, so the range is checked
	// after the shift.
	total, parsed := new(big.Int).SetString(power, 10)
	if !parsed {
		return false, "", 0, false
	}
	if total.Add(total, big.NewInt(shift)); !total.IsInt64() {
		return false, "", 0, false
	}
	return negative, significant, total.Int64(), true
}

// compareNumbers orders two JSON numbers exactly. ok is false when either
// has a power of ten that decimalParts cannot represent.
func compareNumbers(left, right json.Number) (order int, ok bool) {
	leftNegative, leftDigits, leftExponent, leftOK := decimalParts(left)
	rightNegative, rightDigits, rightExponent, rightOK := decimalParts(right)
	if !leftOK || !rightOK {
		return 0, false
	}
	sign := func(negative bool, digits string) int {
		switch {
		case digits == "":
			return 0
		case negative:
			return -1
		}
		return 1
	}
	leftSign, rightSign := sign(leftNegative, leftDigits), sign(rightNegative, rightDigits)
	if leftSign != rightSign || leftSign == 0 {
		return cmp.Compare(leftSign, rightSign), true
	}
	// The leading digit's power of ten orders the magnitudes. When it is the
	// same, the digit strings order them: neither has trailing zeros, so a
	// shorter prefix is the smaller number.
	leftLead := new(big.Int).Add(big.NewInt(leftExponent), big.NewInt(int64(len(leftDigits))))
	rightLead := new(big.Int).Add(big.NewInt(rightExponent), big.NewInt(int64(len(rightDigits))))
	order = leftLead.Cmp(rightLead)
	if order == 0 {
		order = strings.Compare(leftDigits, rightDigits)
	}
	return order * leftSign, true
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
