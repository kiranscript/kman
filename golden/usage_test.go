package golden

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/profiles"
	"github.com/kiranscript/kman/internal/registry"
)

const (
	openAI    = registry.ProfileOpenAI
	anthropic = registry.ProfileAnthropic
	generic   = registry.ProfileGeneric
)

func jsonHeader() http.Header { return http.Header{"Content-Type": {"application/json"}} }
func sseHeader() http.Header {
	return http.Header{"Content-Type": {"text/event-stream; charset=utf-8"}}
}

// usageOut is a profiles.Usage as a file holds it: a field that is zero, false or
// empty is left out.
type usageOut struct {
	Seen          bool       `json:"seen,omitzero"`
	Model         text       `json:"model,omitzero"`
	Tier          text       `json:"service_tier,omitzero"`
	Input         num        `json:"input_tokens,omitzero"`
	Output        num        `json:"output_tokens,omitzero"`
	Cached        num        `json:"cached_tokens,omitzero"`
	CacheWrite    num        `json:"cache_write_tokens,omitzero"`
	CacheWrite1h  num        `json:"cache_write_1h_tokens,omitzero"`
	AudioInput    num        `json:"audio_input_tokens,omitzero"`
	AudioOutput   num        `json:"audio_output_tokens,omitzero"`
	AudioCached   num        `json:"audio_cached_tokens,omitzero"`
	Tools         []toolsOut `json:"tools,omitzero"`
	ReportedCost  bool       `json:"reported_cost,omitzero"`
	ReportedMicro num        `json:"reported_micro,omitzero"`
}

type toolsOut struct {
	Name  string `json:"name"`
	Calls num    `json:"calls"`
}

func usageOf(u profiles.Usage) usageOut {
	out := usageOut{Seen: u.Seen, Model: str(u.Model), Tier: str(u.ServiceTier), Input: num(u.InputTokens), Output: num(u.OutputTokens),
		Cached: num(u.CachedTokens), CacheWrite: num(u.CacheWriteTokens), CacheWrite1h: num(u.CacheWrite1hTokens),
		AudioInput: num(u.AudioInputTokens), AudioOutput: num(u.AudioOutputTokens), AudioCached: num(u.AudioCachedTokens),
		ReportedCost: u.ReportedCost, ReportedMicro: num(u.ReportedMicro)}
	for _, c := range u.Tools {
		out.Tools = append(out.Tools, toolsOut{c.Name, num(c.Calls)})
	}
	return out
}

type askedOut struct {
	Metered   bool `json:"metered,omitzero"`
	Model     text `json:"model,omitzero"`
	MaxTokens num  `json:"max_tokens,omitzero"`
	Tier      text `json:"service_tier,omitzero"`
}

func askedOf(a profiles.Asked) askedOut {
	return askedOut{a.Metered, str(a.Model), num(a.MaxTokens), str(a.ServiceTier)}
}

// response is a response an upstream gave, as it arrived.
type response struct {
	Headers http.Header `json:"headers"`
	Chunks  []text      `json:"chunks"`
}

// read is the usage of r on a profile, and nil when the profile can't read r. It
// fails if the answer depends on how r was split.
func (r response) read(t *testing.T, name, profile string) *profiles.Usage {
	t.Helper()
	p := profiles.For(profile)
	reader, singly := p.UsageReader(r.Headers), p.UsageReader(r.Headers)
	if reader == nil {
		return nil
	}
	for _, c := range r.Chunks {
		reader.Feed([]byte(c.s))
		for i := range len(c.s) {
			singly.Feed([]byte{c.s[i]})
		}
	}
	u := reader.Usage()
	if got := singly.Usage(); !reflect.DeepEqual(got, u) {
		t.Errorf("%s: a byte at a time: %+v, as it arrived: %+v", name, got, u)
	}
	return &u
}

// transcript is one exchange of e2e/testdata/transcripts.
type transcript struct {
	name, profile, path string
	status              int
	broken              bool
	response            response
}

// transcripts are every exchange recorded for the end-to-end tests. One with no
// profile was written for the generic one.
func transcripts(t *testing.T) []transcript {
	t.Helper()
	files, err := filepath.Glob("../e2e/testdata/transcripts/*.json")
	if err != nil || len(files) == 0 {
		t.Fatalf("no transcripts: %v", err)
	}
	var out []transcript
	for _, file := range files {
		raw, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		var tr struct {
			Profile   string `json:"profile"`
			Exchanges []struct {
				Request  struct{ Path string } `json:"request"`
				Response struct {
					Status  int         `json:"status"`
					Headers http.Header `json:"headers"`
					Chunks  []string    `json:"chunks"`
					Abort   bool        `json:"abort"`
				} `json:"response"`
			} `json:"exchanges"`
		}
		if err := json.Unmarshal(raw, &tr); err != nil {
			t.Fatalf("%s: %v", file, err)
		}
		for i, ex := range tr.Exchanges {
			r := response{Headers: ex.Response.Headers, Chunks: []text{}}
			for _, c := range ex.Response.Chunks {
				r.Chunks = append(r.Chunks, str(c))
			}
			profile := tr.Profile
			if profile == "" {
				profile = generic
			}
			out = append(out, transcript{fmt.Sprintf("%s %d", strings.TrimSuffix(filepath.Base(file), ".json"), i+1),
				profile, ex.Request.Path, ex.Response.Status, ex.Response.Abort, r})
		}
	}
	return out
}

