package main

import (
	"encoding/json"
	"testing"
)

func TestCheckArgumentsComparesNumbersAtTheExponentLimits(t *testing.T) {
	schema := json.RawMessage(`{"type":"object","properties":{"count":{"type":"integer"},"tiny":{"enum":[1e-9223372036854775808]}}}`)
	tests := []struct{ arguments, problem string }{
		{`{"count":0.0e-9223372036854775808}`, ""},
		{`{"count":0e99999999999999999999}`, ""},
		{`{"count":1.0e-9223372036854775808}`, "arguments.count must be integer"},
		{`{"count":10e9223372036854775807}`, "arguments.count must be integer"},
		{`{"tiny":1.0e-9223372036854775808}`, ""},
		{`{"tiny":0.01e-9223372036854775806}`, ""},
		{`{"tiny":0.001e-9223372036854775806}`, "arguments.tiny is not one of the allowed values"},
		{`{"tiny":10e-9223372036854775808}`, "arguments.tiny is not one of the allowed values"},
		{`{"tiny":0.1e-9223372036854775808}`, "arguments.tiny is not one of the allowed values"},
	}
	for _, test := range tests {
		if problem := checkArguments(schema, test.arguments); problem != test.problem {
			t.Errorf("checkArguments(%s) = %q, want %q", test.arguments, problem, test.problem)
		}
	}
}
