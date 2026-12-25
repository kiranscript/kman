package golden

import (
	"encoding/json"
	"fmt"
	"maps"
	"math"
	"math/rand/v2"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/pricing"
)

// sampleTable is the table of the pricing tests, with prices written as the
// provider pages state them: $2 in and $8 out for flat, and so on.
const sampleTable = `{
	"schema": 1,
	"generated_at": "2026-11-01T00:00:00Z",
	"global": {
		"flat": {"mode": "chat", "context": 8000, "max_output": 1000, "input": 2000000, "output": 8000000, "cached": 500000},
		"modal": {"mode": "chat", "max_output": 1000, "input": 4000000, "output": 24000000, "cached": 400000,
			"cache_write": 5000000, "cache_write_1h": 8000000,
			"audio_input": 32000000, "audio_output": 64000000, "audio_cached": 1000000,
			"tools": {"web_search": 10000}},
		"long": {"mode": "chat", "max_output": 128000, "input": 2500000, "output": 15000000, "cached": 250000,
			"long": [{"above": 272000, "input": 5000000, "output": 22500000, "cached": 500000}],
			"tiers": {
				"flex": {"input": 1250000, "output": 7500000, "cached": 130000,
					"long": [{"above": 272000, "input": 2500000, "output": 11250000, "cached": 250000}]},
				"priority": {"input": 5000000, "output": 30000000, "cached": 500000}
			}},
		"voice": {"mode": "realtime", "per_minute": 50000, "per_text_input": 4000},
		"embed": {"mode": "embedding", "input": 100000}
	},
	"presets": {
		"cheap": {"flat": {"mode": "chat", "max_output": 500, "input": 1000000, "output": 4000000}}
	}
}`

// edgeTable has rates that need rounding on nearly every count, and entries whose
// tiers tie. Its numbers stay under 2^53, so that any JSON reader takes them; the
// larger ones are overrides.
const edgeTable = `{
	"schema": 1,
	"generated_at": "2026-11-01T00:00:00Z",
	"global": {
		"odd": {"mode": "chat", "max_output": 777, "input": 333333, "output": 999999, "cached": 1, "cache_write": 7, "audio_input": 1000001, "audio_cached": 3, "per_minute": 70001, "per_text_input": 3, "tools": {"web_search": 1}},
		"free-cache": {"mode": "chat", "max_output": 10, "input": 1000000, "output": 1000000, "cached": 0, "cache_write": 0, "audio_input": 0},
		"dear": {"mode": "chat", "max_output": 100, "input": 9007199254740991, "output": 9007199254740991, "per_minute": 9007199254740991, "per_text_input": 9007199254740991, "tools": {"web_search": 9007199254740991}},
		"bands": {"mode": "chat", "max_output": 100, "input": 1000000, "output": 1000000, "long": [{"above": 10, "input": 2000000, "output": 1000000}, {"above": 20, "input": 500000}]},
		"tied": {"mode": "chat", "max_output": 100, "input": 1000000, "output": 1000000, "tiers": {"b": {"input": 2000000, "output": 2000000}, "a": {"input": 2000000, "output": 2000000}, "c": {"input": 1000000, "output": 1000000}}},
		"tied-with-base": {"mode": "chat", "max_output": 100, "input": 1000000, "output": 1000000, "tiers": {"a": {"input": 1000000, "output": 1000000}}},
		"crossing": {"mode": "chat", "max_output": 100, "input": 5000000, "output": 1000000, "tiers": {"a": {"input": 1000000, "output": 5000000}, "b": {"input": 3000000, "output": 3000000}}},
		"named-default": {"mode": "chat", "max_output": 100, "input": 1000000, "output": 1000000, "tiers": {"default": {"input": 9000000, "output": 9000000}}}
	}
}`

type overrideIn struct {
	UpstreamID   string `json:"upstream_id,omitzero"`
	Model        string `json:"model,omitzero"`
	MaxOutput    num    `json:"max_output,omitzero"`
	Input        num    `json:"input,omitzero"`
	Output       num    `json:"output,omitzero"`
	Cached       *num   `json:"cached,omitempty"`
	CacheWrite   *num   `json:"cache_write,omitempty"`
	CacheWrite1h *num   `json:"cache_write_1h,omitempty"`
	AudioInput   *num   `json:"audio_input,omitempty"`
	AudioOutput  *num   `json:"audio_output,omitempty"`
	AudioCached  *num   `json:"audio_cached,omitempty"`
}

func overridesOf(in []overrideIn) []pricing.Override {
	out := make([]pricing.Override, 0, len(in))
	for _, o := range in {
		out = append(out, pricing.Override{UpstreamID: o.UpstreamID, Model: o.Model, MaxOutput: int64(o.MaxOutput), Rates: pricing.Rates{
			Input: int64(o.Input), Output: int64(o.Output), Cached: (*int64)(o.Cached), CacheWrite: (*int64)(o.CacheWrite), CacheWrite1h: (*int64)(o.CacheWrite1h),
			AudioInput: (*int64)(o.AudioInput), AudioOutput: (*int64)(o.AudioOutput), AudioCached: (*int64)(o.AudioCached)}})
	}
	return out
}

type requestIn struct {
	UpstreamID   string `json:"upstream_id,omitzero"`
	Preset       string `json:"preset,omitzero"`
	Model        string `json:"model,omitzero"`
	Multiplier   num    `json:"multiplier_ppm,omitzero"`
	RequestBytes num    `json:"request_bytes,omitzero"`
	MaxTokens    num    `json:"max_tokens,omitzero"`
	Tier         string `json:"service_tier,omitzero"`
	Duration     num    `json:"duration_ns,omitzero"`
}

