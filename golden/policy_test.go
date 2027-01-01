package golden

import (
	"fmt"
	"net/netip"
	"slices"
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/policy"
)

func list(n int, item func(int) string) string {
	parts := make([]string, n)
	for i := range parts {
		parts[i] = `"` + item(i) + `"`
	}
	return "[" + strings.Join(parts, ",") + "]"
}

// policyTexts are policies as someone writes them, good and bad.
func policyTexts() []text {
	var out []text
	for _, s := range []string{
		`{}`, ` { } `, "{\n}",
		``, `null`, `[]`, `"text"`, `1`, `{`, `{} {}`, `{"spend_cap": 5}`, `not json`, `{"nope":1}`,
		`{"allowed_countries":["de","US"],"allowed_cidrs":["203.0.113.0/24","198.51.100.7","2001:db8::/32"]}`,
		`{"allowed_cidrs":[],"allowed_countries":[]}`,
		`{"allowed_cidrs":["not-an-address"]}`, `{"allowed_cidrs":[""]}`, `{"allowed_cidrs":["10.0.0.5/8"]}`, `{"allowed_cidrs":["0.0.0.0/0"]}`,
		`{"allowed_cidrs":["::/0"]}`, `{"allowed_cidrs":["::ffff:10.0.0.0/104"]}`, `{"allowed_cidrs":["10.0.0.0/8","10.0.0.0/8"]}`,
		`{"allowed_cidrs":["fe80::1%eth0"]}`, `{"allowed_cidrs":["10.0.0.0/33"]}`, `{"allowed_countries":["USA"]}`, `{"allowed_countries":["U"]}`,
		`{"allowed_countries":["1A"]}`, `{"allowed_countries":[""]}`, `{"allowed_countries":["US","us"]}`, `{"allowed_countries":"US"}`,
		`{"allowed_cidrs":"10.0.0.0/8"}`, `{"allowed_countries":["é"]}`,
		`{"allowed_cidrs":["2001:DB8:0:0::/32","2001:0db8::1"]}`, `{"allowed_cidrs":["010.0.0.0/8"]}`, `{"allowed_cidrs":["10.0.0.0/08"]}`, `{"allowed_cidrs":["10.0.0.1/32","10.0.0.1"]}`,
		`{"allowed_cidrs":["::ffff:10.0.0.1"]}`, `{"allowed_cidrs":[" 10.0.0.0/8"]}`, `{"allowed_cidrs":["fe80::%eth0/64"]}`, `{"allowed_cidrs":["2001:db8::1/64"]}`, `{"allowed_cidrs":["::1:0:0:0/64","1::/16","0:0:1::/48"]}`,
		`{ "monthly_cap_micro": 50000000, "daily_cap_micro": 5000000 }`,
		`{"daily_cap_micro":0}`, `{"daily_cap_micro":-1}`, `{"monthly_cap_micro":0}`, `{"monthly_cap_micro":"5"}`, `{"daily_cap_micro":1.5}`,
		`{"daily_cap_micro":9,"monthly_cap_micro":3}`,
		`{"soft_budget_percents":[25,90],"monthly_budget_micro":40000000,"daily_budget_micro":2000000,"monthly_cap_micro":50000000}`,
		`{"monthly_budget_micro":40000000}`,
		`{"daily_budget_micro":0}`, `{"monthly_budget_micro":-5}`, `{"daily_budget_micro":3000000,"daily_cap_micro":2000000}`,
		`{"monthly_budget_micro":3000000,"monthly_cap_micro":2000000}`, `{"daily_budget_micro":3000000,"monthly_budget_micro":2000000}`,
		`{"soft_budget_percents":[]}`, `{"soft_budget_percents":[80,50]}`, `{"soft_budget_percents":[50,50]}`, `{"soft_budget_percents":[0]}`,
		`{"soft_budget_percents":[1001]}`, `{"soft_budget_percents":[1000]}`, `{"soft_budget_percents":[1,2,3,4,5,6,7,8,9,10]}`, `{"soft_budget_percents":[1,2,3,4,5,6,7,8,9,10,11]}`,
		`{"learning_period":"3d"}`, `{"learning_period":"72h"}`, `{"learning_period":"36h"}`, `{"learning_period":"1h30m"}`, `{"learning_period":"90m"}`,
		`{"learning_period":"90s"}`, `{"learning_period":"5m"}`, `{"learning_period":"0s"}`, `{"learning_period":"0"}`, `{"learning_period":"90d"}`,
		` {"learning_period": "7d" } `,
		`{"learning_period":""}`, `{"learning_period":"soon"}`, `{"learning_period":"-1h"}`, `{"learning_period":"-1d"}`, `{"learning_period":"91d"}`,
		`{"learning_period":"2200h"}`, `{"learning_period":7}`, `{"learning_period":"1.5d"}`, `{"learning_period":null}`,
		`{"detect":{"new_country":false,"new_asn":true}}`, `{"detect":{"new_client":false,"new_asn":true,"new_country":false}}`, `{"detect":{"new_asn":true}}`,
		`{"detect":{"retired_secret":false}}`,
		`{"detect":{"new_planet":false}}`, `{"detect":{"canary":false}}`, `{"detect":{"new_planet":true}}`, `{"detect":{"new_country":"no"}}`,
		`{"detect":{"new_country":null}}`, `{"detect":[]}`, `{"detect":{"":false}}`, `{"detect":{"canary":true}}`,
		`{"allowed_paths":["POST /v1/x"]}`, `{"allowed_models":["a","b*"],"rpm_limit":60}`, `{"allowed_paths":[],"allowed_models":[],"rpm_limit":0}`,
		`{"allowed_paths":["/v1/x"]}`, `{"allowed_paths":["POST /v1/../x"]}`, `{"allowed_paths":["POST /v1/a*b"]}`, `{"allowed_paths":["POST /**/x"]}`,
		`{"allowed_paths":["POST /v1/x","POST /v1/x"]}`, `{"allowed_paths":"POST /v1/x"}`, `{"allowed_models":[""]}`, `{"allowed_models":["a","a"]}`,
		`{"allowed_models":["a*b"]}`, `{"allowed_models":["*"]}`, `{"allowed_models":["a b"]}`, `{"allowed_models":["a**"]}`, `{"allowed_models":["a\u007f"]}`,
		`{"rpm_limit":-1}`, `{"rpm_limit":1000000}`, `{"rpm_limit":1000001}`, `{"rpm_limit":1.5}`, `{"rpm_limit":"5"}`, `{"rpm_limit":30}`,
		`{"allowed_models":["gpt-4o"],"rpm_limit":5}`,
		// Numbers past 2^53, and past what fits.
		`{"daily_cap_micro":9007199254740993}`, `{"daily_cap_micro":9223372036854775807,"monthly_cap_micro":9223372036854775807}`,
		`{"daily_cap_micro":9007199254740993,"monthly_cap_micro":9007199254740992}`, `{"daily_cap_micro":9223372036854775808}`, `{"daily_cap_micro":1e6}`,
		`{"daily_cap_micro":-0}`, `{"rpm_limit":60.0}`,
		// Fields given twice, and in another case, which Go's decoder takes as the same.
		`{"rpm_limit":1,"rpm_limit":2}`, `{"daily_cap_micro":0,"daily_cap_micro":7}`, `{"RPM_Limit":5}`, `{"rpm_limit":1,"RPM_LIMIT":3}`,
		`{"allowed_models":["a","b"],"allowed_models":["c"]}`, `{"detect":{"new_asn":false,"new_asn":true}}`, `{"detect":{"new_asn":false},"detect":{"new_client":false}}`,
		`{"detect":{"NEW_ASN":false}}`, `{"learning_period":"1d","learning_period":"2d"}`,
		`{"rpm_limit":null,"allowed_paths":null,"daily_cap_micro":null,"detect":null,"soft_budget_percents":null}`, `{"allowed_models":[null]}`, `{"allowed_models":[1]}`,
		`{"allowed_models":["\u006d1"]}`, `{"allowed_models":["<a>&b"]}`, `{"allowed_models":["é"]}`, `{"allowed_models":["\ud83d\ude00"]}`, `{"allowed_models":["\ud800"]}`,
		"{\"allowed_models\":[\"a\u2028b\"]}", "{\"allowed_models\":[\"a\xffb\"]}", `{"allowed_models":["a\"b\\c"]}`,
		`{"rpm_limit":5,}`, `{"rpm_limit":05}`, `{'rpm_limit':5}`, `{"rpm_limit":5} x`, "\ufeff{}", `{"rpm_limit":5}{`,
	} {
		out = append(out, str(s))
	}
	country := func(i int) string { return string([]byte{byte('A' + i/26), byte('A' + i%26)}) }
	for _, s := range []string{
		`{"allowed_cidrs":` + list(64, func(i int) string { return fmt.Sprintf("10.%d.0.0/16", i) }) + `}`,
		`{"allowed_cidrs":` + list(65, func(i int) string { return fmt.Sprintf("10.%d.0.0/16", i) }) + `}`,
		`{"allowed_countries":` + list(250, country) + `}`, `{"allowed_countries":` + list(251, country) + `}`,
		`{"allowed_paths":` + list(64, func(i int) string { return fmt.Sprintf("GET /%d", i) }) + `}`,
		`{"allowed_paths":` + list(65, func(i int) string { return fmt.Sprintf("GET /%d", i) }) + `}`,
		`{"allowed_models":` + list(256, func(i int) string { return fmt.Sprintf("m%d", i) }) + `}`,
		`{"allowed_models":` + list(257, func(i int) string { return fmt.Sprintf("m%d", i) }) + `}`,
	} {
		out = append(out, str(s))
	}
	return append(out,
		cat(`{"allowed_models":["`, rep("m", 128), `"]}`), cat(`{"allowed_models":["`, rep("m", 129), `"]}`),
		cat(`{"allowed_models":["`, rep("é", 64), `"]}`), cat(`{"allowed_models":["`, rep("é", 65), `"]}`)) // bytes, not letters
}

