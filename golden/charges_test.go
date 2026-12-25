package golden

import (
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/meter"
	"github.com/kiranscript/kman/internal/pricing"
	"github.com/kiranscript/kman/internal/profiles"
)

// charges run a request and its response through all of it, as the gateway does:
// read the request, reserve, read the response's usage, settle. Prices are the
// pinned table's.
func charges(t *testing.T) []section {
	type charged struct {
		Asked askedOut `json:"asked"`
		// Refused is why the request was refused, and empty when it wasn't.
		Refused  string    `json:"refused,omitzero"`
		Reserved num       `json:"reserved_micro"`
		Usage    *usageOut `json:"usage"`
		Micro    num       `json:"charged_micro"`
		Estimate bool      `json:"estimated"`
		Model    text      `json:"model"`
		Unknown  bool      `json:"unknown_cost"`
	}
	type exchange struct {
		Name       string `json:"name"`
		Profile    string `json:"profile"`
		Preset     string `json:"preset"`
		Multiplier num    `json:"multiplier_ppm"`
		Strict     bool   `json:"strict"`
		DailyCap   num    `json:"daily_cap_micro"`
		Path       string `json:"path"`
		Request    text   `json:"request"`
		Status     int    `json:"status"`
		Broken     bool   `json:"broken"`
		response
		Want charged `json:"want"`
	}
	prices := pricing.NewPrices(pinned(t))
	now := time.Date(2026, 11, 11, 12, 0, 0, 0, time.UTC)
	var out []any
	add := func(e exchange) {
		p := profiles.For(e.Profile)
		m := meter.New(meter.Options{Prices: prices})
		asked := p.Ask([]byte(e.Request.s))
		e.Want.Asked = askedOf(asked)
		res, err := m.Reserve(now, meter.Ask{KeyID: "k", Preset: e.Preset, MultiplierPPM: int64(e.Multiplier), Meters: p.Meters(), Metered: asked.Metered, Model: asked.Model,
			MaxTokens: asked.MaxTokens, ServiceTier: asked.ServiceTier, RequestBytes: int64(len(e.Request.s)), DailyCapMicro: int64(e.DailyCap), Strict: e.Strict})
		switch {
		case errors.Is(err, meter.ErrCapReached):
			e.Want.Refused = "cap reached"
		case errors.Is(err, meter.ErrUnmetered):
			e.Want.Refused = "unmetered"
		case errors.Is(err, meter.ErrUnknownPrice):
			e.Want.Refused = "unknown price"
		case err != nil:
			t.Fatalf("%s: %v", e.Name, err)
		}
		if err == nil {
			e.Want.Reserved = num(m.Spend("k", now).Day.ReservedMicro)
			var usage profiles.Usage
			if u := e.read(t, e.Name, e.Profile); u != nil {
				usage = *u
				shown := usageOf(usage)
				e.Want.Usage = &shown
			}
			c := m.Settle(now, res, meter.Outcome{Status: e.Status, Usage: usage, Broken: e.Broken, Free: p.Free(e.Path)})
			e.Want.Micro, e.Want.Estimate, e.Want.Model, e.Want.Unknown = num(c.Micro), c.Estimated, str(c.Model), c.Unknown
			if got := m.Spend("k", now).Day; got.CostMicro != c.Micro || got.ReservedMicro != 0 {
				t.Errorf("%s: charged %d and the key's spend is %+v", e.Name, c.Micro, got)
			}
		}
		out = append(out, e)
	}

	for _, tr := range transcripts(t) {
		model := "gpt-4o-mini"
		if tr.profile == anthropic {
			model = "claude-sonnet-4-5"
		}
		presets := []string{"", tr.profile}
		if tr.profile == generic {
			presets = presets[:1]
		}
		for _, preset := range presets {
			add(exchange{Name: "transcript " + tr.name, Profile: tr.profile, Preset: preset, Path: tr.path, Status: tr.status, Broken: tr.broken, response: tr.response,
				Request: str(`{"model":"` + model + `","max_tokens":77,"messages":[{"role":"user","content":"hi"}]}`)})
		}
	}
	const chat = "/v1/chat/completions"
	mini := str(`{"model":"gpt-4o-mini","max_tokens":77}`)
	for _, b := range jsonBodies {
		add(exchange{Name: b.name, Profile: b.profile, Path: chat, Request: mini, Status: 200, response: response{jsonHeader(), []text{str(b.body)}}})
	}
	for _, b := range streamBodies {
		add(exchange{Name: b.name, Profile: b.profile, Multiplier: 1_100_000, Path: chat, Request: mini, Status: 200, response: response{sseHeader(), []text{str(b.body)}}})
	}
	for _, b := range requestBodies {
		for _, strict := range []bool{false, true} {
			add(exchange{Name: b.name, Profile: openAI, Preset: "openai", Strict: strict, Path: chat, Request: str(b.body), Status: 200, response: response{jsonHeader(), []text{str(`{"usage":{"prompt_tokens":50}}`)}}})
		}
	}
	// How a request ends decides what it is charged.
	for _, status := range []int{0, 200, 201, 204, 299, 300, 400, 401, 429, 500, 502, 503, 529} {
		for _, broken := range []bool{false, true} {
			for _, b := range []struct{ name, model, body string }{
				{"usage", "gpt-4o-mini", `{"model":"gpt-4o-mini","usage":{"prompt_tokens":50,"completion_tokens":10}}`},
				{"no usage", "gpt-4o-mini", `{}`},
				{"a reported cost and an unpriced model", "zz-unpriced", `{"usage":{"prompt_tokens":1,"cost":0.000099}}`},
				{"an unpriced model", "zz-unpriced", `{"usage":{"prompt_tokens":1}}`},
			} {
				add(exchange{Name: fmt.Sprintf("status %d, %s", status, b.name), Profile: openAI, Preset: "openai", Path: chat, Request: str(`{"model":"` + b.model + `","max_tokens":77}`),
					Status: status, Broken: broken, response: response{jsonHeader(), []text{str(b.body)}}})
			}
		}
	}
	base := exchange{Profile: openAI, Preset: "openai", Path: chat, Request: mini, Status: 200, response: response{jsonHeader(), []text{str(`{"model":"gpt-4o-mini","usage":{"prompt_tokens":50,"completion_tokens":10}}`)}}}
	with := func(name string, edit func(*exchange)) {
		e := base
		e.Name = name
		edit(&e)
		add(e)
	}
	with("a free route", func(e *exchange) { e.Path, e.Chunks = "/v1/moderations", []text{str(`{}`)} })
	with("a free route that reports usage", func(e *exchange) { e.Path = "/v1/moderations" })
	with("a free route broken off", func(e *exchange) { e.Path, e.Broken = "/v1/moderations", true })
	with("the generic profile has no spend", func(e *exchange) { e.Profile = generic })
	with("the generic profile on a strict key", func(e *exchange) { e.Profile, e.Strict = generic, true })
	with("served another model", func(e *exchange) {
		e.Chunks = []text{str(`{"model":"gpt-4o","usage":{"prompt_tokens":50,"completion_tokens":10}}`)}
	})
	with("served a model nobody priced", func(e *exchange) {
		e.Chunks = []text{str(`{"model":"zz-unpriced","usage":{"prompt_tokens":50,"completion_tokens":10}}`)}
	})
	with("a tier asked for and none reported", func(e *exchange) {
		e.Request = str(`{"model":"gpt-5.4","service_tier":"priority","max_tokens":10}`)
		e.Chunks = []text{str(`{"usage":{"prompt_tokens":1001}}`)}
	})
	with("a tier asked for and another reported", func(e *exchange) {
		e.Request = str(`{"model":"gpt-5.4","service_tier":"priority","max_tokens":10}`)
		e.Chunks = []text{str(`{"service_tier":"default","usage":{"prompt_tokens":1001}}`)}
	})
	with("usage of the largest counts", func(e *exchange) {
		e.Chunks = []text{str(`{"model":"gpt-4o-mini","usage":{"prompt_tokens":9007199254740992,"completion_tokens":9007199254740992}}`)}
	})
	add(exchange{Name: "a request of 1 MiB", Profile: openAI, Preset: "openai", Multiplier: 333_333, Path: chat, Request: cat(`{"model":"gpt-5.4","input":"`, rep("x", 1<<20), `"}`), Status: 200, Broken: true,
		response: response{jsonHeader(), []text{}}})
	// A cap takes a reservation that comes to it exactly.
	reserved := out[len(out)-1].(exchange).Want.Reserved
	for _, c := range []struct {
		name string
		cap  num
	}{{"a cap of just the reservation", reserved}, {"a cap a microdollar short of it", reserved - 1}} {
		e := out[len(out)-1].(exchange)
		e.Name, e.DailyCap, e.Strict, e.Want = c.name, c.cap, true, charged{}
		add(e)
	}
	return []section{{"exchanges", out}}
}