func (r requestIn) request() pricing.Request {
	return pricing.Request{UpstreamID: r.UpstreamID, Preset: r.Preset, Model: r.Model, MultiplierPPM: int64(r.Multiplier), RequestBytes: int64(r.RequestBytes),
		MaxTokens: int64(r.MaxTokens), ServiceTier: r.Tier, Duration: time.Duration(r.Duration)}
}

type costIn struct {
	UpstreamID     string     `json:"upstream_id,omitzero"`
	Preset         string     `json:"preset,omitzero"`
	Multiplier     num        `json:"multiplier_ppm,omitzero"`
	Model          string     `json:"model,omitzero"`
	RequestedModel string     `json:"requested_model,omitzero"`
	Tier           string     `json:"service_tier,omitzero"`
	Input          num        `json:"input_tokens,omitzero"`
	Output         num        `json:"output_tokens,omitzero"`
	Cached         num        `json:"cached_tokens,omitzero"`
	CacheWrite     num        `json:"cache_write_tokens,omitzero"`
	CacheWrite1h   num        `json:"cache_write_1h_tokens,omitzero"`
	AudioInput     num        `json:"audio_input_tokens,omitzero"`
	AudioOutput    num        `json:"audio_output_tokens,omitzero"`
	AudioCached    num        `json:"audio_cached_tokens,omitzero"`
	Duration       num        `json:"duration_ns,omitzero"`
	TextInputs     num        `json:"text_inputs,omitzero"`
	Tools          []toolsOut `json:"tools,omitzero"`
	ReportedCost   bool       `json:"reported_cost,omitzero"`
	ReportedMicro  num        `json:"reported_micro,omitzero"`
}

func (u costIn) usage() pricing.Usage {
	out := pricing.Usage{UpstreamID: u.UpstreamID, Preset: u.Preset, MultiplierPPM: int64(u.Multiplier), Model: u.Model, RequestedModel: u.RequestedModel, ServiceTier: u.Tier,
		InputTokens: int64(u.Input), OutputTokens: int64(u.Output), CachedTokens: int64(u.Cached), CacheWriteTokens: int64(u.CacheWrite), CacheWrite1hTokens: int64(u.CacheWrite1h),
		AudioInputTokens: int64(u.AudioInput), AudioOutputTokens: int64(u.AudioOutput), AudioCachedTokens: int64(u.AudioCached), Duration: time.Duration(u.Duration),
		TextInputs: int64(u.TextInputs), ReportedCost: u.ReportedCost, ReportedMicro: int64(u.ReportedMicro)}
	for _, c := range u.Tools {
		out.Tools = append(out.Tools, pricing.ToolCalls{Name: c.Name, Calls: int64(c.Calls)})
	}
	return out
}

type estimateOut struct {
	Micro  num    `json:"micro"`
	Input  num    `json:"input_tokens"`
	Output num    `json:"output_tokens"`
	Tier   string `json:"service_tier"`
}

type costOut struct {
	Micro    num    `json:"micro"`
	Model    string `json:"model"`
	Tier     string `json:"service_tier"`
	Reported bool   `json:"reported"`
}

func pinned(t *testing.T) *pricing.Table {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("data", pinnedTable))
	if err != nil {
		t.Fatal(err)
	}
	tbl, err := pricing.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	return tbl
}

// priceTable is one of the tables the cases name.
type priceTable struct {
	name, body string // body is empty for the pinned table
	overrides  []overrideIn
}

func ptr(n num) *num { return &n }

var priceTables = []priceTable{
	{"sample", sampleTable, nil},
	{"overridden", sampleTable, []overrideIn{
		{Model: "flat", MaxOutput: 2000, Input: 3000000, Output: 9000000},
		{Model: "fresh", MaxOutput: 1000, Input: 5000000, Output: 10000000},
		{UpstreamID: "up_a", Model: "flat", MaxOutput: 3000, Input: 6000000, Output: 12000000}}},
	{"one of each", sampleTable, []overrideIn{
		{UpstreamID: "up_a", Model: "only-on-a", MaxOutput: 1, Input: 7},
		{Model: "only-install", MaxOutput: 1, Input: 8}}},
	{"whole entry", sampleTable, []overrideIn{{Model: "long", MaxOutput: 1000, Input: 1000000, Output: 2000000}}},
	{"optional prices", sampleTable, []overrideIn{{Model: "new", MaxOutput: 1000, Input: 4000000, Output: 8000000, Cached: ptr(1000000)},
		{Model: "all", MaxOutput: 1000, Input: 1, Output: 2, Cached: ptr(0), CacheWrite: ptr(3000001), CacheWrite1h: ptr(5000001), AudioInput: ptr(7000001), AudioOutput: ptr(11000001), AudioCached: ptr(13000001)}}},
	{"edge", edgeTable, []overrideIn{{Model: "exact", MaxOutput: 9007199254740993, Input: 1000000, Output: 1000000},
		{Model: "dearest", MaxOutput: math.MaxInt64, Input: math.MaxInt64, Output: math.MaxInt64}}},
	{"pinned", "", nil},
}