func policies(t *testing.T) []section {
	return []section{
		{"normalize", normalizeCases(t)}, {"compile", compileCases()}, {"periods", periodCases()}, {"path_rules", pathRuleCases()},
		{"decisions", decisionCases(t)}, {"origins", originCases(t)}, {"model_of", modelOfCases()},
	}
}

func normalizeCases(t *testing.T) []any {
	type normalized struct {
		Version    int  `json:"version"`
		Normalized text `json:"normalized"`
		Metering   bool `json:"requires_metering"`
		// Learning is null when the policy sets no learning period of its own.
		Learning *num     `json:"learning_period_ns"`
		RulesOff []string `json:"rules_off"`
	}
	type normalizeCase struct {
		Policy text `json:"policy"`
		Want   any  `json:"want"`
	}
	var out []any
	for _, raw := range policyTexts() {
		version, got, err := policy.Normalize([]byte(raw.s))
		if err != nil {
			out = append(out, normalizeCase{raw, refused(err)})
			continue
		}
		p, err := policy.Parse(string(got))
		if err != nil {
			t.Fatalf("the normalized form %s does not parse: %v", got, err)
		}
		n := normalized{Version: version, Normalized: str(string(got)), Metering: p.RequiresMetering(), RulesOff: []string{}}
		if d, ok := p.LearningPeriodOverride(); ok {
			ns := num(d)
			n.Learning = &ns
		}
		for _, rule := range policy.KeyRules {
			if !p.RuleEnabled(rule) {
				n.RulesOff = append(n.RulesOff, rule)
			}
		}
		out = append(out, normalizeCase{raw, n})
	}
	return out
}

