// Command goldengen records what Go's usage reader, price table and meter make
// of provider responses, for the Node spike to match (#299). Throwaway.
package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"github.com/kiranscript/kman/internal/meter"
	"github.com/kiranscript/kman/internal/pricing"
	"github.com/kiranscript/kman/internal/profiles"
)

type Case struct {
	Name    string      `json:"name"`
	Profile string      `json:"profile"`
	Preset  string      `json:"preset"`
	PPM     int64       `json:"ppm"`
	Path    string      `json:"path"`
	Request string      `json:"request"`
	Status  int         `json:"status"`
	Broken  bool        `json:"broken"`
	Headers http.Header `json:"headers"`
	Chunks  []string    `json:"chunks"`

	Asked    profiles.Asked `json:"asked"`
	Usage    profiles.Usage `json:"usage"`
	Refused  string         `json:"refused"`
	Reserved string         `json:"reserved"` // int64 as text
	Micro    string         `json:"micro"`
	Est      bool           `json:"estimated"`
	Unknown  bool           `json:"unknown"`
}

func main() {
	var out []Case
	add := func(c Case) {
		run(&c)
		out = append(out, c)
	}
	files, _ := filepath.Glob("e2e/testdata/transcripts/*.json")
	for _, f := range files {
		raw, err := os.ReadFile(f)
		check(err)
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
		check(json.Unmarshal(raw, &tr))
		if tr.Profile == "" {
			continue
		}
		for i, ex := range tr.Exchanges {
			for _, preset := range []string{"", tr.Profile} {
				model := "gpt-4o-mini"
				if tr.Profile == "anthropic" {
					model = "claude-sonnet-4-5"
				}
				add(Case{Name: fmt.Sprintf("%s/%d/%s", filepath.Base(f), i, preset), Profile: tr.Profile, Preset: preset, Path: ex.Request.Path,
					Request: `{"model":"` + model + `","max_tokens":77,"messages":[{"role":"user","content":"hi"}]}`,
					Status:  ex.Response.Status, Broken: ex.Response.Abort, Headers: ex.Response.Headers, Chunks: ex.Response.Chunks})
			}
		}
	}
	js := http.Header{"Content-Type": {"application/json"}}
	sse := http.Header{"Content-Type": {"text/event-stream; charset=utf-8"}}
	// Every price in the table, at sizes that cross long-context bands and need rounding.
	n := int64(0)
	for row := range pricing.Builtin().All() {
		tiers := []string{"", "unknown-tier"}
		for name := range row.Entry.Tiers {
			tiers = append(tiers, name)
		}
		for _, tier := range tiers {
			n++
			in, cached, wrote, aud := 1+n*7919%300000, n*104729%90000, n*31%5000, n*17%900
			m, _ := json.Marshal(row.Model)
			t, _ := json.Marshal(tier)
			req := fmt.Sprintf(`{"model":%s,"service_tier":%s,"max_completion_tokens":%d,"x":"é\"model\""}`, m, t, n*13%200000)
			add(Case{Name: fmt.Sprintf("table/openai/%s/%s/%s", row.Preset, row.Model, tier), Profile: "openai", Preset: row.Preset, PPM: []int64{0, 1_000_000, 1_100_000}[n%3], Path: "/v1/chat/completions",
				Request: req, Status: 200, Headers: js,
				Chunks: []string{fmt.Sprintf(`{"model":%s,"service_tier":%s,"output":[{"type":"web_search_call"},{"type":"file_search_call"}],"usage":{"prompt_tokens":%d,"completion_tokens":%d,"prompt_tokens_details":{"cached_tokens":%d,"audio_tokens":%d},"completion_tokens_details":{"audio_tokens":%d}}}`,
					m, t, in+cached+aud, n*37%70000, cached, aud, n%300)}})
			add(Case{Name: fmt.Sprintf("table/anthropic/%s/%s/%s", row.Preset, row.Model, tier), Profile: "anthropic", Preset: row.Preset, Path: "/v1/messages",
				Request: req, Status: 200, Headers: sse,
				Chunks: []string{
					fmt.Sprintf("event: message_start\r\ndata: {\"type\":\"message_start\",\"message\":{\"model\":%s,\"usage\":{\"input_tokens\":%d,\"cache_read_input_tokens\":%d,\"cache_creation_input_tokens\":%d,\"cache_creation\":{\"ephemeral_1h_input_tokens\":%d},\"output_tokens\":1}}}\r\n\r\n", m, in, cached, wrote, wrote/3),
					fmt.Sprintf("data: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":%d,\"server_tool_use\":{\"web_search_requests\":%d}}}\n\n", n*37%70000, n%4)}})
		}
	}
	odd := map[string]string{
		"exact dollars":     `{"model":"openai/gpt-4o","usage":{"prompt_tokens":10,"completion_tokens":2,"cost":0.0038}}`,
		"sliver":            `{"usage":{"prompt_tokens":1,"cost":1.5e-7}}`,
		"zero cost":         `{"model":"free","usage":{"prompt_tokens":10,"cost":0}}`,
		"tiny exponent":     `{"usage":{"cost":1e-999999}}`,
		"big cost":          `{"usage":{"cost":999999999.9999999}}`,
		"over big cost":     `{"usage":{"cost":1e10}}`,
		"ticks":             `{"model":"grok-4","usage":{"prompt_tokens":10,"cost_in_usd_ticks":37756000}}`,
		"cost object":       `{"model":"sonar","usage":{"prompt_tokens":10,"cost":{"total_cost":0.01}}}`,
		"mistyped":          `{"model":"gpt-4o-mini","service_tier":7,"usage":{"prompt_tokens":10,"completion_tokens":"many","prompt_tokens_details":"none","total_tokens":-1}}`,
		"floats":            `{"usage":{"prompt_tokens":12.2,"completion_tokens":-4,"prompt_cache_hit_tokens":1e400}}`,
		"max count":         `{"usage":{"prompt_tokens":9007199254740992,"completion_tokens":9007199254740992}}`,
		"over max count":    `{"usage":{"prompt_tokens":9007199254740994,"completion_tokens":1}}`,
		"null usage":        `{"model":"m","usage":null}`,
		"in text":           `{"model":"gpt-4o-mini","choices":[{"message":{"content":"\"usage\":{\"prompt_tokens\":999},\"model\":\"fake\""}}],"usage":{"prompt_tokens":1}}`,
		"nested":            `{"model":"gpt-4o-mini","metadata":{"model":"fake","usage":{"prompt_tokens":999}},"usage":{"prompt_tokens":1}}`,
		"escape":            `{"model":"gpt-4o-mini","note":"\\\"usage\\\":{\"","usage":{"prompt_tokens":1}}`,
		"escaped model":     `{"model":"gpt\u002d4o-mini","usage":{"prompt_tokens":1000}}`,
		"twice":             `{"model":"a","model":"gpt-4o-mini","usage":{"prompt_tokens":5,"completion_tokens":3},"usage":{"prompt_tokens":6}}`,
		"cached over total": `{"usage":{"prompt_tokens":5,"prompt_tokens_details":{"cached_tokens":9}}}`,
		"cut short":         `{"model":"gpt-4o-mini","usage":{"prompt_tokens":5`,
		"bad usage":         `{"model":"gpt-4o-mini","usage":{"prompt_tokens":5,}}`,
		"not json":          `[1,2]`,
		"no usage":          `{"model":"gpt-4o-mini"}`,
	}
	for name, body := range odd {
		for _, status := range []int{200, 500} {
			for _, broken := range []bool{false, true} {
				add(Case{Name: fmt.Sprintf("odd/%s/%d/%v", name, status, broken), Profile: "openai", Path: "/v1/chat/completions",
					Request: `{"model":"gpt-4o-mini"}`, Status: status, Broken: broken, Headers: js, Chunks: []string{body}})
			}
		}
	}
	for name, body := range map[string]string{
		"no model": `{}`, "list": `[{"model":"gpt-4o-mini"}]`, "number": `{"model":5}`, "text": `nope`, "unpriced": `{"model":"zz-none"}`,
		"last wins": `{"model":"zz","model":"gpt-4o-mini"}`, "largest limit": `{"model":"gpt-4o-mini","max_tokens":5,"max_completion_tokens":9.5,"max_output_tokens":-1}`,
		"fast": `{"model":"claude-opus-4-6","speed":"fast"}`, "escaped key": `{"\u006dodel":"gpt-4o-mini"}`, "nested": `{"a":{"model":"x"},"model":"gpt-4o-mini"}`,
	} {
		add(Case{Name: "ask/" + name, Profile: "openai", Path: "/v1/chat/completions", Request: body, Status: 200, Headers: js, Chunks: []string{`{}`}})
	}
	for name, body := range map[string]string{
		"cached audio": `{"model":"gpt-4o-audio-preview","usage":{"prompt_tokens":1000,"completion_tokens":11,"prompt_tokens_details":{"cached_tokens":300,"audio_tokens":200,"cached_tokens_details":{"text_tokens":250,"audio_tokens":50}}}}`,
		"input details": `{"model":"gpt-4o-mini","usage":{"input_tokens":1000,"output_tokens":11,"input_tokens_details":{"cached_tokens":300,"audio_tokens":200,"cached_tokens_details":{"audio_tokens":50}},"output_tokens_details":{"audio_tokens":4}}}`,
	} {
		add(Case{Name: "audio/" + name, Profile: "openai", Path: "/v1/chat/completions", Request: `{"model":"gpt-4o-mini"}`, Status: 200, Headers: js, Chunks: []string{body}})
	}
	for name, body := range map[string]string{
		"cr only":       "data: [DONE]\r\rdata: {\"model\":\"gpt-4o-mini\",\"usage\":{\"prompt_tokens\":9}}\r\r",
		"lf only":       "data: [DONE]\n\ndata: {\"model\":\"gpt-4o-mini\",\"usage\":{\"prompt_tokens\":9}}\n\n",
		"no space":      "data:{\"model\":\"gpt-4o-mini\",\"usage\":{\"prompt_tokens\":9}}\n\n",
		"over lines":    "id: 1\ndata: {\"model\":\"gpt-4o-mini\",\ndata: \"usage\":{\"prompt_tokens\":9}}\n\n",
		"cut then next": "data: {\"model\":\"gpt-4o\n\ndata: {\"model\":\"gpt-4o-mini\",\"usage\":{\"prompt_tokens\":9}}\n\n",
		"other field":   ": note\ndatas: {\"usage\":{\"prompt_tokens\":99}}\ndat: x\ndata\ndata: {\"usage\":{\"prompt_tokens\":9}}\n\n",
		"unended":       "data: {\"model\":\"gpt-4o-mini\",\"usage\":{\"prompt_tokens\":9}}",
	} {
		add(Case{Name: "sse/" + name, Profile: "openai", Path: "/v1/chat/completions", Request: `{"model":"gpt-4o-mini"}`, Status: 200, Headers: sse, Chunks: []string{body}})
	}
	for row := range pricing.Builtin().All() {
		for _, band := range row.Entry.Long {
			for d := int64(0); d < 2; d++ {
				m, _ := json.Marshal(row.Model)
				add(Case{Name: fmt.Sprintf("band/%s/%s/%d+%d", row.Preset, row.Model, band.Above, d), Profile: "openai", Preset: row.Preset, Path: "/v1/chat/completions",
					Request: fmt.Sprintf(`{"model":%s}`, m), Status: 200, Headers: js, Chunks: []string{fmt.Sprintf(`{"usage":{"prompt_tokens":%d,"completion_tokens":7}}`, band.Above+d)}})
			}
		}
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetEscapeHTML(false)
	check(enc.Encode(out))
	fmt.Fprintln(os.Stderr, len(out), "cases")
}

func run(c *Case) {
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	m := meter.New(meter.Options{Prices: pricing.NewPrices(pricing.Builtin())})
	p := profiles.For(c.Profile)
	c.Asked = p.Ask([]byte(c.Request))
	res, err := m.Reserve(now, meter.Ask{KeyID: "k", Preset: c.Preset, MultiplierPPM: c.PPM, Meters: true, Metered: c.Asked.Metered,
		Model: c.Asked.Model, MaxTokens: c.Asked.MaxTokens, ServiceTier: c.Asked.ServiceTier, RequestBytes: int64(len(c.Request))})
	if err != nil {
		c.Refused = err.Error()
	}
	c.Reserved = fmt.Sprint(m.Spend("k", now).Day.ReservedMicro)
	if r := p.UsageReader(c.Headers); r != nil {
		for _, ch := range c.Chunks {
			r.Feed([]byte(ch))
		}
		c.Usage = r.Usage()
	}
	ch := m.Settle(now, res, meter.Outcome{Status: c.Status, Usage: c.Usage, Broken: c.Broken, Free: p.Free(c.Path)})
	c.Micro, c.Est, c.Unknown = fmt.Sprint(ch.Micro), ch.Estimated, ch.Unknown
}

func check(err error) {
	if err != nil {
		panic(err)
	}
}