func prices(t *testing.T) []section {
	type tableCase struct {
		Name      string          `json:"name"`
		File      string          `json:"file,omitzero"`
		Table     json.RawMessage `json:"table,omitempty"`
		Overrides []overrideIn    `json:"overrides"`
	}
	type parseCase struct {
		Name string `json:"name"`
		Text text   `json:"text"`
		Want any    `json:"want"` // null for a table that is taken
	}
	type overrideCase struct {
		Name      string       `json:"name"`
		Table     string       `json:"table"`
		Overrides []overrideIn `json:"overrides"`
		Want      any          `json:"want"`
	}
	type entry struct {
		Origin    string `json:"origin"`
		Input     num    `json:"input"`
		Output    num    `json:"output"`
		MaxOutput num    `json:"max_output"`
	}
	type resolveCase struct {
		Name       string `json:"name"`
		Table      string `json:"table"`
		UpstreamID string `json:"upstream_id"`
		Preset     string `json:"preset"`
		Model      string `json:"model"`
		Want       *entry `json:"want"`
	}
	type estimateCase struct {
		Name    string       `json:"name"`
		Table   string       `json:"table"`
		Request requestIn    `json:"request"`
		Want    *estimateOut `json:"want"`
	}
	type costCase struct {
		Name  string   `json:"name"`
		Table string   `json:"table"`
		Usage costIn   `json:"usage"`
		Want  *costOut `json:"want"`
	}
	type ageCase struct {
		Generated string `json:"generated_at"`
		Now       string `json:"now"`
		AgeNS     num    `json:"age_ns"`
		Stale     bool   `json:"stale"`
	}

	tables := map[string]*pricing.Table{}
	var tableCases []any
	for _, pt := range priceTables {
		c := tableCase{Name: pt.name, Overrides: pt.overrides}
		tbl := (*pricing.Table)(nil)
		if pt.body == "" {
			c.File, tbl = pinnedTable, pinned(t)
		} else {
			var err error
			if tbl, err = pricing.Parse([]byte(pt.body)); err != nil {
				t.Fatal(err)
			}
			c.Table = json.RawMessage(pt.body)
		}
		if pt.overrides == nil {
			c.Overrides = []overrideIn{}
		}
		tbl, err := tbl.WithOverrides(overridesOf(pt.overrides))
		if err != nil {
			t.Fatal(err)
		}
		tables[pt.name] = tbl
		tableCases = append(tableCases, c)
	}

	var parses []any
	for _, c := range []struct{ name, body string }{
		{"the sample", sampleTable}, {"nothing but its date", `{"schema": 1, "generated_at": "2026-11-01T00:00:00Z"}`},
		{"not JSON", `{`},
		{"another schema", `{"schema": 2, "generated_at": "2026-11-01T00:00:00Z"}`},
		{"no generated_at", `{"schema": 1}`},
		{"no max output", `{"schema": 1, "generated_at": "2026-11-01T00:00:00Z", "global": {"m": {"mode": "chat", "input": 1, "output": 1}}}`},
		{"a negative price", `{"schema": 1, "generated_at": "2026-11-01T00:00:00Z", "global": {"m": {"mode": "chat", "max_output": 1, "input": -1, "output": 1}}}`},
		{"a negative optional price", `{"schema": 1, "generated_at": "2026-11-01T00:00:00Z", "presets": {"p": {"m": {"mode": "chat", "max_output": 1, "cached": -1}}}}`},
		{"a negative price per minute", `{"schema": 1, "generated_at": "2026-11-01T00:00:00Z", "global": {"m": {"mode": "realtime", "per_minute": -1}}}`},
		{"a negative price per text input", `{"schema": 1, "generated_at": "2026-11-01T00:00:00Z", "global": {"m": {"mode": "realtime", "per_minute": 1, "per_text_input": -1}}}`},
		{"a negative tool fee", `{"schema": 1, "generated_at": "2026-11-01T00:00:00Z", "global": {"m": {"mode": "chat", "max_output": 1, "tools": {"web_search": -1}}}}`},
		{"bands out of order", `{"schema": 1, "generated_at": "2026-11-01T00:00:00Z", "global": {"m": {"mode": "chat", "max_output": 1, "long": [{"above": 9}, {"above": 2}]}}}`},
		{"a band in a tier out of order", `{"schema": 1, "generated_at": "2026-11-01T00:00:00Z", "global": {"m": {"mode": "chat", "max_output": 1, "tiers": {"flex": {"long": [{"above": 9}, {"above": 9}]}}}}}`},
		{"an unknown field", `{"schema": 1, "generated_at": "2026-11-01T00:00:00Z", "global": {"m": {"mode": "chat", "max_output": 1, "inptu": 1}}}`},
		{"an embedding with no max output", `{"schema": 1, "generated_at": "2026-11-01T00:00:00Z", "global": {"m": {"mode": "embedding", "input": 1}}}`},
		{"a voice model with no max output", `{"schema": 1, "generated_at": "2026-11-01T00:00:00Z", "global": {"m": {"mode": "realtime", "per_minute": 1}}}`},
	} {
		pc := parseCase{Name: c.name, Text: str(c.body)}
		if _, err := pricing.Parse([]byte(c.body)); err != nil {
			pc.Want = refused(err)
		}
		parses = append(parses, pc)
	}

	var overrides []any
	good := overrideIn{Model: "m", MaxOutput: 1, Input: 1, Output: 1}
	for _, c := range []struct {
		name string
		in   []overrideIn
	}{
		{"none", []overrideIn{}},
		{"one", []overrideIn{good}},
		{"no max output", []overrideIn{{Model: "m", Input: 1, Output: 1}}},
		{"a negative price", []overrideIn{{Model: "m", MaxOutput: 1, Input: -1}}},
		{"a negative optional price", []overrideIn{{Model: "m", MaxOutput: 1, Cached: ptr(-1)}}},
		{"no model", []overrideIn{{MaxOutput: 1, Input: 1, Output: 1}}},
		{"the same model twice", []overrideIn{good, good}},
		{"the same model on two upstreams", []overrideIn{good, {UpstreamID: "up_a", Model: "m", MaxOutput: 1}, {UpstreamID: "up_b", Model: "m", MaxOutput: 1}}},
		{"the same model twice on one upstream", []overrideIn{{UpstreamID: "up_a", Model: "m", MaxOutput: 1}, {UpstreamID: "up_a", Model: "m", MaxOutput: 1}}},
	} {
		oc := overrideCase{Name: c.name, Table: "sample", Overrides: c.in}
		if _, err := tables["sample"].WithOverrides(overridesOf(c.in)); err != nil {
			oc.Want = refused(err)
		}
		overrides = append(overrides, oc)
	}

	origins := map[pricing.Origin]string{pricing.OriginUpstreamOverride: "upstream override", pricing.OriginInstallOverride: "install override", pricing.OriginPreset: "preset", pricing.OriginGlobal: "global"}
	var resolves []any
	for _, c := range []struct{ name, table, upstream, preset, model string }{
		{"the per-upstream override beats everything", "overridden", "up_a", "cheap", "flat"},
		{"the install override beats the preset's entry", "overridden", "up_b", "cheap", "flat"},
		{"the install override beats the global entry", "overridden", "up_b", "", "flat"},
		{"another upstream's override doesn't apply", "one of each", "up_b", "", "only-on-a"},
		{"its own does", "one of each", "up_a", "", "only-on-a"},
		{"an install override prices a model the table lacks", "overridden", "up_b", "", "fresh"},
		{"an install override reaches an upstream with no id", "one of each", "", "", "only-install"},
		{"the preset's entry beats the global entry", "one of each", "up_b", "cheap", "flat"},
		{"the global entry is last", "one of each", "up_b", "cheap", "modal"},
		{"a custom upstream sees the global entry", "one of each", "up_b", "", "flat"},
		{"ids match exactly", "overridden", "up_a", "", "FLAT"},
		{"nothing knows it", "overridden", "up_a", "cheap", "nope"},
		{"a table with no overrides", "sample", "up_a", "", "flat"},
		{"a name every object has", "sample", "", "", "constructor"},
		{"a preset every object has", "sample", "", "__proto__", "toString"},
		{"a dated id", "pinned", "", "openai", "gpt-5.4-2026-03-05"}, {"an alias", "pinned", "", "openai", "gpt-5-4"},
		{"another dated id", "pinned", "", "openai", "gpt-4o-2024-05-13"}, {"an anthropic dated id", "pinned", "", "anthropic", "claude-haiku-4-5-20251001"},
		{"an id no source lists", "pinned", "", "openai", "gpt-5.4-unknown"},
	} {
		rc := resolveCase{Name: c.name, Table: c.table, UpstreamID: c.upstream, Preset: c.preset, Model: c.model}
		if e, origin, ok := tables[c.table].Resolve(c.upstream, c.preset, c.model); ok {
			rc.Want = &entry{origins[origin], num(e.Input), num(e.Output), num(e.MaxOutput)}
		}
		resolves = append(resolves, rc)
	}

	var estimates []any
	estimate := func(name, table string, r requestIn) {
		c := estimateCase{Name: name, Table: table, Request: r}
		if got, ok := tables[table].Estimate(r.request()); ok {
			c.Want = &estimateOut{num(got.Micro), num(got.InputTokens), num(got.OutputTokens), got.ServiceTier}
		}
		estimates = append(estimates, c)
	}
	const huge, most = num(1) << 62, num(math.MaxInt64)
	for _, c := range []struct {
		name, table string
		r           requestIn
	}{
		{"bytes over four at the input price, plus max output at the output price", "sample", requestIn{Model: "flat", RequestBytes: 4000}},
		{"max_tokens below the max output sets the allowance", "sample", requestIn{Model: "flat", RequestBytes: 4000, MaxTokens: 100}},
		{"max_tokens above the max output is capped at it", "sample", requestIn{Model: "flat", RequestBytes: 4000, MaxTokens: 50000}},
		{"the preset's entry wins over the global one", "sample", requestIn{Preset: "cheap", Model: "flat", RequestBytes: 4000}},
		{"a preset without the model falls back to the global entry", "sample", requestIn{Preset: "cheap", Model: "modal", MaxTokens: 1000}},
		{"a partial token of input counts as a token", "sample", requestIn{Model: "flat", RequestBytes: 1, MaxTokens: 1}},
		{"a request at the threshold stays in the base band", "sample", requestIn{Model: "long", RequestBytes: 272000 * 4, MaxTokens: 1000, Tier: "default"}},
		{"a request over the threshold is priced whole in the long-context band", "sample", requestIn{Model: "long", RequestBytes: 272001 * 4, MaxTokens: 1000, Tier: "default"}},
		{"a byte over the threshold is a token over it", "sample", requestIn{Model: "long", RequestBytes: 272000*4 + 1, MaxTokens: 1000, Tier: "default"}},
		{"a requested tier is used", "sample", requestIn{Model: "long", RequestBytes: 4000, MaxTokens: 1000, Tier: "flex"}},
		{"a requested tier has its own long-context band", "sample", requestIn{Model: "long", RequestBytes: 272001 * 4, MaxTokens: 1000, Tier: "flex"}},
		{"no tier given reserves at the highest known", "sample", requestIn{Model: "long", RequestBytes: 4000, MaxTokens: 1000}},
		{"no tier and no limit", "sample", requestIn{Model: "long", RequestBytes: 4000}},
		{"an unknown tier reserves at the highest known", "sample", requestIn{Model: "long", RequestBytes: 4000, MaxTokens: 1000, Tier: "warp"}},
		{"standard names the base schedule", "sample", requestIn{Model: "long", RequestBytes: 4000, MaxTokens: 1000, Tier: "standard"}},
		{"a tier in capitals is unknown", "sample", requestIn{Model: "long", RequestBytes: 4000, MaxTokens: 1000, Tier: "FLEX"}},
		{"a voice model reserves its duration per second", "sample", requestIn{Model: "voice", Duration: num(90 * time.Second)}},
		{"an embedding has no output allowance", "sample", requestIn{Model: "embed", RequestBytes: 4000}},
		{"a limit does not give an embedding one", "sample", requestIn{Model: "embed", RequestBytes: 4000, MaxTokens: 5}},
		{"a started token rounds up", "sample", requestIn{Model: "embed", RequestBytes: 1}},
		{"a request with no bytes", "sample", requestIn{Model: "embed"}},
		{"negative numbers count as none", "sample", requestIn{Model: "flat", RequestBytes: -9, MaxTokens: -1, Multiplier: 1_000_000}},
		{"a negative multiplier charges nothing", "sample", requestIn{Model: "flat", RequestBytes: 4000, Multiplier: -5}},
		{"2^62 bytes", "sample", requestIn{Model: "flat", RequestBytes: huge}},
		{"the most bytes there can be", "sample", requestIn{Model: "flat", RequestBytes: most}},
		{"an upstream's override", "overridden", requestIn{UpstreamID: "up_a", Preset: "cheap", Model: "flat", RequestBytes: 4000}},
		{"the multiplier applies to a global entry", "overridden", requestIn{Model: "modal", MaxTokens: 1000, Multiplier: 1_100_000}},
		{"and to an install override", "overridden", requestIn{Model: "fresh", MaxTokens: 1000, Multiplier: 1_100_000}},
		{"and not to a per-upstream override", "overridden", requestIn{UpstreamID: "up_a", Model: "flat", MaxTokens: 1000, Multiplier: 1_100_000}},
		{"and not to a per-upstream override with input", "overridden", requestIn{UpstreamID: "up_a", Preset: "cheap", Model: "flat", RequestBytes: 4000, Multiplier: 1_100_000}},
		{"a multiplier of zero means ×1", "overridden", requestIn{Model: "fresh", MaxTokens: 1000}},
		{"exactly ×1 changes nothing", "overridden", requestIn{Model: "fresh", MaxTokens: 1000, Multiplier: 1_000_000}},
		{"a discount rounds up", "overridden", requestIn{Model: "fresh", MaxTokens: 1, Multiplier: 333_333}},
		{"the multiplier applies to a preset's entry", "sample", requestIn{Preset: "cheap", Model: "flat", MaxTokens: 500, Multiplier: 1_100_000}},
		{"tiers that tie go to the first by name", "edge", requestIn{Model: "tied", RequestBytes: 40}},
		{"a tier that ties with the base is the base", "edge", requestIn{Model: "tied-with-base", RequestBytes: 40}},
		{"the highest tier depends on the request: input", "edge", requestIn{Model: "crossing", RequestBytes: 4000, MaxTokens: 1}},
		{"the highest tier depends on the request: output", "edge", requestIn{Model: "crossing", RequestBytes: 4, MaxTokens: 100}},
		{"a tier named default is never used by its name", "edge", requestIn{Model: "named-default", RequestBytes: 40, Tier: "default"}},
		{"but is the highest known", "edge", requestIn{Model: "named-default", RequestBytes: 40}},
		{"past the largest number", "edge", requestIn{Model: "dearest", RequestBytes: 40}},
		{"past 2^53 exactly", "edge", requestIn{Model: "exact", RequestBytes: 4}},
		{"past 2^53, with a multiplier", "edge", requestIn{Model: "exact", RequestBytes: 4, Multiplier: 1_000_001}},
	} {
		estimate(c.name, c.table, c.r)
	}

	var costs []any
	cost := func(name, table string, u costIn) {
		c := costCase{Name: name, Table: table, Usage: u}
		if got, ok := tables[table].Cost(u.usage()); ok {
			c.Want = &costOut{num(got.Micro), got.Model, got.ServiceTier, got.Reported}
		}
		costs = append(costs, c)
	}
	search := func(n num) []toolsOut { return []toolsOut{{"web_search", n}} }
	for _, c := range []struct {
		name, table string
		u           costIn
	}{
		{"input and output", "sample", costIn{Model: "flat", Input: 1000, Output: 500}},
		{"cached tokens bill at the cached price", "sample", costIn{Model: "flat", Cached: 1000}},
		{"cache writes with no price bill at the input price", "sample", costIn{Model: "flat", CacheWrite: 1000, CacheWrite1h: 1000}},
		{"audio with no price bills at the text price", "sample", costIn{Model: "flat", AudioInput: 1000, AudioOutput: 1000, AudioCached: 1000}},
		{"each modality has its own price", "sample", costIn{Model: "modal", Input: 1000, Output: 1000, Cached: 1000, CacheWrite: 1000, CacheWrite1h: 1000, AudioInput: 1000, AudioOutput: 1000, AudioCached: 1000}},
		{"settles by the actual input, not the estimate", "sample", costIn{Model: "long", Input: 272001, Output: 1000}},
		{"at the threshold", "sample", costIn{Model: "long", Input: 272000, Output: 1000}},
		{"every kind of input counts towards the long-context threshold", "sample", costIn{Model: "long", Input: 1, Cached: 272000}},
		{"cache writes and audio count towards it too", "sample", costIn{Model: "long", CacheWrite: 100000, CacheWrite1h: 100000, AudioInput: 72000, AudioCached: 1}},
		{"output does not", "sample", costIn{Model: "long", Input: 272000, Output: 5, AudioOutput: 5}},
		{"the reported tier is the one charged", "sample", costIn{Model: "long", Tier: "flex", Input: 1000, Output: 1000}},
		{"no reported tier charges the base schedule", "sample", costIn{Model: "long", Input: 1000, Output: 1000}},
		{"an unknown reported tier charges the highest known", "sample", costIn{Model: "long", Tier: "warp", Input: 1000, Output: 1000}},
		{"a tier with no band of its own", "sample", costIn{Model: "long", Tier: "priority", Input: 300000}},
		{"the highest known tier can be the base, in its long band", "sample", costIn{Model: "long", Tier: "warp", Input: 272001}},
		{"server-tool calls add their fee per call", "sample", costIn{Model: "modal", Tools: []toolsOut{{"web_search", 3}, {"unpriced", 9}}}},
		{"voice bills per second", "sample", costIn{Model: "voice", Duration: num(90 * time.Second)}},
		{"voice bills part of a second, rounded up", "sample", costIn{Model: "voice", Duration: num(time.Millisecond)}},
		{"voice text inputs add their fee", "sample", costIn{Model: "voice", TextInputs: 2}},
		{"the preset's entry is the one charged", "sample", costIn{Preset: "cheap", Model: "flat", Input: 1000}},
		{"the reported model wins over the requested one", "sample", costIn{Model: "flat", RequestedModel: "long", Input: 1000}},
		{"an unknown reported model falls back to the requested one", "sample", costIn{Model: "rerouted-9", RequestedModel: "flat", Input: 1000}},
		{"falls back at the highest tier", "sample", costIn{Model: "rerouted-9", RequestedModel: "long", Tier: "warp", Input: 1}},
		{"neither model is known", "sample", costIn{Model: "rerouted-9", RequestedModel: "rerouted-8", Input: 1}},
		{"a provider-reported cost is final", "sample", costIn{Model: "flat", Input: 1000, ReportedCost: true, ReportedMicro: 7}},
		{"a provider-reported cost needs no price", "sample", costIn{Model: "nowhere", Input: 1000, ReportedCost: true, ReportedMicro: 7}},
		{"a provider-reported cost of zero is final", "sample", costIn{Model: "flat", Input: 1000, ReportedCost: true}},
		{"a negative reported cost is none", "sample", costIn{Model: "flat", Input: 1000, ReportedCost: true, ReportedMicro: -7}},
		{"negative counts are none", "sample", costIn{Model: "flat", Input: -1000, Output: 5, Cached: -3, Duration: -5, TextInputs: -1, Tools: search(-2)}},
		{"negative counts don't lower the band", "sample", costIn{Model: "long", Input: 272001, Cached: -5}},
		{"2^62 tokens", "sample", costIn{Model: "flat", Input: huge, Output: huge}},
		{"an install override", "overridden", costIn{UpstreamID: "up_b", Model: "fresh", Input: 1000, Output: 1000}},
		{"an override replaces the whole entry", "whole entry", costIn{Model: "long", Tier: "priority", Input: 300000, Output: 1000}},
		{"an override's optional prices fall back like the table's", "optional prices", costIn{Model: "new", Cached: 1000, CacheWrite: 1000}},
		{"an override with every price", "optional prices", costIn{Model: "all", Input: 1000, Output: 1000, Cached: 1000, CacheWrite: 1000, CacheWrite1h: 1000, AudioInput: 1000, AudioOutput: 1000, AudioCached: 1000}},
		{"a built-in price is multiplied", "overridden", costIn{Model: "modal", Output: 1000, Multiplier: 1_500_000}},
		{"an install override is multiplied", "overridden", costIn{Model: "fresh", Output: 1000, Multiplier: 1_500_000}},
		{"both of its rates are", "overridden", costIn{UpstreamID: "up_b", Model: "fresh", Input: 1, Output: 1, Multiplier: 1_100_000}},
		{"a per-upstream override isn't", "overridden", costIn{UpstreamID: "up_a", Model: "flat", Output: 1000, Multiplier: 1_500_000}},
		{"a provider-reported cost isn't", "overridden", costIn{Model: "modal", Output: 1000, Multiplier: 1_500_000, ReportedCost: true, ReportedMicro: 777}},
		{"voice minutes are prices too", "overridden", costIn{Model: "voice", Duration: num(time.Minute), Multiplier: 1_500_000}},
		{"tool fees are prices too", "overridden", costIn{Model: "modal", Tools: search(1), Multiplier: 1_500_000}},
		{"a multiplier at the top does not wrap", "overridden", costIn{Model: "fresh", Output: most, Multiplier: 100_000_000}},

		{"every part rounds up by itself", "edge", costIn{Model: "odd", Input: 1, Output: 1, Cached: 1, CacheWrite: 1, CacheWrite1h: 1, AudioInput: 1, AudioOutput: 1, AudioCached: 1, Duration: 1, TextInputs: 1, Tools: search(1)}},
		{"a whole number of microdollars is not rounded", "edge", costIn{Model: "odd", Input: 1_000_000, Output: 1_000_000}},
		{"one token over a whole number", "edge", costIn{Model: "odd", Input: 1_000_001}},
		{"a price of zero is not a missing price", "edge", costIn{Model: "free-cache", Cached: 1000, CacheWrite: 1000, CacheWrite1h: 1000, AudioInput: 1000, AudioCached: 1000}},
		{"a zero audio price is not missing for output", "edge", costIn{Model: "free-cache", AudioOutput: 1000}},
		{"past 2^53", "edge", costIn{Model: "exact", Input: 9007199254740993}},
		{"a product past 2^64 that divides back", "edge", costIn{Model: "exact", Input: most}},
		{"one below the largest sum", "edge", costIn{Model: "exact", Input: most - 1, Output: 1}},
		{"a sum past the largest number", "edge", costIn{Model: "exact", Input: most, Output: 1}},
		{"a product just past the largest number", "edge", costIn{Model: "dearest", Input: 1_000_001}},
		{"a product at the largest number", "edge", costIn{Model: "dearest", Input: 1_000_000}},
		{"a product below the largest number", "edge", costIn{Model: "dearest", Input: 999_999}},
		{"the largest number squared", "edge", costIn{Model: "dearest", Input: most, Output: most}},
		{"the largest duration", "edge", costIn{Model: "dear", Duration: most}},
		{"the largest number of calls", "edge", costIn{Model: "dear", Tools: search(most)}},
		{"the first band", "edge", costIn{Model: "bands", Input: 10}}, {"the second band", "edge", costIn{Model: "bands", Input: 11}},
		{"the second band's end", "edge", costIn{Model: "bands", Input: 20}}, {"the third band, with an output price of zero", "edge", costIn{Model: "bands", Input: 21, Output: 9}},
		{"a band chosen by a sum past the largest number", "edge", costIn{Model: "bands", Input: most, Cached: most}},
		{"tiers that tie go to the first by name", "edge", costIn{Model: "tied", Tier: "x", Input: 10}},
		{"tiers that charge nothing alike are the base", "edge", costIn{Model: "tied", Tier: "x"}},
		{"a tier that ties with the base is the base", "edge", costIn{Model: "tied-with-base", Tier: "x", Input: 10}},
		{"the highest tier depends on the usage: input", "edge", costIn{Model: "crossing", Tier: "x", Input: 10, Output: 1}},
		{"the highest tier depends on the usage: output", "edge", costIn{Model: "crossing", Tier: "x", Input: 1, Output: 10}},
		{"the highest tier depends on the usage: the middle one never wins alone", "edge", costIn{Model: "crossing", Tier: "x", Input: 10, Output: 10}},
		{"a tier named default is never used by its name", "edge", costIn{Model: "named-default", Tier: "default", Input: 10}},
		{"nor by standard", "edge", costIn{Model: "named-default", Tier: "standard", Input: 10}},
		{"but is the highest known", "edge", costIn{Model: "named-default", Tier: "x", Input: 10}},
		{"the smallest multiplier", "edge", costIn{Model: "exact", Input: 1, Multiplier: 1}},
	} {
		cost(c.name, c.table, c.u)
	}
	for _, model := range []string{"flat-2026-01-01", "FLAT", "fla", "flat ", "openai/flat", ""} {
		estimate("ids match exactly", "sample", requestIn{Model: model, RequestBytes: 100})
		cost("ids match exactly", "sample", costIn{Model: model, Input: 100})
	}
	for _, c := range []struct {
		name, preset, model string
		u                   costIn
	}{
		{"input and output", "openai", "gpt-5.4", costIn{Input: 1000, Output: 1000}},
		{"cached", "openai", "gpt-5.4", costIn{Cached: 1000}},
		{"at 272K stays in the base band", "openai", "gpt-5.4", costIn{Input: 272000}},
		{"over 272K", "openai", "gpt-5.4", costIn{Input: 272001, Output: 1000}},
		{"a dated id has its own price", "openai", "gpt-4o-2024-05-13", costIn{Input: 1000, Output: 1000}},
		{"and the id without a date", "openai", "gpt-4o", costIn{Input: 1000, Output: 1000}},
		{"text and audio", "openai", "gpt-realtime-2.1", costIn{Input: 1000, Output: 1000, AudioInput: 1000, AudioOutput: 1000}},
		{"per minute, billed per second", "openai", "gpt-live-1", costIn{Duration: num(90 * time.Second)}},
		{"input and output", "anthropic", "claude-opus-5-5", costIn{Input: 1000, Output: 1000}},
		{"a cache hit and two kinds of write", "anthropic", "claude-opus-5-5", costIn{Cached: 1000, CacheWrite: 1000, CacheWrite1h: 1000}},
		{"fast", "anthropic", "claude-opus-5-5", costIn{Tier: "fast", Input: 1000, Output: 1000}},
		{"web searches", "anthropic", "claude-opus-5-5", costIn{Tools: search(3)}},
		{"over 100K", "anthropic", "claude-haiku-5-5", costIn{Input: 100001, Output: 1000}},
		{"over 200K", "gemini", "gemini-2.5-pro", costIn{Input: 200001, Output: 1000}},
		{"input and output", "deepseek", "deepseek-v4-pro", costIn{Input: 1000, Output: 1000}},
		{"a cache hit", "deepseek", "deepseek-v4-pro", costIn{Cached: 1000}},
		{"at 200K", "xai", "grok-4.7", costIn{Input: 200000, Output: 1000}},
		{"a minute and a text input", "xai", "grok-voice-3.0", costIn{Duration: num(time.Minute), TextInputs: 1}},
		{"input and output", "groq", "openai/gpt-oss-120b", costIn{Input: 1000, Output: 1000}},
		{"input and output", "fireworks", "accounts/fireworks/models/kimi-k3", costIn{Input: 1000, Output: 1000}},
	} {
		c.u.Preset, c.u.Model = c.preset, c.model
		cost(c.preset+" "+c.model+": "+c.name, "pinned", c.u)
	}
	// Usages of every size, up to the largest numbers, that nobody picked.
	rng := rand.New(rand.NewPCG(304, 1))
	size := func() num {
		if rng.IntN(3) == 0 {
			return 0
		}
		return num(rng.Int64() >> rng.IntN(63))
	}
	for i := range 200 {
		models := []string{"odd", "free-cache", "dear", "dearest", "exact", "bands", "tied", "crossing"}
		u := costIn{Model: models[rng.IntN(len(models))], Tier: []string{"", "a", "b", "x"}[rng.IntN(4)], Multiplier: num(rng.IntN(3_000_000)), Input: size(), Output: size(), Cached: size(),
			CacheWrite: size(), CacheWrite1h: size(), AudioInput: size(), AudioOutput: size(), AudioCached: size(), Duration: size(), TextInputs: size()}
		if calls := size(); calls > 0 {
			u.Tools = search(calls)
		}
		cost(fmt.Sprintf("random %d", i+1), "edge", u)
		estimate(fmt.Sprintf("random %d", i+1), "edge", requestIn{Model: u.Model, Tier: u.Tier, Multiplier: u.Multiplier, RequestBytes: size(), MaxTokens: size(), Duration: size()})
	}

	var ages []any
	for _, c := range []struct{ generated, now string }{
		{"2026-11-01T00:00:00Z", "2026-11-04T00:00:00Z"}, {"2026-11-01T00:00:00Z", "2026-12-31T00:00:00Z"}, {"2026-11-01T00:00:00Z", "2026-12-31T00:00:01Z"},
		{"2026-11-01T00:00:00Z", "2026-10-31T00:00:00Z"}, {"2001-01-01T00:00:00Z", "2026-11-06T00:00:00Z"}, {"2026-11-01T00:00:00Z", "2026-11-06T00:00:00Z"},
	} {
		generated, err := time.Parse(time.RFC3339, c.generated)
		if err != nil {
			t.Fatal(err)
		}
		now, err := time.Parse(time.RFC3339, c.now)
		if err != nil {
			t.Fatal(err)
		}
		tbl, err := pricing.New(pricing.Data{Schema: pricing.Schema, GeneratedAt: generated})
		if err != nil {
			t.Fatal(err)
		}
		ages = append(ages, ageCase{c.generated, c.now, num(tbl.Age(now)), tbl.Stale(now)})
	}

	return []section{{"tables", tableCases}, {"parse", parses}, {"override_sets", overrides}, {"resolve", resolves}, {"estimates", estimates}, {"costs", costs}, {"ages", ages}}
}