func compileCases() []any {
	type compiled struct {
		RPM       int  `json:"rpm_limit"`
		Daily     num  `json:"daily_cap_micro"`
		Monthly   num  `json:"monthly_cap_micro"`
		Metering  bool `json:"requires_metering"`
		Model     bool `json:"needs_model"`
		Addresses bool `json:"address_locked"`
		Countries bool `json:"country_locked"`
	}
	type compileCase struct {
		Version int      `json:"version"`
		Policy  text     `json:"policy"`
		Error   *refusal `json:"refused"`
		Want    compiled `json:"want"`
	}
	var out []any
	for _, c := range []struct {
		version int
		raw     string
	}{
		{1, `{}`}, {1, `{"rpm_limit":30}`}, {1, `{"allowed_cidrs":["10.0.0.0/8"]}`}, {1, `{"allowed_countries":["US"]}`},
		{1, `{"allowed_cidrs":["10.0.0.0/8"],"allowed_countries":["US"]}`}, {1, `{"allowed_models":["gpt-4o"]}`}, {1, `{"daily_cap_micro":9007199254740993}`},
		{1, `{"monthly_cap_micro":5}`}, {1, `{"daily_budget_micro":5}`}, {1, `{"allowed_paths":["GET /x"]}`},
		{99, `{}`}, {0, `{}`}, {99, `{"allowed_cidrs":["10.0.0.0/8"]}`}, {1, `{"nope":1}`}, {1, `not json`}, {1, ``},
	} {
		p, err := policy.Compile(c.version, c.raw)
		cc := compileCase{Version: c.version, Policy: str(c.raw)}
		if err != nil {
			r := refused(err)
			cc.Error = &r
		}
		daily, monthly := p.Caps()
		cc.Want = compiled{p.RPM(), num(daily), num(monthly), p.RequiresMetering(), p.NeedsModel(), p.AddressLocked(), p.CountryLocked()}
		out = append(out, cc)
	}
	return out
}

