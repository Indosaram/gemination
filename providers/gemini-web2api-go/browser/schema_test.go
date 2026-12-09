package main

import (
	"encoding/json"
	"testing"
)

func TestCheckArgumentsComparesNumbersAtTheExponentLimits(t *testing.T) {
	schema := json.RawMessage(`{"type":"object","properties":{"count":{"type":"integer"},"tiny":{"enum":[1e-9223372036854775808]},"huge":{"enum":[1e9223372036854775807]}}}`)
	tests := []struct{ arguments, problem string }{
		{`{"count":0.0e-9223372036854775808}`, ""},
		{`{"count":0e99999999999999999999}`, ""},
		{`{"count":1.0e-9223372036854775808}`, "arguments.count must be integer"},
		{`{"count":10e9223372036854775807}`, "arguments contains a number outside the supported exponent range"},
		{`{"tiny":1.0e-9223372036854775808}`, ""},
		{`{"tiny":0.01e-9223372036854775806}`, ""},
		{`{"tiny":0.001e-9223372036854775806}`, "arguments contains a number outside the supported exponent range"},
		{`{"tiny":10e-9223372036854775808}`, "arguments.tiny is not one of the allowed values"},
		{`{"tiny":0.1e-9223372036854775808}`, "arguments contains a number outside the supported exponent range"},
		// The written power of ten may lie past the int64 range while the value's does not.
		{`{"count":0.1e9223372036854775808}`, ""},
		{`{"huge":0.1e9223372036854775808}`, ""},
		{`{"huge":1e9223372036854775808}`, "arguments contains a number outside the supported exponent range"},
		{`{"tiny":10e-9223372036854775809}`, ""},
	}
	for _, test := range tests {
		if problem := checkArguments(schema, test.arguments); problem != test.problem {
			t.Errorf("checkArguments(%s) = %q, want %q", test.arguments, problem, test.problem)
		}
	}
}
