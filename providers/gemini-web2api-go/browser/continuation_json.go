package main

import (
	"bytes"
	"encoding/json"
	"strings"
)

// receiptObject decodes a previously validated object for deterministic hashing.
// Duplicate members cannot identify one transcript across JSON implementations.
// The HTTP request is decoded into Go structs, whose field matching also folds
// case. Tool argument objects, on the other hand, have case-sensitive keys.
func receiptObject(raw []byte, foldKeys bool) (map[string]any, bool) {
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	value, ok := receiptValue(d, foldKeys)
	object, isObject := value.(map[string]any)
	return object, ok && isObject
}

func receiptValue(d *json.Decoder, foldKeys bool) (any, bool) {
	token, err := d.Token()
	if err != nil {
		return nil, false
	}
	var value any
	switch token {
	case json.Delim('{'):
		object := make(map[string]any)
		seen := make(map[string]bool)
		for d.More() {
			member, err := d.Token()
			key, ok := member.(string)
			if err != nil || !ok {
				return nil, false
			}
			name := key
			if foldKeys {
				name = strings.ToLower(key)
			}
			if seen[name] {
				return nil, false
			}
			seen[name] = true
			object[name], ok = receiptValue(d, foldKeys)
			if !ok {
				return nil, false
			}
		}
		value = object
	case json.Delim('['):
		array := make([]any, 0)
		for d.More() {
			element, ok := receiptValue(d, foldKeys)
			if !ok {
				return nil, false
			}
			array = append(array, element)
		}
		value = array
	default:
		return token, true
	}
	_, err = d.Token()
	return value, err == nil
}