func periodCases() []any {
	type period struct {
		NS     num    `json:"ns"`
		Format string `json:"format"`
	}
	type periodCase struct {
		Text text `json:"text"`
		Want any  `json:"want"`
	}
	var out []any
	for _, s := range []string{
		"3d", "72h", "36h", "1h30m", "90m", "90s", "5m", "0s", "0", "90d", "7d", "2200h", "-1h", "-1d", "0d", "-0", "+3d", "100000d", "100001d", "-100001d",
		"1.5h", ".5s", "1.s", "1h-1m", "1us", "1µs", "1μs", "1ns", "1ms", "1500ms", "24h0m0.5s", "48h1s", "1h0m5s", "9223372036854775807ns", "9223372036854775808ns", "2562047h47m16.854775807s",
		"", "d", "soon", "1.5d", "3D", "3 d", " 3d", "3", "3d1h", "1h 30m", "1_0h", "0x1d", "9223372036854775808d",
	} {
		d, err := policy.ParsePeriod(s)
		if err != nil {
			out = append(out, periodCase{str(s), refused(err)})
			continue
		}
		out = append(out, periodCase{str(s), period{num(d), policy.FormatPeriod(d)}})
	}
	return out
}

func pathRuleCases() []any {
	type ruleCase struct {
		Rule text `json:"rule"`
		Want any  `json:"want"` // null for a good rule
	}
	var out []any
	for _, s := range []string{
		"POST /v1/chat/completions", "GET /v1/models/*", "* /v1/files/**", "GET /", "GET /v1/ping/", "* /**", "X /é",
		"", "/v1", "post /v1", "POST v1", "POST /a/../b", "POST /a?x", "POST /a**", "POST /**/b", "POST /v1/a*b", "POST /./a", "POST /a//b", "POST //a",
		"POST /a b", "POST  /a", "POST /a%20b", "POST /a#b", `POST /a\b`, "POST /a\tb", "POST /a\x7f", "** /a", "GET", "GET ", "P0ST /a", "POST /***", "POST /a/", "POST /a/**/", "PO ST /a",
	} {
		c := ruleCase{Rule: str(s)}
		if err := policy.CheckPathRule(s); err != nil {
			c.Want = refused(err)
		}
		out = append(out, c)
	}
	return out
}

