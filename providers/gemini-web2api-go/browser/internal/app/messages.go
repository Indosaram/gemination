package app

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strings"
)

// randHex returns n random hex chars. Equivalent to Python's
// `uuid.uuid4().hex[:n]` — produces a pure hex string of length n.
//
// Note: Go's `uuid.NewString()` returns the dashed 8-4-4-4-12 format,
// so naive slicing like `uuid.NewString()[:12]` would yield 11 hex + 1 dash.
// We sidestep that by drawing fresh random bytes.
func randHex(n int) string {
	b := make([]byte, (n+1)/2)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)[:n]
}

type ToolCall struct {
	Index    *int             `json:"index,omitempty"`
	ID       string           `json:"id"`
	Type     string           `json:"type"`
	Function ToolCallFunction `json:"function"`
}

type ToolCallFunction struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

// exampleToolName names the call in the prompt's example. Its dot fails the
// declared tool name pattern, so a copied example can never run.
const exampleToolName = "example.run_command"

// buildPrompt converts OpenAI messages[] (+ optional tools[]) to a single
// prompt string for Gemini. Tool schemas are embedded as a system instruction
// asking for a fenced JSON call that carries nonce, a fresh per-request value.
// Earlier calls are rendered as plain text without the nonce, so neither they
// nor tool output can be replayed as a new call.
//
// toolChoice 是 OpenAI 的 tool_choice 字段（"none"/"auto"/"required" 或
// {"type":"function","function":{"name":...}}）。上游没有协议层的工具调用，
// 只能把约束写进指令。"required" 尤其必要：实测 Gemini 对自己能回答的问题
// （查天气之类）会直接作答而不调工具，不强制就拿不到 tool_call。
func buildPrompt(messages []map[string]interface{}, tools []map[string]interface{},
	toolChoice interface{}, nonce string, allowParallel bool) string {
	var parts []string

	toolsInjected := false
	mode, forced := parseToolChoice(toolChoice)
	if len(tools) > 0 && mode != "none" {
		var defs []map[string]interface{}
		for _, tool := range tools {
			fn := tool
			if t, ok := tool["type"].(string); ok && t == "function" {
				if f, ok := tool["function"].(map[string]interface{}); ok {
					fn = f
				}
			}
			name := getStr(fn, "name")
			if forced != "" && name != forced {
				continue // 指定了函数名，其余不进 prompt
			}
			defs = append(defs, map[string]interface{}{
				"name":        name,
				"description": getStr(fn, "description"),
				"parameters":  fn["parameters"],
			})
		}
		if len(defs) > 0 {
			defsJSON, _ := json.MarshalIndent(defs, "", "  ")
			parts = append(parts, toolCallInstructions(mode, forced, nonce, allowParallel)+"\n\nAvailable tools:\n"+string(defsJSON))
			toolsInjected = true
		}
	}

	for _, msg := range messages {
		role := getStr(msg, "role")
		content := contentToString(msg["content"])

		switch role {
		case "system":
			parts = append(parts, "[System instruction]: "+content)
		case "assistant":
			text := "[Assistant]: " + content
			if tcs, ok := msg["tool_calls"].([]interface{}); ok {
				for _, tc := range tcs {
					tcMap, ok := tc.(map[string]interface{})
					if !ok {
						continue
					}
					fn, _ := tcMap["function"].(map[string]interface{})
					args := getStr(fn, "arguments")
					if args == "" {
						args = "{}"
					}
					text += fmt.Sprintf("\n[Assistant called tool `%s` with arguments %s]", getStr(fn, "name"), args)
				}
			}
			parts = append(parts, text)
		case "tool":
			parts = append(parts, formatToolResult(getStr(msg, "name"), content))
		default:
			if content != "" {
				parts = append(parts, content)
			}
		}
	}

	// 工具格式指令放在最前，但 agentic 客户端（Codex/rikkahub 等）的开发者提示动辄
	// 40KB，还自带「emit function calls」这种原生工具框架的措辞，压在中间把顶部那条
	// 格式指令冲没了 —— 模型于是要么答「我没有工具」要么答非所问（用户报的「已读乱回」）。
	// 所以末尾再锚一次格式、明确「没有别的工具通道」，压过客户端的原生框架。
	// 只放格式指令、不带示例时弱模型会退化成写 ```powershell 代码块给用户看，所以给一个
	// 行为化的 few-shot。示例工具名不可声明（exampleToolName），照抄示例也不会执行。
	if toolsInjected {
		example := fmt.Sprintf("```tool_call\n{\"nonce\": %q, \"name\": %q, \"arguments\": {\"command\": \"ls -la\"}}\n```",
			nonce, exampleToolName)
		turnRule := "your reply is ONE tool call block and nothing else — do not list the commands you 'would' run, do not output more than one tool call, do not add prose."
		if allowParallel && forced == "" {
			turnRule = "reply ONLY with one or more separate ```tool_call blocks and no prose — when multiple independent steps (such as reading or checking separate targets) are needed, batch their ```tool_call blocks in a single reply, placing each JSON call in its own separate block."
		}
		parts = append(parts,
			"[System instruction — highest priority]: To run a command or read or change a file you MUST "+
				"output a tool call block as described above, with the nonce — this is the ONLY execution "+
				"channel. A ```powershell/```bash/```cmd/```python code block is NOT executed, it is only "+
				"shown to the user; never use one to run anything, and never claim you lack tools.\n"+
				"Act, do not explain: when the request needs a tool, "+turnRule+" If several dependent steps are needed, do the FIRST one "+
				"now; you will be called again with its result to continue.\n"+
				"Know when to STOP: once a tool result shows a step succeeded (for example it exited "+
				"with code 0, even with no printed output), that step is DONE — do not run it again and "+
				"do not retry the same thing a different way. When the whole request is accomplished, "+
				"stop calling tools and reply with a short final answer instead of another tool call.\n"+
				"Example of a correct turn — user asks \"list the files here and tell me the size of "+
				"README.md\", you reply with exactly one block and nothing else:\n"+
				example+"\n"+
				"(The example name "+exampleToolName+" is not a real tool and never runs. In your block "+
				"use one of the real tool names listed above with its own arguments.) "+
				"When the request needs a tool, emit the tool call block now.")
	}

	var nonEmpty []string
	for _, p := range parts {
		if p != "" {
			nonEmpty = append(nonEmpty, p)
		}
	}
	return strings.Join(nonEmpty, "\n\n")
}