type body struct{ name, profile, body string }

// jsonBodies are whole JSON responses.
var jsonBodies = []body{
	{"openai chat", openAI, `{"id":"chatcmpl-1","object":"chat.completion","model":"gpt-4o-mini-2024-07-18","service_tier":"default",
			  "choices":[{"index":0,"message":{"role":"assistant","content":"hi"}}],
			  "usage":{"prompt_tokens":100,"completion_tokens":20,"total_tokens":120,
			    "prompt_tokens_details":{"cached_tokens":30,"audio_tokens":10},
			    "completion_tokens_details":{"reasoning_tokens":5,"audio_tokens":4}}}`},
	{"openai embeddings, which have no completion", openAI, `{"object":"list","data":[{"object":"embedding","index":0,"embedding":"AAAAPw=="}],"model":"text-embedding-3-small",
			  "usage":{"prompt_tokens":8,"total_tokens":8}}`},
	{"openai responses", openAI, `{"id":"resp_1","object":"response","model":"gpt-5","service_tier":"priority","status":"completed",
			  "output":[{"type":"web_search_call","id":"ws_1"},{"type":"web_search_call","id":"ws_2"},
			    {"type":"file_search_call","id":"fs_1"},{"type":"code_interpreter_call","id":"ci_1"},
			    {"type":"message","content":[{"type":"web_search_call"}]}],
			  "usage":{"input_tokens":50,"input_tokens_details":{"cached_tokens":20},
			    "output_tokens":9,"output_tokens_details":{"reasoning_tokens":2},"total_tokens":59}}`},
	{"cached audio is counted once", openAI, `{"model":"gpt-4o-audio","usage":{"prompt_tokens":100,"completion_tokens":1,
			  "prompt_tokens_details":{"cached_tokens":30,"audio_tokens":20,"cached_tokens_details":{"text_tokens":25,"audio_tokens":5}}}}`},
	{"audio in the input and output details", openAI, `{"model":"gpt-4o-mini","usage":{"input_tokens":1000,"output_tokens":11,"input_tokens_details":{"cached_tokens":300,"audio_tokens":200,"cached_tokens_details":{"audio_tokens":50}},"output_tokens_details":{"audio_tokens":4}}}`},
	{"deepseek's cache fields", openAI, `{"model":"deepseek-chat","usage":{"prompt_tokens":100,"completion_tokens":7,"prompt_cache_hit_tokens":40,"prompt_cache_miss_tokens":60}}`},
	{"openrouter's reported cost", openAI, `{"model":"openai/gpt-4o","usage":{"prompt_tokens":10,"completion_tokens":2,"cost":0.0038}}`},
	{"a reported cost of nothing is still reported", openAI, `{"model":"free","usage":{"prompt_tokens":10,"completion_tokens":2,"cost":0}}`},
	{"a sliver of a cost rounds up", openAI, `{"usage":{"prompt_tokens":1,"cost":1.5e-7}}`},
	{"xai's ticks", openAI, `{"model":"grok-4","usage":{"prompt_tokens":10,"completion_tokens":2,"cost_in_usd_ticks":37756000}}`},
	{"a cost that is not a number is no cost", openAI, `{"model":"sonar","usage":{"prompt_tokens":10,"cost":{"total_cost":0.01}}}`},
	{"anthropic message", anthropic, `{"id":"msg_1","type":"message","role":"assistant","model":"claude-opus-5-5","content":[{"type":"text","text":"hi"}],
			  "usage":{"input_tokens":12,"output_tokens":34,"cache_read_input_tokens":56,"cache_creation_input_tokens":78,
			    "cache_creation":{"ephemeral_5m_input_tokens":70,"ephemeral_1h_input_tokens":8},
			    "service_tier":"priority","server_tool_use":{"web_search_requests":3,"web_fetch_requests":9}}}`},
	{"anthropic with no breakdown of its cache writes", anthropic, `{"model":"claude-x","usage":{"input_tokens":1,"output_tokens":2,"cache_creation_input_tokens":78}}`},
	{"anthropic with a breakdown over its total", anthropic, `{"model":"claude-x","usage":{"input_tokens":1,"cache_creation_input_tokens":5,"cache_creation":{"ephemeral_5m_input_tokens":3,"ephemeral_1h_input_tokens":8}}}`},
	{"anthropic's fast speed is the tier it is priced at", anthropic, `{"model":"claude-opus-5-5","usage":{"input_tokens":1,"output_tokens":2,"service_tier":"standard","speed":"fast"}}`},
	{"openai has no speed", openAI, `{"model":"m","usage":{"input_tokens":1,"service_tier":"standard","speed":"fast"}}`},
	{"anthropic's count_tokens answer is not usage", anthropic, `{"input_tokens":2095}`},
	{"an error names no usage", openAI, `{"error":{"message":"no","type":"invalid_request_error"}}`},
	{"usage on an error is still usage", anthropic, `{"error":{"type":"overloaded_error"},"model":"claude-x","usage":{"input_tokens":3,"output_tokens":0}}`},
	{"a null usage", openAI, `{"model":"m","usage":null}`},
	{"a usage of zeros", openAI, `{"model":"m","usage":{"prompt_tokens":0,"completion_tokens":0}}`},
	{"an empty usage", openAI, `{"model":"m","usage":{}}`},
	{"a usage with nothing known in it", openAI, `{"model":"m","usage":{"total_tokens":5}}`},
	{"cached over the total leaves no negative count", openAI, `{"usage":{"prompt_tokens":5,"prompt_tokens_details":{"cached_tokens":9}}}`},

	{"in the model's text", openAI, `{"model":"real","choices":[{"message":{"content":"\"usage\":{\"prompt_tokens\":999},\"model\":\"fake\""}}],"usage":{"prompt_tokens":1}}`},
	{"nested in metadata", openAI, `{"model":"real","metadata":{"model":"fake","usage":{"prompt_tokens":999}},"usage":{"prompt_tokens":1}}`},
	{"nested in an array", openAI, `{"model":"real","choices":[{"model":"fake","usage":{"prompt_tokens":999}}],"usage":{"prompt_tokens":1}}`},
	{"a string in a list", openAI, `{"model":"real","tags":["usage","model",{"usage":{"prompt_tokens":999}}],"usage":{"prompt_tokens":1}}`},
	{"inside an escape", openAI, `{"model":"real","note":"\\\"usage\\\":{\"","usage":{"prompt_tokens":1}}`},

	{"mistyped fields", openAI, `{"model":"m","service_tier":7,"usage":{"prompt_tokens":10,"completion_tokens":"many","prompt_tokens_details":"none","total_tokens":-1}}`},
	{"counts written as floats, and out of range", anthropic, `{"usage":{"input_tokens":12.0,"output_tokens":-4,"cache_read_input_tokens":1e400}}`},
	{"a fraction of a token rounds up", openAI, `{"usage":{"prompt_tokens":12.2,"completion_tokens":0.0001}}`},
	{"a count in quotes is no count", openAI, `{"usage":{"prompt_tokens":"12","completion_tokens":3}}`},
	{"the largest count", openAI, `{"usage":{"prompt_tokens":9007199254740992,"completion_tokens":9007199254740991}}`},
	{"a count over the largest that rounds to it", openAI, `{"usage":{"prompt_tokens":9007199254740993,"completion_tokens":1}}`},
	{"a count over the largest", openAI, `{"usage":{"prompt_tokens":9007199254740994,"completion_tokens":1}}`},
	{"negative zero", openAI, `{"usage":{"prompt_tokens":-0,"completion_tokens":-0.0}}`},

	{"a cost with an exponent past any number", openAI, `{"usage":{"cost":1e-999999}}`},
	{"a cost of a negative amount", openAI, `{"usage":{"cost":-1}}`},
	{"the largest cost", openAI, `{"usage":{"cost":1000000000}}`},
	{"just under the largest cost", openAI, `{"usage":{"cost":999999999.9999999}}`},
	{"over the largest cost", openAI, `{"usage":{"cost":1e10}}`},
	{"just over the largest cost", openAI, `{"usage":{"cost":1000000000.0000001}}`},
	{"a cost that floating point gets wrong", openAI, `{"usage":{"cost":0.000003}}`},
	{"a hair over a microdollar", openAI, `{"usage":{"cost":0.0000010000000000000000000000001}}`},
	{"a cost of 64 characters", openAI, `{"usage":{"cost":0.` + strings.Repeat("0", 61) + `1}}`},
	{"a cost of 65 characters", openAI, `{"usage":{"cost":0.` + strings.Repeat("0", 62) + `1}}`},
	{"a cost with a capital exponent", openAI, `{"usage":{"cost":12.5E-3}}`},
	{"a cost in quotes is no cost", openAI, `{"usage":{"cost":"0.01"}}`},
	{"ticks win over a cost", openAI, `{"usage":{"cost":5,"cost_in_usd_ticks":10001}}`},
	{"one tick", openAI, `{"usage":{"cost_in_usd_ticks":1}}`},
	{"no ticks", openAI, `{"usage":{"cost_in_usd_ticks":0}}`},
	{"the most ticks", openAI, `{"usage":{"cost_in_usd_ticks":9007199254740992}}`},

	{"model and usage given twice", openAI, `{"model":"a","model":"b","usage":{"prompt_tokens":5,"completion_tokens":3},"usage":{"prompt_tokens":6}}`},
	{"a count given twice", openAI, `{"usage":{"prompt_tokens":5,"prompt_tokens":7}}`},
	{"a count given twice, badly the second time", openAI, `{"usage":{"prompt_tokens":5,"prompt_tokens":"x","completion_tokens":1,"completion_tokens":null}}`},
	{"details given twice", openAI, `{"usage":{"prompt_tokens":50,"prompt_tokens_details":{"cached_tokens":4},"prompt_tokens_details":{"audio_tokens":3}}}`},
	{"details then null", openAI, `{"usage":{"prompt_tokens":50,"prompt_tokens_details":{"cached_tokens":4},"prompt_tokens_details":null}}`},
	{"counts in another case", openAI, `{"usage":{"PROMPT_TOKENS":5,"Completion_Tokens":2}}`},
	{"usage in another case", openAI, `{"Usage":{"prompt_tokens":5},"MODEL":"m"}`},
	{"a second model that is no string", openAI, `{"model":"a","model":7}`},
	{"a second model that is empty", openAI, `{"model":"a","model":""}`},
	{"a tier at the top wins", openAI, `{"service_tier":"flex","usage":{"input_tokens":1,"service_tier":"priority"}}`},
	{"an escaped model", openAI, `{"model":"gpt\u002d4o-mini","usage":{"prompt_tokens":1000}}`},
	{"an escaped key is not looked for", openAI, `{"\u006dodel":"m","usage":{"prompt_tokens":1}}`},
	{"an escaped key inside usage is", openAI, `{"usage":{"\u0070rompt_tokens":4}}`},
	{"half of a surrogate pair in the model", openAI, `{"model":"m\ud800x"}`},
	{"a model that is not UTF-8", openAI, "{\"model\":\"m\xffx\",\"usage\":{\"prompt_tokens\":1}}"},
	{"text that is not UTF-8", openAI, "{\"x\":\"\xff\xfe\",\"model\":\"m\",\"usage\":{\"prompt_tokens\":1}}"},

	{"every field", openAI, `{"model":"m","service_tier":"flex","usage":{"prompt_tokens":100,"completion_tokens":20,"prompt_tokens_details":{"cached_tokens":30,"audio_tokens":10,"cached_tokens_details":{"audio_tokens":5}},"completion_tokens_details":{"audio_tokens":4},"cost":0.0038,"cost_in_usd_ticks":37756000}}`},
	{"every field, on the other profile", anthropic, `{"model":"m","service_tier":"flex","usage":{"prompt_tokens":100,"completion_tokens":20,"prompt_tokens_details":{"cached_tokens":30,"audio_tokens":10,"cached_tokens_details":{"audio_tokens":5}},"completion_tokens_details":{"audio_tokens":4},"cost":0.0038,"cost_in_usd_ticks":37756000}}`},
	{"tools and a cache write", anthropic, `{"model":"m","output":[{"type":"web_search_call"},{"type":"message","content":[]},7],"usage":{"input_tokens":1,"cache_creation":{"ephemeral_5m_input_tokens":3},"server_tool_use":{"web_search_requests":2},"speed":"fast"}}`},
	{"tools and a cache write, on the other profile", openAI, `{"model":"m","output":[{"type":"web_search_call"},{"type":"message","content":[]},7],"usage":{"input_tokens":1,"cache_creation":{"ephemeral_5m_input_tokens":3},"server_tool_use":{"web_search_requests":2},"speed":"fast"}}`},
	{"output given twice", openAI, `{"output":[{"type":"web_search_call"}],"output":[{"type":"file_search_call"}]}`},
	{"a response in a response", openAI, `{"response":{"model":"m","response":{"usage":{}},"usage":{"input_tokens":1}},"message":{"usage":null}}`},
	{"a response in a response, on the other profile", anthropic, `{"response":{"model":"m","response":{"usage":{}},"usage":{"input_tokens":1}},"message":{"usage":null}}`},
	{"two documents", openAI, `{"usage":{"cost":1e-999999,"input_tokens":1e999}}{"usage":{"cost":-1}}`},
	{"two documents that both count", openAI, `{"model":"a","usage":{"prompt_tokens":1}}{"model":"b","usage":{"completion_tokens":2}}`},
	{"quotes in keys", openAI, `{"a":"\"","b\"":{"usage":1},"usage":{"input_tokens":1}}`},
	{"a long key", openAI, `{"model_and_something_longer":"x","usagepadding1234":{"prompt_tokens":9},"usage":{"prompt_tokens":1}}`},

	{"a list", openAI, `[{"usage":{}}]`}, {"a list of numbers", openAI, `[1,2]`}, {"only closing brackets", openAI, `}}}]]]`}, {"cut after a key", openAI, `{"usage"`}, {"cut after a colon", openAI, `{"usage":`},
	{"cut in the output", openAI, `{"output":[`}, {"cut in an output item", openAI, `{"output":[{"type":`}, {"nothing", openAI, ``},
	{"cut in the usage", openAI, `{"model":"gpt-4o-mini","usage":{"prompt_tokens":5`},
	{"cut after the usage", openAI, `{"model":"gpt-4o-mini","usage":{"prompt_tokens":5}`},
	{"a trailing comma in the usage", openAI, `{"model":"gpt-4o-mini","usage":{"prompt_tokens":5,}}`},
	{"a count that is not JSON", openAI, `{"model":"gpt-4o-mini","usage":{"prompt_tokens":05}}`},
	{"no usage", openAI, `{"model":"gpt-4o-mini"}`},
	{"a usage that is a list", openAI, `{"usage":[{"prompt_tokens":5}]}`},
}