func decisionCases(t *testing.T) []any {
	type decisionCase struct {
		Name     string   `json:"name"`
		Version  int      `json:"policy_version"`
		Policy   text     `json:"policy"`
		Upstream []string `json:"upstream_paths"`
		Method   string   `json:"method"`
		Path     text     `json:"path"`
		Model    *text    `json:"model"` // null when none could be read
		Want     string   `json:"want"`
	}
	var out []any
	add := func(name string, version int, raw string, upstream []string, method, path string, model *text) {
		c, _ := policy.Compile(version, raw) // one that can't be read is a case too
		var rules *policy.Paths
		if upstream != nil {
			var err error
			if rules, err = policy.CompilePaths(upstream); err != nil {
				t.Fatal(err)
			}
		}
		f := policy.Facts{Method: method, Path: path, Upstream: rules}
		if model != nil {
			f.Model, f.HasModel = model.s, true
		}
		out = append(out, decisionCase{name, version, str(raw), upstream, method, str(path), model, policy.Evaluate(f, c).String()})
	}
	named := func(s string) *text { v := str(s); return &v }

	upstream := []string{"POST /v1/chat/completions", "GET /v1/models", "GET /v1/models/*", "* /v1/files/**", "GET /", "GET /v1/ping/"}
	for _, c := range []struct{ name, policy, method, path string }{
		{"an exact rule", `{}`, "POST", "/v1/chat/completions"},
		{"the wrong method", `{}`, "GET", "/v1/chat/completions"},
		{"a method is exact", `{}`, "post", "/v1/chat/completions"},
		{"an unlisted path", `{}`, "POST", "/v1/batches"},
		{"a longer path is not the rule's path", `{}`, "POST", "/v1/chat/completions/extra"},
		{"a shorter path is not the rule's path", `{}`, "POST", "/v1/chat"},
		{"a trailing slash is another path", `{}`, "POST", "/v1/chat/completions/"},
		{"the root", `{}`, "GET", "/"},
		{"a rule with a trailing slash", `{}`, "GET", "/v1/ping/"},
		{"and not without", `{}`, "GET", "/v1/ping"},
		{"* is one segment", `{}`, "GET", "/v1/models/gpt-4o"},
		{"* is not two segments", `{}`, "GET", "/v1/models/a/b"},
		{"* is a segment, not none", `{}`, "GET", "/v1/models/"},
		{"** is the rest", `{}`, "DELETE", "/v1/files/a/b/c"},
		{"** is one segment or more", `{}`, "PUT", "/v1/files/x"},
		{"** is not zero segments", `{}`, "PUT", "/v1/files"},
		{"** is one empty segment", `{}`, "PUT", "/v1/files/"},
		{"a * method is any method", `{}`, "PATCH", "/v1/files/x"},
		{"rules are case sensitive", `{}`, "POST", "/V1/chat/completions"},
		{"dot-dot out of an allowed path", `{}`, "GET", "/v1/files/../../admin"},
		{"dot-dot", `{}`, "GET", "/v1/files/.."},
		{"dot", `{}`, "GET", "/v1/files/."},
		{"three dots are a name", `{}`, "GET", "/v1/files/..."},
		{"an encoded dot-dot", `{}`, "GET", "/v1/files/%2e%2e/x"},
		{"a half-encoded dot-dot", `{}`, "GET", "/v1/files/.%2E/x"},
		{"a doubly encoded dot-dot is a name", `{}`, "GET", "/v1/files/%252e%252e/x"},
		{"an encoded slash", `{}`, "GET", "/v1/files/a%2Fb"},
		{"an encoded backslash", `{}`, "GET", "/v1/files/a%5cb"},
		{"a backslash", `{}`, "GET", `/v1/files/a\b`},
		{"an encoded NUL", `{}`, "GET", "/v1/files/a%00b"},
		{"an encoded delete character", `{}`, "GET", "/v1/files/a%7fb"},
		{"a broken escape", `{}`, "GET", "/v1/files/a%zz"},
		{"a cut escape", `{}`, "GET", "/v1/files/a%2"},
		{"an escape of a byte that is not UTF-8", `{}`, "GET", "/v1/files/%ff"},
		{"an escaped letter outside ASCII", `{}`, "GET", "/v1/files/%C3%A9"},
		{"an encoded space", `{}`, "GET", "/v1/files/a%20b"},
		{"a plus is a plus", `{}`, "GET", "/v1/files/a+b"},
		{"a doubled slash", `{}`, "GET", "//v1/models"},
		{"a doubled slash inside", `{}`, "GET", "/v1//models"},
		{"a doubled slash at the end", `{}`, "GET", "/v1/files//"},
		{"an encoded letter still matches", `{}`, "POST", "/v1/%63hat/completions"},
		{"a path without a root", `{}`, "GET", "v1/models"},
		{"no path at all", `{}`, "GET", ""},
		{"the star form", `{}`, "OPTIONS", "*"},
		{"more segments than most", `{}`, "GET", "/v1/files" + strings.Repeat("/a", 40)},
		{"a bad segment after many", `{}`, "GET", "/v1/files" + strings.Repeat("/a", 40) + "/.."},
		{"a key list narrows", `{"allowed_paths":["POST /v1/chat/completions"]}`, "GET", "/v1/models"},
		{"a key list keeps what it names", `{"allowed_paths":["POST /v1/chat/completions"]}`, "POST", "/v1/chat/completions"},
		{"a key list may widen", `{"allowed_paths":["POST /v1/batches"]}`, "POST", "/v1/batches"},
		{"a model allowlist keeps the key inside the upstream's list", `{"allowed_models":["gpt-4o"],"allowed_paths":["POST /v1/batches"]}`, "POST", "/v1/batches"},
		{"narrowing with a model allowlist", `{"allowed_models":["gpt-4o"],"allowed_paths":["POST /v1/chat/completions"]}`, "GET", "/v1/models"},
		{"a daily cap keeps the key inside the upstream's list", `{"daily_cap_micro":5,"allowed_paths":["POST /v1/batches"]}`, "POST", "/v1/batches"},
		{"so does a monthly cap", `{"monthly_cap_micro":5,"allowed_paths":["POST /v1/batches"]}`, "POST", "/v1/batches"},
		{"a cap and a route both lists name", `{"daily_cap_micro":5,"allowed_paths":["POST /v1/chat/completions"]}`, "POST", "/v1/chat/completions"},
		{"a soft budget does not", `{"daily_budget_micro":5,"allowed_paths":["POST /v1/batches"]}`, "POST", "/v1/batches"},
	} {
		add(c.name, 1, c.policy, upstream, c.method, c.path, named("gpt-4o"))
	}

	all := []string{"* /**"}
	for _, c := range []struct {
		name, policy string
		model        *text
	}{
		{"no allowlist allows any model", `{}`, named("anything")},
		{"no allowlist allows no model", `{}`, nil},
		{"a listed model", `{"allowed_models":["gpt-4o","gpt-4o-mini"]}`, named("gpt-4o-mini")},
		{"an unlisted model", `{"allowed_models":["gpt-4o"]}`, named("gpt-4o-mini")},
		{"models match exactly", `{"allowed_models":["gpt-4o"]}`, named("GPT-4o")},
		{"not by prefix", `{"allowed_models":["gpt-4o"]}`, named("gpt-4o-2024-08-06")},
		{"a trailing * is a prefix", `{"allowed_models":["gpt-4o*"]}`, named("gpt-4o-2024-08-06")},
		{"a prefix rule matches the bare prefix", `{"allowed_models":["gpt-4o*"]}`, named("gpt-4o")},
		{"a prefix rule is not a contains rule", `{"allowed_models":["gpt-4o*"]}`, named("x-gpt-4o")},
		{"no model on a key with an allowlist", `{"allowed_models":["gpt-4o"]}`, nil},
		{"an empty model is not a model", `{"allowed_models":["gpt-4o"]}`, named("")},
		{"an allowed model and a request limit", `{"allowed_models":["gpt-4o"],"rpm_limit":5}`, named("gpt-4o")},
	} {
		add(c.name, 1, c.policy, all, "POST", "/v1/x", c.model)
	}
	add("the path is refused before the model", 1, `{"allowed_models":["gpt-4o"]}`, []string{"POST /v1/x"}, "GET", "/nope", named("other"))
	add("an upstream with no rules allows no path", 1, `{}`, nil, "GET", "/v1/models", nil)
	add("an upstream with an empty list allows no path", 1, `{}`, []string{}, "GET", "/v1/models", nil)
	add("a key list on an upstream with no rules", 1, `{"allowed_paths":["GET /v1/models"]}`, nil, "GET", "/v1/models", nil)
	add("a policy of another version allows nothing", 99, `{}`, all, "POST", "/v1/x", named("m"))
	add("a policy with an unknown field allows nothing", 1, `{"nope":1}`, all, "POST", "/v1/x", named("m"))
	add("a policy that is not JSON allows nothing", 1, `not json`, all, "POST", "/v1/x", named("m"))
	return out
}