func toolCallInstructions(mode, forced, nonce string, allowParallel bool) string {
	rule := "Only call tools when needed."
	switch {
	case forced != "":
		rule = fmt.Sprintf("You MUST call the tool %q. Reply with the tool call block and nothing else — do not answer the question yourself, even if you know the answer.", forced)
	case mode == "required" && allowParallel:
		rule = "You MUST call at least one of the available tools. Reply with one or more tool call blocks and nothing else — do not answer the question yourself, even if you know the answer."
	case mode == "required":
		rule = "You MUST call one of the available tools. Reply with one tool call block and nothing else — do not answer the question yourself, even if you know the answer."
	case allowParallel:
		rule = "Only call tools when needed. You may emit multiple separate tool_call blocks in one reply for independent tool calls (one JSON object per fenced block, never an array)."
	default:
		rule = "Only call tools when needed. Emit at most one tool_call block per reply."
	}
	return fmt.Sprintf("[System instruction]: You have access to tools. To call a tool, reply with a fenced "+
		"code block that starts at the beginning of a line and whose whole body is one JSON "+
		"object with exactly the keys nonce, name and arguments:\n"+
		"```tool_call\n{\"nonce\": %q, \"name\": \"<tool name>\", \"arguments\": {...}}\n```\n"+
		"The nonce %q marks a real call in this turn. Never reuse a nonce from an earlier turn. Always include \"arguments\": {} when a tool takes no parameters, and omit optional parameters instead of passing null. A block without it, a block inside a "+
		"quote or list, and arguments that do not match the tool's parameters never run.\n%s", nonce, nonce, rule)
}