const (
	openAIStream = `data: {"id":"c1","object":"chat.completion.chunk","model":"gpt-4o-mini","service_tier":"default","choices":[{"delta":{"content":"\"usage\":{\"prompt_tokens\":999}"}}],"usage":null}

data: {"id":"c1","object":"chat.completion.chunk","model":"gpt-4o-mini","choices":[{"delta":{},"finish_reason":"stop"}],"usage":null}

data: {"id":"c1","object":"chat.completion.chunk","model":"gpt-4o-mini","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":3,"total_tokens":13,"prompt_tokens_details":{"cached_tokens":4}}}

data: [DONE]

`
	responsesStream = `event: response.created
data: {"type":"response.created","response":{"id":"r1","model":"gpt-5","status":"in_progress","output":[],"usage":null}}

event: response.output_text.delta
data: {"type":"response.output_text.delta","delta":"hi","response_id":"r1"}

event: response.output_item.done
data: {"type":"response.output_item.done","item":{"type":"web_search_call","id":"ws_1"}}

event: response.completed
data: {"type":"response.completed","response":{"id":"r1","model":"gpt-5","service_tier":"flex","status":"completed","output":[{"type":"web_search_call","id":"ws_1"},{"type":"message","content":[]}],"usage":{"input_tokens":20,"input_tokens_details":{"cached_tokens":5},"output_tokens":7,"total_tokens":27}}}

`
	anthropicStart = `event: message_start
data: {"type":"message_start","message":{"id":"m1","type":"message","model":"claude-opus-5-5","content":[],"usage":{"input_tokens":25,"cache_read_input_tokens":10,"cache_creation_input_tokens":5,"output_tokens":1,"service_tier":"standard"}}}

`
	anthropicStream = anthropicStart + `event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"usage"}}

event: ping
data: {"type":"ping"}

event: message_delta
data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":42}}

event: message_stop
data: {"type":"message_stop"}

`
	event = `{"model":"m","usage":{"prompt_tokens":1}}`
)