func originCases(t *testing.T) []any {
	type originCase struct {
		Name    string `json:"name"`
		Version int    `json:"policy_version"`
		Policy  text   `json:"policy"`
		Address string `json:"address"` // empty when kman has none
		Country string `json:"country"` // empty when no database says
		Want    string `json:"want"`
	}
	var out []any
	for _, c := range []struct {
		name          string
		version       int
		policy        string
		addr, country string
	}{
		{"no lock allows any address", 1, `{}`, "198.51.100.1", "US"},
		{"no lock allows an unknown address", 1, `{}`, "", ""},
		{"inside a network", 1, `{"allowed_cidrs":["203.0.113.0/24"]}`, "203.0.113.77", ""},
		{"outside every network", 1, `{"allowed_cidrs":["203.0.113.0/24"]}`, "203.0.114.1", ""},
		{"the second network", 1, `{"allowed_cidrs":["10.0.0.0/8","203.0.113.0/24"]}`, "203.0.113.1", ""},
		{"the network's last address", 1, `{"allowed_cidrs":["203.0.113.0/24"]}`, "203.0.113.255", ""},
		{"the network's first address", 1, `{"allowed_cidrs":["203.0.113.0/24"]}`, "203.0.113.0", ""},
		{"a prefix inside a byte", 1, `{"allowed_cidrs":["172.16.0.0/12"]}`, "172.31.255.255", ""},
		{"just past a prefix inside a byte", 1, `{"allowed_cidrs":["172.16.0.0/12"]}`, "172.32.0.0", ""},
		{"a network in the upper half", 1, `{"allowed_cidrs":["128.0.0.0/1"]}`, "255.255.255.255", ""},
		{"a single address", 1, `{"allowed_cidrs":["203.0.113.5"]}`, "203.0.113.5", ""},
		{"and not its neighbour", 1, `{"allowed_cidrs":["203.0.113.5"]}`, "203.0.113.6", ""},
		{"IPv6", 1, `{"allowed_cidrs":["2001:db8::/32"]}`, "2001:db8:1::9", ""},
		{"IPv6 outside", 1, `{"allowed_cidrs":["2001:db8::/32"]}`, "2001:db9::1", ""},
		{"IPv6 inside a long prefix", 1, `{"allowed_cidrs":["2001:db8::80/121"]}`, "2001:db8::ff", ""},
		{"IPv6 outside a long prefix", 1, `{"allowed_cidrs":["2001:db8::80/121"]}`, "2001:db8::7f", ""},
		{"IPv4 is not an IPv6 network", 1, `{"allowed_cidrs":["2001:db8::/32"]}`, "203.0.113.1", ""},
		{"an IPv4-mapped client is its IPv4 address", 1, `{"allowed_cidrs":["203.0.113.0/24"]}`, "::ffff:203.0.113.9", ""},
		{"an unknown address fails a network lock", 1, `{"allowed_cidrs":["203.0.113.0/24"]}`, "", ""},
		{"an allowed country", 1, `{"allowed_countries":["DE","US"]}`, "198.51.100.1", "US"},
		{"another country", 1, `{"allowed_countries":["DE","US"]}`, "198.51.100.1", "FR"},
		{"an unknown country fails a country lock", 1, `{"allowed_countries":["US"]}`, "198.51.100.1", ""},
		{"a country is not a prefix match", 1, `{"allowed_countries":["US"]}`, "198.51.100.1", "USA"},
		{"both locks must hold: both do", 1, `{"allowed_cidrs":["203.0.113.0/24"],"allowed_countries":["US"]}`, "203.0.113.1", "US"},
		{"the network is right and the country wrong", 1, `{"allowed_cidrs":["203.0.113.0/24"],"allowed_countries":["US"]}`, "203.0.113.1", "DE"},
		{"the country is right and the network wrong", 1, `{"allowed_cidrs":["203.0.113.0/24"],"allowed_countries":["US"]}`, "198.51.100.1", "US"},
		{"a policy that can't be read is left to the decision", 99, `{"allowed_cidrs":["10.0.0.0/8"]}`, "198.51.100.1", ""},
	} {
		p, _ := policy.Compile(c.version, c.policy)
		o := policy.Origin{Country: c.country}
		if c.addr != "" {
			var err error
			if o.Addr, err = netip.ParseAddr(c.addr); err != nil {
				t.Fatal(err)
			}
		}
		out = append(out, originCase{c.name, c.version, str(c.policy), c.addr, c.country, policy.EvaluateOrigin(o, p).String()})
	}
	return out
}