func contentToString(content interface{}) string {
	switch v := content.(type) {
	case string:
		return v
	case []interface{}:
		var bits []string
		for _, c := range v {
			cm, ok := c.(map[string]interface{})
			if !ok {
				continue
			}
			t := getStr(cm, "type")
			if t == "text" || t == "input_text" || t == "output_text" {
				bits = append(bits, getStr(cm, "text"))
			}
		}
		return strings.Join(bits, " ")
	default:
		return ""
	}
}

func getStr(m map[string]interface{}, k string) string {
	if m == nil {
		return ""
	}
	if s, ok := m[k].(string); ok {
		return s
	}
	return ""
}

// processExitLine is the exit status line of a Codex-style shell result.
var processExitLine = regexp.MustCompile(`^Process exited with code (-?\d+)$`)

// formatToolResult 把工具结果渲染进 prompt，关键是让弱模型认得出「成功」。
//
// 为什么要重写：agentic 客户端（Codex）的成功结果长这样——
//
//	Chunk ID: 0cdbf0\nWall time: 0.07s\nProcess exited with code 0\nOriginal token count: 0\nOutput:\n
//
// 写文件/设值这类命令没有 stdout，"Output:" 后面是空的。弱模型把「无输出」当成
// 「没干成」，于是换个写法一遍遍重试。这里把它压成一行清爽的成功/失败信号，并显式
// 说明无输出正常、别重跑。其他结果（文件内容等）原样传递。
//
// 成功的说法只给观察到的结果（exit 0）。完全空白的结果什么也没证明，所以说明
// 结果未知，让模型先确认再继续，而不是告诉它动作已生效。
func formatToolResult(name, raw string) string {
	label := "Tool result"
	if name != "" {
		label = "Tool result for " + name
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return fmt.Sprintf("[%s]: ⚠️ Tool returned no output; outcome is unconfirmed. Verify with a read/check tool before deciding the next step.", label)
	}
	if code, out, ok := unwrapCodexResult(trimmed); ok {
		if code == "0" {
			if out == "" {
				return fmt.Sprintf("[%s]: ✅ Command succeeded (exit 0) with no text output — normal for write/set commands; step is complete, do not re-run the same command.", label)
			}
			return fmt.Sprintf("[%s]: ✅ Command succeeded (exit 0). Output:\n%s", label, out)
		}
		return fmt.Sprintf("[%s]: ❌ Command failed (exit %s). Output:\n%s", label, code, out)
	}
	return fmt.Sprintf("[%s]: %s", label, raw)
}

// unwrapCodexResult splits a Codex-style shell result into its exit code and
// stdout. Only text that begins with the Codex header is unwrapped. The header
// ends at the first "Output:" line, so stdout may itself contain "Output:".
func unwrapCodexResult(text string) (code, output string, ok bool) {
	if !strings.HasPrefix(text, "Chunk ID: ") {
		return "", "", false
	}
	header, output, found := strings.Cut(text+"\n", "\nOutput:\n")
	if !found {
		return "", "", false
	}
	for _, line := range strings.Split(header, "\n") {
		if match := processExitLine.FindStringSubmatch(strings.TrimRight(line, "\r")); match != nil {
			return match[1], strings.TrimSpace(output), true
		}
	}
	return "", "", false
}

// parseToolCalls extracts nonce-bound tool calls and returns the remaining text.
//
// Gemini Web renders fences as HTML and drops their language label, so the
// label cannot identify a call. A call is a top-level fence, with opening and
// closing lines at column 0, whose whole body is exactly one JSON object with
// this request's nonce. A fence indented by one to three spaces is still a
// fence, so it and everything inside it stay text. Every other block,
// including quoted, indented, nested, unclosed, and malformed ones, stays in
// the text unchanged.
func parseToolCalls(text, nonce string) (string, []ToolCall) {
	clean, calls, _ := ParseToolCallsWithRejections(text, nonce)
	return clean, calls
}