// streamBodies are whole server-sent event streams.
var streamBodies = []body{
	{"openai chat", openAI, openAIStream}, {"openai responses", openAI, responsesStream}, {"anthropic", anthropic, anthropicStream},
	{"openai chat on the other profile", anthropic, openAIStream}, {"openai responses on the other profile", anthropic, responsesStream}, {"anthropic on the other profile", openAI, anthropicStream},
	{"anthropic, broken off after its first event", anthropic, anthropicStart},
	{"half an event's usage is no usage", openAI, `data: {"choices":[],"usage":{"prompt_tokens":10,"comp`},
	{"crlf lines", openAI, "data: " + event + "\r\n\r\n"},
	{"cr lines", openAI, "data: " + event + "\r\r"},
	{"cr lines after another event", openAI, "data: [DONE]\r\rdata: " + event + "\r\r"},
	{"no space after data", openAI, "data:" + event + "\n\n"},
	{"two spaces after data", openAI, "data:  " + event + "\n\n"},
	{"no final blank line", openAI, "data: " + event},
	{"a comment first", openAI, ": keep-alive\n\ndata: " + event + "\n\n"},
	{"other fields", openAI, "event: x\nid: 1\nretry: 5\ndata: " + event + "\n\n"},
	{"data split over lines", openAI, "data: {\"model\":\"m\",\ndata: \"usage\":{\"prompt_tokens\":1}}\n\n"},
	{"a value split over crlf lines", openAI, "data: {\"usage\":\r\ndata: {\"prompt_tokens\":1}}\r\n\r\n"},
	{"a broken event first", openAI, "data: {\"model\":\"m\",\"x\":{\n\ndata: " + event + "\n\n"},
	{"an event cut in a string first", openAI, "data: {\"model\":\"gpt-4o\n\ndata: " + event + "\n\n"},
	{"not json first", openAI, "data: hello\n\ndata: " + event + "\n\n"},
	{"a field named like it", openAI, "database: {\"model\":\"fake\"}\n\ndata: " + event + "\n\n"},
	{"a field ending like it", openAI, "metadata: {\"model\":\"fake\"}\n\ndata: " + event + "\n\n"},
	{"a shorter field and one with no value", openAI, ": note\ndat: x\ndata\ndata: " + event + "\n\n"},
	{"a field in capitals", openAI, "DATA: " + event + "\n\n"},
	{"two events with no blank line between", openAI, "data: {\"model\":\"a\"}\ndata: {\"model\":\"b\"}\n\n"},
	{"a model's text that looks like an event", openAI, `data: {"model":"real","choices":[{"delta":{"content":"\n\ndata: {\"model\":\"fake\",\"usage\":{\"prompt_tokens\":999}}\n\n"}}]}` + "\n\n"},
	{"only blank lines and empty fields", openAI, "\r\r\n\n:x\ndata\ndata:\ndata: \n\n"},
	{"only the end marker", openAI, "data: [DONE]"}, {"only the field name", openAI, "data"}, {"only another field", openAI, "event: x"},
	{"a byte order mark first", openAI, "\xef\xbb\xbfdata: " + event + "\n\n"},
	{"a byte order mark and an empty event", openAI, "\xef\xbb\xbfdata: {}\n\n"},
	{"text that is not UTF-8", openAI, "data: {\"x\":\"\xff\",\"model\":\"m\"}\n\n"},
	{"the same usage twice", openAI, "data: " + event + "\n\ndata: " + event + "\n\n"},
}

