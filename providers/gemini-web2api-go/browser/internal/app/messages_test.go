package app

import (
	"strings"
	"testing"
)

func TestToolEnvelopeRejectsDuplicateMembersWithoutDispatch(t *testing.T) {
	for _, body := range []string{
		`{"nonce":"old","nonce":"turn","name":"read","arguments":{}}`,
		`{"nonce":"turn","name":"write","name":"read","arguments":{}}`,
		`{"nonce":"turn","name":"read","na\u006de":"write","arguments":{}}`,
		`{"nonce":"turn","name":"read","arguments":{},"arguments":{"path":"x"}}`,
		`{"nonce":"turn","name":"read","arguments":{"path":"x","path":"y"}}`,
		`{"nonce":"turn","name":"read","arguments":{"items":[{"x":1,"x":2}]}}`,
	} {
		reply := "~~~tool_call\n" + body + "\n~~~"
		text, calls := parseToolCalls(reply, "turn")
		if len(calls) != 0 || text != reply {
			t.Fatalf("ambiguous envelope became a callable event: %s; calls=%+v text=%q", body, calls, text)
		}
	}
}

func TestToolEnvelopeKeepsExactNumbersAndIndependentObjectKeys(t *testing.T) {
	arguments := `{"offset":9007199254740993,"tiny":1e-9223372036854775808,"items":[{"path":"a"},{"path":"b"}]}`
	reply := "~~~tool_call\n" + `{"nonce":"turn","name":"read","arguments":` + arguments + "}\n~~~"
	text, calls := parseToolCalls(reply, "turn")
	if text != "" || len(calls) != 1 || calls[0].Function.Arguments != arguments {
		t.Fatalf("valid exact arguments were changed: text=%q calls=%+v", text, calls)
	}
}

func TestToolEnvelopeRejectsDeepArgumentNesting(t *testing.T) {
	arguments := `{"value":` + strings.Repeat("[", 65) + "0" + strings.Repeat("]", 65) + "}"
	reply := "~~~tool_call\n" + `{"nonce":"turn","name":"read","arguments":` + arguments + "}\n~~~"
	text, calls := parseToolCalls(reply, "turn")
	if len(calls) != 0 || text != reply {
		t.Fatal("unbounded arguments became a callable event")
	}
}