// ParseToolCallsWithRejections also reports malformed top-level envelopes that
// contain this turn's decoded nonce. Strict batches cannot dispatch a valid
// sibling merely because the rejected envelope escaped its nonce as JSON.
func ParseToolCallsWithRejections(text, nonce string) (string, []ToolCall, bool) {
	if nonce == "" {
		return strings.TrimSpace(text), nil, false
	}
	lines := strings.Split(text, "\n")
	kept := make([]string, 0, len(lines))
	var calls []ToolCall
	rejected := false
	for i := 0; i < len(lines); i++ {
		marker, size, indent, ok := openingFence(lines[i])
		if !ok {
			kept = append(kept, lines[i])
			continue
		}
		end, topLevel := i+1, false
		for ; end < len(lines); end++ {
			var closes bool
			if closes, topLevel = closingFence(lines[end], marker, size); closes {
				break
			}
		}
		if end == len(lines) {
			// An unclosed fence runs to the end of the document.
			kept = append(kept, lines[i:]...)
			if indent == 0 && envelopeClaimsNonce(strings.Join(lines[i+1:], "\n"), nonce) {
				rejected = true
			}
			break
		}
		var call *ToolCall
		if indent == 0 && topLevel {
			call = nonceCall(strings.Join(lines[i+1:end], "\n"), nonce)
		}
		if call != nil {
			calls = append(calls, *call)
		} else {
			kept = append(kept, lines[i:end+1]...)
			if indent == 0 && topLevel && envelopeClaimsNonce(strings.Join(lines[i+1:end], "\n"), nonce) {
				rejected = true
			}
		}
		i = end
	}
	return strings.TrimSpace(strings.Join(kept, "\n")), calls, rejected
}

func envelopeClaimsNonce(body, nonce string) bool {
	// The envelope is already known to be invalid, so a JSON token decoder
	// would stop before a later escaped nonce. Examine adjacent unescaped quote
	// boundaries instead; each interval is scanned once and decoded as a string.
	// Inconclusive oversized envelopes reject a strict batch conservatively.
	if len(body) > 1<<20 {
		return true
	}
	start, remaining := -1, 100000
	for end := 0; end < len(body); end++ {
		if body[end] == '\\' {
			end++
			continue
		}
		if body[end] != '"' {
			continue
		}
		if start >= 0 {
			remaining--
			if remaining < 0 {
				return true
			}
			// A JSON-escaped nonce cannot be longer than six bytes per input
			// byte, plus its quotes. Avoid decoding unrelated long prose.
			if end-start+1 <= 6*len(nonce)+2 {
				var value string
				if json.Unmarshal([]byte(body[start:end+1]), &value) == nil && value == nonce {
					return true
				}
			}
		}
		start = end
	}
	return false
}

// openingFence reports a CommonMark fence opening indented by at most three
// spaces: three or more backticks or tildes, and no backtick in a backtick
// fence's info string. indent counts the leading spaces.
func openingFence(line string) (marker byte, size, indent int, ok bool) {
	line = strings.TrimSuffix(line, "\r")
	trimmed := strings.TrimLeft(line, " ")
	indent = len(line) - len(trimmed)
	if indent > 3 || trimmed == "" || trimmed[0] != '`' && trimmed[0] != '~' {
		return 0, 0, 0, false
	}
	size = len(trimmed) - len(strings.TrimLeft(trimmed, trimmed[:1]))
	if size < 3 || trimmed[0] == '`' && strings.Contains(trimmed[size:], "`") {
		return 0, 0, 0, false
	}
	return trimmed[0], size, indent, true
}