// requestBodies are bodies as an app sends them.
var requestBodies = []struct{ name, body string }{
	{"a chat request", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}]}`},
	{"a model alone", `{"model":"m"}`},
	{"two models", `{"model":"a","model":"b"}`},
	{"a limit and a tier", `{"model":"m","max_tokens":100,"service_tier":"flex"}`},
	{"the largest of the limits, never the smallest", `{"model":"m","max_tokens":10,"max_completion_tokens":300,"max_output_tokens":20}`},
	{"a fractional limit rounds up", `{"model":"m","max_tokens":10.2}`},
	{"a limit that is nonsense is none", `{"model":"m","max_tokens":-5,"max_output_tokens":"lots"}`},
	{"anything past the top level is the app's content, not a field", `{"messages":[{"model":"gpt-5","max_tokens":1}],"model":"m"}`},
	{"text that looks like a field", `{"prompt":"\"model\":\"x\", } {","model":"m"}`},
	{"a key written with an escape is the same key", `{"\u006dodel":"m"}`},
	{"the last of a repeated key, as the parsers upstream take it", `{"model":"cheap","model":"dear"}`},
	{"a second model that is no string", `{"model":"cheap","model":5}`},
	{"anthropic's fast mode is a tier", `{"model":"m","speed":"fast"}`},
	{"fast mode, then a tier", `{"model":"m","speed":"fast","service_tier":"flex"}`},
	{"a tier, then fast mode", `{"model":"m","service_tier":"flex","speed":"fast"}`},
	{"a tier that is no string", `{"model":"m","service_tier":"flex","service_tier":7}`},
	{"no model", `{"messages":[]}`},
	{"a model that is not a string", `{"model":5}`},
	{"an empty model", `{"model":""}`},
	{"a model of the wrong case", `{"Model":"gpt-5"}`},
	{"a model only in a nested object", `{"input":{"model":"gpt-5"}}`},
	{"an inner model and the model", `{"x":{"model":"n"},"model":"m"}`},
	{"not an object", `["model","gpt-5"]`},
	{"an empty list", `[]`},
	{"not JSON", "--boundary\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\nwhisper-1"},
	{"nothing", ``},
	{"an open brace", `{`},
	{"cut at the model", `{"model":`},
	{"cut short", `{"model":"gpt-5","messages":[{"a":`},
	{"a trailing comma", `{"model":"m",}`},
	{"a limit with an exponent", `{"model":"m","max_tokens":1e3}`},
	{"a whole limit", `{"model":"m","max_tokens":5}`},
	{"the largest limit", `{"model":"m","max_tokens":9007199254740992}`},
	{"a limit over the largest", `{"model":"m","max_tokens":9007199254740994}`},
	{"a limit past any number", `{"model":"m","max_tokens":1e400}`},
	{"a limit of zero", `{"model":"m","max_tokens":0}`},
	{"a limit just over zero", `{"model":"m","max_tokens":1e-9}`},
	// The reader takes what Go's ParseFloat does, and checks no JSON here.
	{"a limit in hexadecimal", `{"model":"m","max_tokens":0x10}`},
	{"a limit in hexadecimal with an exponent", `{"model":"m","max_tokens":0x1p4}`},
	{"a limit with a plus", `{"model":"m","max_tokens":+5}`},
	{"a limit with no whole part", `{"model":"m","max_tokens":.5}`},
	{"a limit with no fraction after its point", `{"model":"m","max_tokens":5.}`},
	{"a limit with an underscore", `{"model":"m","max_tokens":1_000}`},
	{"a limit of infinity", `{"model":"m","max_tokens":Infinity}`},
	{"a limit that is not a number", `{"model":"m","max_tokens":nan}`},
	{"a limit of null", `{"model":"m","max_tokens":null}`},
	{"a model that is not UTF-8", "{\"model\":\"m\xff\"}"},
	{"a model with an escape that is not UTF-8", "{\"model\":\"m\\n\xff\"}"},
	{"half of a surrogate pair", `{"model":"m\ud800"}`},
	{"a bad escape in the model", `{"model":"m\x"}`},
	{"a bad escape in a key", `{"mode\x":1,"model":"m"}`},
}

func usages(t *testing.T) []section {
	type responseCase struct {
		Name    string `json:"name"`
		Profile string `json:"profile"`
		response
		Want *usageOut `json:"want"` // null when the response can't be read
	}
	type askCase struct {
		Name    string   `json:"name"`
		Profile string   `json:"profile"`
		Body    text     `json:"body"`
		Want    askedOut `json:"want"`
	}
	type freeCase struct {
		Profile string `json:"profile"`
		Path    string `json:"path"`
		Want    bool   `json:"want"`
	}
	type prepareCase struct {
		Name    string `json:"name"`
		Profile string `json:"profile"`
		Path    string `json:"path"`
		Inject  bool   `json:"inject_usage"`
		Body    text   `json:"body"`
		Want    text   `json:"want"`
		// Encoding is the Accept-Encoding sent on, when the app sent "gzip, br".
		Encoding string `json:"accept_encoding"`
	}

	var responses []any
	read := func(name, profile string, r response) {
		c := responseCase{Name: name, Profile: profile, response: r}
		if u := r.read(t, name, profile); u != nil {
			out := usageOf(*u)
			c.Want = &out
		}
		responses = append(responses, c)
	}
	for _, tr := range transcripts(t) {
		read("transcript "+tr.name, tr.profile, tr.response)
	}
	for _, b := range jsonBodies {
		read(b.name, b.profile, response{jsonHeader(), []text{str(b.body)}})
	}
	for _, b := range streamBodies {
		read(b.name, b.profile, response{sseHeader(), []text{str(b.body)}})
	}
	// A wanted field is held up to 64 KiB: 65,536 bytes with its braces.
	const head, tail = `{"prompt_tokens":1,"pad":"`, `"}`
	for _, c := range []struct {
		name string
		size int
	}{{"a usage of 64 KiB", 64 << 10}, {"a usage of a byte over 64 KiB", 64<<10 + 1}, {"a usage of 128 KiB", 128 << 10}} {
		read(c.name, openAI, response{jsonHeader(), []text{cat(`{"usage":`+head, rep("x", c.size-len(head)-len(tail)), tail+`,"model":"m"}`)}})
	}
	read("a long string nobody wants", openAI, response{jsonHeader(), []text{cat(`{"data":"`, rep("x", 200_000), `","model":"m","usage":{"prompt_tokens":1}}`)}})
	for _, h := range []http.Header{
		{"Content-Type": {"audio/mpeg"}}, {"Content-Type": {"text/html"}}, {}, {"Content-Type": {"application/json"}, "Content-Encoding": {"gzip"}},
		{"Content-Type": {"text/event-stream"}, "Content-Encoding": {"br"}}, {"Content-Type": {"application/json; charset=utf-8"}}, {"Content-Type": {"Application/JSON"}},
		{"Content-Type": {"application/json"}, "Content-Encoding": {"identity"}}, {"Content-Type": {"application/json"}, "Content-Encoding": {"Identity"}},
		{"Content-Type": {"application/problem+json"}}, {"Content-Type": {"application/jsonl"}}, {"Content-Type": {" application/json ; x"}},
	} {
		for _, profile := range []string{openAI, anthropic, generic} {
			read("by its headers", profile, response{h, []text{str(event)}})
		}
	}
	read("by its headers", openAI, response{http.Header{"Content-Type": {"TEXT/EVENT-STREAM"}}, []text{str("data: " + event + "\n\n")}})

	var asks []any
	for _, b := range requestBodies {
		profilesOf := []string{openAI, anthropic}
		if len(asks) == 0 {
			profilesOf = append(profilesOf, generic)
		}
		for _, profile := range profilesOf {
			asks = append(asks, askCase{b.name, profile, str(b.body), askedOf(profiles.For(profile).Ask([]byte(b.body)))})
		}
	}
	large := cat(`{"model":"m","input":"`, rep("x", 1<<20), `","max_tokens":7}`)
	asks = append(asks, askCase{"a large request", openAI, large, askedOf(profiles.For(openAI).Ask([]byte(large.s)))})

	var free []any
	for _, path := range []string{"/v1/messages/count_tokens", "/v1/messages/count_tokens/", "/v1/messages", "/v1/responses/input_tokens", "/v1/moderations", "/v1/audio/speech",
		"/v1/chat/completions", "/v1/images/generations", "/v1/moderations//", "/v1/my_moderations", "/V1/MODERATIONS", ""} {
		for _, profile := range []string{openAI, anthropic, generic} {
			free = append(free, freeCase{profile, path, profiles.For(profile).Free(path)})
		}
	}

	var prepared []any
	const chat = "/v1/chat/completions"
	prepare := func(name, profile, path, body string, inject bool) {
		h := http.Header{"Accept-Encoding": {"gzip, br"}}
		got := profiles.For(profile).Prepare(h, path, []byte(body), inject)
		prepared = append(prepared, prepareCase{name, profile, path, inject, str(body), str(string(got)), h.Get("Accept-Encoding")})
	}
	for _, c := range []struct{ name, path, body string }{
		{"added at the end, leaving the rest byte for byte", chat, `{ "model" : "m",  "stream":true }`},
		{"a stream", chat, `{"stream":true}`},
		{"chat under another base path", "/openai/v1/chat/completions", `{"stream":true}`},
		{"completions", "/v1/completions", `{"stream":true}`},
		{"a trailing slash", chat + "/", `{"stream":true}`},
		{"a key written with an escape is the same key", chat, `{"\u0073tream":true}`},
		{"null options", chat, `{"stream":true,"stream_options":null}`},
		{"another option", chat, `{"stream":true,"stream_options":{"include_obfuscation":false}}`},
		{"usage turned off", chat, `{"stream":true,"stream_options":{"include_usage":false}}`},
		{"the last of a repeated option is the one that counts", chat, `{"stream":true,"stream_options":{"include_usage":true,"include_usage":false}}`},
		{"a repeated object", chat, `{"stream":true,"stream_options":{"a":1},"stream_options":{"include_usage":false}}`},
		{"every value is kept as written", chat, `{"seed":12345678901234567890,"t":1.10,"text":"<a&b>é","stream":true,"stream_options":{}}`},
		{"fields come back in the order of their names", chat, `{"z":1,"stream":true, "stream_options": {"x": [1, {"y":2}], "a":0},"b" : {"d":1, "c":2}}`},
		{"a stream of 1", chat, `{"stream":1}`}, {"a stream of text", chat, `{"stream":"x"}`}, {"spaces about", chat, `{ "stream" : true } `},
		{"options with a list", chat, `{"stream":true,"stream_options":{"include_usage":false,"x":[1,{"y":2}]}}`},
		{"options of a number", chat, `{"stream":true,"stream_options":7}`}, {"stream given twice", chat, `{"stream":true,"stream":false}`},
		{"a large number first", chat, `{"a":12345678901234567890,"stream":true}`}, {"an empty list", chat, `[]`}, {"null", chat, `null`}, {"an open brace", chat, `{`},
		{"no stream", chat, `{"model":"m"}`}, {"stream false", chat, `{"stream":false}`}, {"stream null", chat, `{"stream":null}`},
		{"already asked", chat, `{"stream":true, "stream_options": {"include_usage":true}}`},
		{"the responses api", "/v1/responses", `{"stream":true}`}, {"embeddings", "/v1/embeddings", `{"stream":true}`},
		{"not json", chat, `stream:true`}, {"not an object", chat, `[{"stream":true}]`}, {"trailing junk", chat, `{"stream":true} x`},
		{"options that aren't an object", chat, `{"stream":true,"stream_options":"x"}`}, {"no body", chat, ``},
		{"a body that is not UTF-8", chat, "{\"a\":\"\xff\",\"stream\":true}"},
		{"a body that is not UTF-8, rewritten", chat, "{\"a\":\"\xff\",\"stream\":true,\"stream_options\":{}}"},
		{"a key that is escaped, rewritten", chat, `{"\u00e9\u0001<":1,"stream":true,"stream_options":{}}`},
	} {
		prepare(c.name, openAI, c.path, c.body, true)
	}
	for _, profile := range []string{openAI, anthropic, generic} {
		prepare("no body to ask in", profile, "/v1/x", "", false)
	}
	prepare("the preset doesn't allow it", openAI, chat, `{"stream":true}`, false)
	prepare("anthropic reports usage unasked", anthropic, "/v1/messages", `{"stream":true}`, true)
	prepare("generic reads nothing", generic, chat, `{"stream":true}`, true)

	slices.SortStableFunc(free, func(a, b any) int { return strings.Compare(a.(freeCase).Profile, b.(freeCase).Profile) })
	return []section{{"responses", responses}, {"requests", asks}, {"free_routes", free}, {"prepared", prepared}}
}