// priceRows charges and estimates every row of the pinned table on every tier it
// has, at sizes that need rounding and cross its bands.
func priceRows(t *testing.T) []section {
	type charged struct {
		Tier     string `json:"service_tier"`
		Estimate num    `json:"estimate_micro"`
		Cost     num    `json:"cost_micro"`
		// As is the tier charged, which differs from Tier when the table doesn't know it.
		As string `json:"charged_as"`
	}
	type rowCase struct {
		Preset  string    `json:"preset"`
		Model   string    `json:"model"`
		Request requestIn `json:"request"`
		Usage   costIn    `json:"usage"`
		Tiers   []charged `json:"tiers"`
	}
	tbl := pinned(t)
	var rows []any
	add := func(row pricing.Listed, r requestIn, u costIn) {
		tiers := []string{"", "unknown-tier"}
		for name := range row.Entry.Tiers {
			tiers = append(tiers, name)
		}
		slices.Sort(tiers)
		c := rowCase{Preset: row.Preset, Model: row.Model, Request: r, Usage: u}
		for _, tier := range tiers {
			r, u := r, u
			r.Preset, r.Model, r.Tier = row.Preset, row.Model, tier
			u.Preset, u.Model, u.Tier = row.Preset, row.Model, tier
			est, ok := tbl.Estimate(r.request())
			cost, ok2 := tbl.Cost(u.usage())
			if !ok || !ok2 {
				t.Fatalf("%s/%s is not in the table", row.Preset, row.Model)
			}
			c.Tiers = append(c.Tiers, charged{tier, num(est.Micro), num(cost.Micro), cost.ServiceTier})
		}
		rows = append(rows, c)
	}
	n := num(0)
	for row := range tbl.All() {
		n++
		u := costIn{Input: 1 + n*7919%300000, Output: n * 37 % 70000, Cached: n * 104729 % 90000, CacheWrite: n * 31 % 5000, CacheWrite1h: n * 13 % 700,
			AudioInput: n * 17 % 900, AudioOutput: n % 300, AudioCached: n % 7, Multiplier: []num{0, 1_000_000, 1_100_000}[n%3], TextInputs: n % 2}
		if row.Entry.PerMinute > 0 {
			u.Duration = n * 1_234_567_891 % (600 * 1_000_000_000)
		}
		for _, tool := range slices.Sorted(maps.Keys(row.Entry.ToolFees)) {
			u.Tools = append(u.Tools, toolsOut{tool, 1 + n%4})
		}
		add(row, requestIn{RequestBytes: n * 7919 * 4 % 1_500_000, MaxTokens: n * 13 % 200000, Multiplier: u.Multiplier, Duration: u.Duration}, u)
		// Each side of each of the base schedule's thresholds.
		for _, band := range row.Entry.Long {
			for past := range num(2) {
				at := num(band.Above) + past
				add(row, requestIn{RequestBytes: at * 4, MaxTokens: 7}, costIn{Input: at, Output: 7})
			}
		}
	}
	return []section{{"rows", rows}}
}