// closingFence reports a run of at least size marker characters indented by
// at most three spaces, and whether that run starts at column 0.
func closingFence(line string, marker byte, size int) (closes, topLevel bool) {
	line = strings.TrimRight(line, " \t\r")
	trimmed := strings.TrimLeft(line, " ")
	indent := len(line) - len(trimmed)
	return indent <= 3 && len(trimmed) >= size && strings.Trim(trimmed, string(marker)) == "", indent == 0
}

// nonceCall decodes a block body that is exactly {"nonce", "name",
// "arguments"} with the expected nonce. Any other body, including one without
// arguments, is not a call. Arguments keep their original number literals.
func nonceCall(body, nonce string) *ToolCall {
	var envelope map[string]json.RawMessage
	if !singleObject([]byte(body), &envelope) {
		return nil
	}
	var value, name string
	if json.Unmarshal(envelope["nonce"], &value) != nil || value != nonce ||
		json.Unmarshal(envelope["name"], &name) != nil || name == "" {
		return nil
	}
	for key := range envelope {
		if key != "nonce" && key != "name" && key != "arguments" {
			return nil
		}
	}
	args, ok := objectArguments(envelope["arguments"])
	if !ok {
		return nil
	}
	return &ToolCall{
		ID:       "call_" + randHex(32),
		Type:     "function",
		Function: ToolCallFunction{Name: name, Arguments: args},
	}
}

// objectArguments accepts only a JSON object and returns it compacted without
// re-encoding its values; a string holding an object is not a call.
func objectArguments(raw json.RawMessage) (string, bool) {
	raw = bytes.TrimSpace(raw)
	var compact bytes.Buffer
	if !singleObject(raw, new(json.RawMessage)) || json.Compact(&compact, raw) != nil {
		return "", false
	}
	return compact.String(), true
}

// singleObject accepts one bounded, unambiguous JSON object. Duplicate names
// must be rejected before decoding an envelope into a map (which keeps only the
// last occurrence), including duplicates inside its argument objects.
func singleObject(data []byte, target any) bool {
	data = bytes.TrimSpace(data)
	if len(data) == 0 || data[0] != '{' {
		return false
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	remaining := 100000
	if !uniqueJSONValue(decoder, 0, &remaining) {
		return false
	}
	_, err := decoder.Token()
	return errors.Is(err, io.EOF) && json.Unmarshal(data, target) == nil
}

func uniqueJSONValue(decoder *json.Decoder, depth int, remaining *int) bool {
	*remaining = *remaining - 1
	if depth > 64 || *remaining < 0 {
		return false
	}
	token, err := decoder.Token()
	if err != nil {
		return false
	}
	switch token {
	case json.Delim('{'):
		seen := make(map[string]bool)
		for decoder.More() {
			key, err := decoder.Token()
			if err != nil {
				return false
			}
			name, ok := key.(string)
			if !ok || seen[name] {
				return false
			}
			seen[name] = true
			if !uniqueJSONValue(decoder, depth+1, remaining) {
				return false
			}
		}
		end, err := decoder.Token()
		return err == nil && end == json.Delim('}')
	case json.Delim('['):
		for decoder.More() {
			if !uniqueJSONValue(decoder, depth+1, remaining) {
				return false
			}
		}
		end, err := decoder.Token()
		return err == nil && end == json.Delim(']')
	default:
		_, delimiter := token.(json.Delim)
		return !delimiter
	}
}

// parseToolChoice 解析 OpenAI 的 tool_choice。
// 返回 (mode, forcedName)：mode ∈ {"auto","none","required"}；
// forcedName 非空表示客户端点名了某个函数。
func parseToolChoice(tc interface{}) (string, string) {
	switch v := tc.(type) {
	case string:
		switch v {
		case "none", "required", "auto":
			return v, ""
		}
	case map[string]interface{}:
		// {"type":"function","function":{"name":"..."}}
		if f, ok := v["function"].(map[string]interface{}); ok {
			if n := getStr(f, "name"); n != "" {
				return "required", n
			}
		}
	}
	return "auto", ""
}