func modelOfCases() []any {
	type modelCase struct {
		Name string `json:"name"`
		Body text   `json:"body"`
		Want *text  `json:"want"` // null when no model is sure
	}
	var out []any
	add := func(name string, body text) {
		c := modelCase{Name: name, Body: body}
		if m, ok := policy.ModelOf([]byte(body.s)); ok {
			v := str(m)
			c.Want = &v
		}
		out = append(out, c)
	}
	for _, c := range slices.Concat(requestBodies, []struct{ name, body string }{
		{"plain", `{"model":"gpt-4o","messages":[]}`},
		{"after other fields", `{"messages":[{"model":"inner","role":"user"}],"model":"gpt-4o"}`},
		{"whitespace", " \n{ \"model\" :\t\"m\" }\n"},
		{"an inner model is not the model", `{"messages":[{"model":"inner"}]}`},
		{"a model inside a string is not the model", `{"text":"\"model\":\"x\"","other":1}`},
		{"an escaped key", `{"\u006dodel":"m"}`},
		{"an escaped key in another case", `{"\u004dodel":"m"}`},
		{"an escaped value", `{"model":"a\/b"}`},
		{"nested braces in strings", `{"a":"}{","model":"m"}`},
		{"an escaped quote in a string", `{"a":"\\\"","model":"m"}`},
		{"no model", `{"input":"x"}`},
		{"an empty object", `{}`},
		{"a repeated model", `{"model":"a","model":"b"}`},
		{"a repeated, identical model", `{"model":"a","model":"a"}`},
		{"a model that differs in case", `{"model":"a","Model":"b"}`},
		{"only a model in other case", `{"MODEL":"a"}`},
		{"a model that is not a string", `{"model":5}`},
		{"a null model", `{"model":null}`},
		{"an object model", `{"model":{"a":1}}`},
		{"an empty model is a model", `{"model":""}`},
		{"not an object", `["model"]`},
		{"a string", `"model"`},
		{"empty", ``},
		{"a byte order mark", "\xef\xbb\xbf" + `{"model":"m"}`},
		{"cut short", `{"model":"m"`},
		{"cut inside the model", `{"model":"m`},
		{"cut before the colon", `{"model"`},
		{"cut at the model's quote", `{"model":"`},
		{"an open list", `[`},
		{"a body that isn't JSON", `model=gpt-4o`},
		{"multipart", "--b\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\nwhisper-1\r\n--b--"},
		{"a model in a list first", `{"a":[1,{"model":"x"}],"model":"y"}`},
		{"a model that is not UTF-8", "{\"model\":\"m\xff\"}"},
		{"a field before it that is not UTF-8", "{\"a\":\"\xff\",\"model\":\"m\"}"},
		{"half of a surrogate pair", `{"model":"m\ud800"}`},
		{"a surrogate pair", `{"model":"m\ud83d\ude00"}`},
		{"a bad escape in the model", `{"model":"m\x"}`},
		{"a bad escape elsewhere", `{"a":"\x","model":"m"}`},
		{"a bad escape in a key", `{"mode\x":1,"model":"m"}`},
		{"a control character in a string", "{\"a\":\"\n\",\"model\":\"m\"}"},
		{"a trailing comma", `{"model":"m",}`},
		{"a leading comma", `{,"model":"m"}`},
		{"no comma", `{"a":1 "model":"m"}`},
		{"a second value", `{"model":"m"}{}`},
		{"a word that is no value", `{"a":nope,"model":"m"}`},
		{"a value in capitals", `{"a":Nope,"model":"m"}`},
		{"brackets that do not pair", `{"a":[}],"model":"m"}`},
	}) {
		add(c.name, str(c.body))
	}
	add("64 levels deep", cat(`{"a":`, rep("[", 64), rep("]", 64), `,"model":"m"}`))
	add("65 levels deep", cat(`{"a":`, rep("[", 65), rep("]", 65), `,"model":"m"}`))
	return out
}
