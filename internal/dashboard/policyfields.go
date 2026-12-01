package dashboard

// The settings of a key's policy that its form edits: what each field holds, how
// it is read back, and what it says in words. A setting with no field here is
// kept as it is stored.

import (
	"bytes"
	"encoding/json"
	"errors"
	"math"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"unicode"
)

// A policyField is one setting of the form.
type policyField struct {
	name  string // of the form's field
	key   string // in the policy's JSON
	label string
	// help says what the setting limits, and what an app sees when it does.
	help   []string
	lines  int  // of a textarea; 0 is a single line
	digits bool // a number, which a phone shows its digits for
	// text is what the field holds for a policy.
	text func(keyPolicy) string
	// read reads what is typed: the setting's value, nil to leave it out. stored
	// is the policy being edited.
	read func(typed string, stored keyPolicy) (any, error)
	// say words the setting.
	say func(keyPolicy) string
}

// A policyGroup is the fields about one thing a key is held to.
type policyGroup struct {
	title  string
	intro  string
	fields []policyField
}

var policyGroups = []policyGroup{
	{title: "Spend",
		intro: "A spend cap refuses requests. A soft budget only warns. A key with a cap may send only requests kman can price: " +
			"any other, such as GET /v1/models, is refused with 403 unmetered_request, and a model kman has no price for with 403 unknown_model_price.",
		fields: []policyField{
			moneyField("daily_cap", "daily_cap_micro", "Daily cap", func(p keyPolicy) int64 { return p.DailyCapMicro },
				"The most the key may spend in a day, in dollars. A request that would pass it is refused: the app gets 403 spend_cap_reached.", "No cap"),
			moneyField("monthly_cap", "monthly_cap_micro", "Monthly cap", func(p keyPolicy) int64 { return p.MonthlyCapMicro },
				"The most for a month, at least the daily cap. A request past it is refused: 403 spend_cap_reached.", "No cap"),
			moneyField("daily_budget", "daily_budget_micro", "Daily soft budget", func(p keyPolicy) int64 { return p.DailyBudgetMicro },
				"Your alert channels are warned as a day’s spend nears it. Nothing is refused, and the app sees nothing.", "None"),
			moneyField("monthly_budget", "monthly_budget_micro", "Monthly soft budget", func(p keyPolicy) int64 { return p.MonthlyBudgetMicro },
				"The same for a month. Nothing is refused, and the app sees nothing.", "None"),
			{name: "percents", key: "soft_budget_percents", label: "Warn at",
				help: []string{"Percentages of a cap or soft budget that raise a warning, such as 50, 80, 100. Empty uses the install’s. The app sees nothing."},
				text: func(p keyPolicy) string { return joinNumbers(p.SoftBudgetPercents) },
				read: readPercents,
				say: func(p keyPolicy) string {
					if len(p.SoftBudgetPercents) == 0 {
						return "The install’s"
					}
					return percentList(p.SoftBudgetPercents)
				}},
		}},
	{title: "Where it may be used from",
		intro: "An address lock. A request from anywhere else is refused before it is read: the app gets 403 address_not_allowed. " +
			"With networks and countries both, a request must match both. With neither, whoever has the key can use it from anywhere.",
		fields: []policyField{
			listField(listSpec{name: "cidrs", key: "allowed_cidrs", label: "Allowed networks", lines: 3, none: "Any address", split: commasAndSpaces,
				of: func(p keyPolicy) []string { return p.AllowedCIDRs }, item: readNetwork,
				help: "Addresses or networks, such as 203.0.113.0/24, one a line. Write the address kman sees, which behind a proxy needs trusted_proxies."}),
			listField(listSpec{name: "countries", key: "allowed_countries", label: "Allowed countries", none: "Any country", split: commasAndSpaces, joint: ", ",
				of: func(p keyPolicy) []string { return p.AllowedCountries }, item: readCountry,
				help: "Two-letter codes, such as DE, US. Needs a GeoIP country database. An address it does not know is refused too."}),
		}},
	{title: "What it may ask for",
		fields: []policyField{
			listField(listSpec{name: "models", key: "allowed_models", label: "Allowed models", lines: 3, none: "Any model", split: commasAndSpaces,
				of: func(p keyPolicy) []string { return p.AllowedModels }, item: readModel,
				help: "Model ids, one a line, exact or a beginning ending in *, such as gpt-4.1*. Another model is refused: 403 model_not_allowed. " +
					"With a list, a request that names no model, such as GET /v1/models, is refused: 403 unmetered_request."}),
			listField(listSpec{name: "paths", key: "allowed_paths", label: "Allowed paths", lines: 3, none: "The upstream’s own list", split: onlyLines,
				of: func(p keyPolicy) []string { return p.AllowedPaths }, item: readPath,
				help: "Rules such as POST /v1/chat/completions, one a line; * stands for one part of a path, a last ** for the rest. " +
					"They replace the upstream’s own list for this key. Anything else is refused: 403 path_not_allowed."}),
			{name: "rpm", key: "rpm_limit", label: "Requests a minute", digits: true,
				help: []string{"The most in any one minute. Over it the app gets 429 rate_limited, and is told when to try again. Empty is no limit."},
				text: func(p keyPolicy) string {
					if p.RPMLimit == 0 {
						return ""
					}
					return strconv.Itoa(p.RPMLimit)
				},
				read: func(typed string, _ keyPolicy) (any, error) {
					if typed == "" {
						return nil, nil
					}
					n, err := strconv.Atoi(typed)
					if err != nil || n < 1 || n > maxRPM {
						return nil, errors.New("Write a whole number from 1 to 1000000, or leave it empty for no limit.")
					}
					return n, nil
				},
				say: func(p keyPolicy) string {
					if p.RPMLimit == 0 {
						return "No limit"
					}
					return strconv.Itoa(p.RPMLimit)
				}},
		}},
}

// maxRPM is policy's own limit, which kman checks again as it saves.
const maxRPM = 1_000_000

// policyFields are the fields of every group, in the order of the form.
func policyFields() []policyField {
	var all []policyField
	for _, g := range policyGroups {
		all = append(all, g.fields...)
	}
	return all
}

func moneyField(name, key, label string, of func(keyPolicy) int64, help, none string) policyField {
	return policyField{name: name, key: key, label: label, help: []string{help + " Empty is " + strings.ToLower(none) + "."}, digits: true,
		text: func(p keyPolicy) string {
			micro := of(p)
			if micro == 0 {
				return ""
			}
			if micro%1_000_000 == 0 {
				return strconv.FormatInt(micro/1_000_000, 10)
			}
			return exactDollars(micro)
		},
		read: func(typed string, _ keyPolicy) (any, error) {
			if typed == "" {
				return nil, nil
			}
			micro, err := readDollars(typed)
			if err != nil {
				return nil, err
			}
			return micro, nil
		},
		say: func(p keyPolicy) string {
			if of(p) == 0 {
				return none
			}
			return "$" + exactDollars(of(p))
		}}
}

// exactDollars is an amount in microdollars as dollars, with at least the cents
// and every digit beyond them.
func exactDollars(micro int64) string {
	frac := strconv.FormatInt(1_000_000+micro%1_000_000, 10)[1:]
	for len(frac) > 2 && frac[len(frac)-1] == '0' {
		frac = frac[:len(frac)-1]
	}
	return strconv.FormatInt(micro/1_000_000, 10) + "." + frac
}

// readDollars reads an amount such as 25 or $2.50 as microdollars, exactly: no
// part of it passes through a floating point number.
func readDollars(typed string) (int64, error) {
	bad := errors.New("Write dollars such as 25 or 2.50, with no more than six decimal places.")
	whole, frac, dotted := strings.Cut(strings.TrimPrefix(typed, "$"), ".")
	digits := func(s string) bool { return s != "" && strings.Trim(s, "0123456789") == "" }
	if !digits(whole) || (dotted && !digits(frac)) || len(frac) > 6 {
		return 0, bad
	}
	w, err := strconv.ParseInt(whole, 10, 64)
	if err != nil || w >= math.MaxInt64/1_000_000 {
		return 0, errors.New("That amount is too large.")
	}
	f, err := strconv.ParseInt((frac + "000000")[:6], 10, 64)
	if err != nil {
		return 0, bad
	}
	micro := w*1_000_000 + f
	if micro == 0 {
		return 0, errors.New("An amount of 0 is refused, and never means “none”: leave the field empty for that.")
	}
	return micro, nil
}

func joinNumbers(n []int) string {
	words := make([]string, len(n))
	for i, v := range n {
		words[i] = strconv.Itoa(v)
	}
	return strings.Join(words, ", ")
}

func readPercents(typed string, _ keyPolicy) (any, error) {
	var out []int
	for _, word := range commasAndSpaces(typed) {
		n, err := strconv.Atoi(strings.TrimSuffix(word, "%"))
		if err != nil || n < 1 || n > 1000 || (len(out) > 0 && n <= out[len(out)-1]) {
			return nil, errors.New("Write rising percentages from 1 to 1000, such as 50, 80, 100.")
		}
		out = append(out, n)
	}
	if len(out) == 0 {
		return nil, nil
	}
	if len(out) > 10 {
		return nil, errors.New("At most 10 percentages.")
	}
	return out, nil
}

// A listSpec is a setting that is a list of texts.
type listSpec struct {
	name, key, label, help, none string
	lines                        int
	// joint is what stands between the items in the field: a line break unless set.
	joint string
	split func(string) []string
	of    func(keyPolicy) []string
	// item reads one typed item, as kman keeps it.
	item func(string) (string, error)
}

func listField(l listSpec) policyField {
	if l.joint == "" {
		l.joint = "\n"
	}
	// shown are the stored items as the field writes them: a character that does
	// not show is written as its number.
	shown := func(p keyPolicy) []string {
		items := make([]string, len(l.of(p)))
		for i, item := range l.of(p) {
			items[i] = visible(item)
		}
		return items
	}
	return policyField{name: l.name, key: l.key, label: l.label, help: []string{l.help}, lines: l.lines,
		text: func(p keyPolicy) string { return strings.Join(shown(p), l.joint) },
		read: func(typed string, stored keyPolicy) (any, error) {
			was := shown(stored)
			var out []string
			for _, word := range l.split(typed) {
				// An item left as the field wrote it stays as it is stored, byte for byte.
				item := ""
				if i := slices.Index(was, word); i >= 0 {
					item = l.of(stored)[i]
				} else {
					read, err := l.item(word)
					if err != nil {
						return nil, errors.New(visible(word) + ": " + err.Error())
					}
					item = read
				}
				if slices.Contains(out, item) {
					return nil, errors.New(visible(item) + " is listed twice.")
				}
				out = append(out, item)
			}
			if len(out) == 0 {
				return nil, nil
			}
			return out, nil
		},
		say: func(p keyPolicy) string {
			if len(l.of(p)) == 0 {
				return l.none
			}
			return strings.Join(l.of(p), ", ")
		}}
}

func commasAndSpaces(s string) []string {
	return strings.FieldsFunc(s, func(r rune) bool { return r == ',' || unicode.IsSpace(r) })
}

func onlyLines(s string) []string {
	var out []string
	for line := range strings.Lines(s) {
		if line = strings.TrimSpace(line); line != "" {
			out = append(out, line)
		}
	}
	return out
}

// The readers of one item check what a form can say beside its field. kman
// checks the whole policy again as it saves, and is the authority.

func readNetwork(s string) (string, error) {
	bad := errors.New("Use an address or a network, such as 203.0.113.0/24.")
	var p netip.Prefix
	if strings.Contains(s, "/") {
		var err error
		if p, err = netip.ParsePrefix(s); err != nil {
			return "", bad
		}
	} else {
		a, err := netip.ParseAddr(s)
		if err != nil || a.Zone() != "" {
			return "", bad
		}
		p = netip.PrefixFrom(a, a.BitLen())
	}
	switch {
	case p.Addr().Is4In6():
		return "", errors.New("Write an IPv4 network as IPv4, such as 203.0.113.0/24.")
	case p.Bits() == 0:
		return "", errors.New("That is every address. To allow every address, leave the field empty.")
	case p.Masked() != p:
		return "", errors.New("It has bits set past its prefix. Did you mean " + p.Masked().String() + "?")
	}
	return p.String(), nil
}

func readCountry(s string) (string, error) {
	up := strings.ToUpper(s)
	if len(up) != 2 || strings.Trim(up, "ABCDEFGHIJKLMNOPQRSTUVWXYZ") != "" {
		return "", errors.New("Use a two-letter country code, such as US or DE.")
	}
	return up, nil
}

func readModel(s string) (string, error) {
	switch {
	case s == "*":
		return "", errors.New("To allow every model, leave the field empty.")
	case len(s) > 128:
		return "", errors.New("A model id is at most 128 bytes.")
	case strings.Contains(strings.TrimSuffix(s, "*"), "*"):
		return "", errors.New("A * may only end an id.")
	case strings.ContainsFunc(s, unicode.IsControl):
		return "", errors.New("A model id holds no control character.")
	}
	return s, nil
}

func readPath(s string) (string, error) {
	method, path, ok := strings.Cut(s, " ")
	capitals := method == "*" || (method != "" && strings.Trim(method, "ABCDEFGHIJKLMNOPQRSTUVWXYZ") == "")
	if !ok || !capitals || !strings.HasPrefix(path, "/") || strings.Contains(path, " ") {
		return "", errors.New("Write a method in capitals or *, a space and a path, such as POST /v1/chat/completions.")
	}
	return s, nil
}

// A policyDraft is what the form's fields hold, by name.
type policyDraft map[string]string

// draftOf is the form filled with a policy.
func draftOf(p keyPolicy) policyDraft {
	d := policyDraft{}
	for _, f := range policyFields() {
		d[f.name] = f.text(p)
	}
	return d
}

// A changedSetting is a setting before and after, in words.
type changedSetting struct{ label, before, after string }

// proposed is the stored policy with what the draft changes of it: a field that
// holds what the stored policy would fill it with changes nothing, and a setting
// without a field is kept. problems are what is wrong, by field.
func proposed(stored json.RawMessage, typed policyDraft) (next json.RawMessage, rows []changedSetting, problems map[string]string, err error) {
	before, err := readPolicy(stored)
	if err != nil {
		return nil, nil, nil, err
	}
	settings := map[string]json.RawMessage{}
	if err := json.Unmarshal(stored, &settings); err != nil {
		return nil, nil, nil, err
	}
	problems = map[string]string{}
	for _, f := range policyFields() {
		if typed[f.name] == f.text(before) {
			continue
		}
		value, readErr := f.read(typed[f.name], before)
		switch {
		case readErr != nil:
			problems[f.name] = readErr.Error()
		case value == nil:
			delete(settings, f.key)
		default:
			if settings[f.key], err = plainJSON(value); err != nil {
				return nil, nil, nil, err
			}
		}
	}
	if next, err = plainJSON(settings); err != nil {
		return nil, nil, nil, err
	}
	after, err := readPolicy(next)
	if err != nil {
		return nil, nil, nil, err
	}
	for _, f := range policyFields() {
		if was, is := f.say(before), f.say(after); was != is {
			rows = append(rows, changedSetting{f.label, was, is})
		}
	}
	checkAmounts(after, problems)
	return next, rows, problems, nil
}

// checkAmounts holds the caps and budgets to each other, as kman does.
func checkAmounts(p keyPolicy, problems map[string]string) {
	check := func(field string, wrong bool, say string) {
		if wrong && problems[field] == "" {
			problems[field] = say
		}
	}
	check("monthly_cap", p.DailyCapMicro > 0 && p.MonthlyCapMicro > 0 && p.MonthlyCapMicro < p.DailyCapMicro,
		"The monthly cap is below the daily cap, and a month holds a day.")
	check("daily_budget", p.DailyCapMicro > 0 && p.DailyBudgetMicro > p.DailyCapMicro,
		"The soft budget is above the daily cap: it warns before the cap refuses, not after.")
	check("monthly_budget", p.MonthlyCapMicro > 0 && p.MonthlyBudgetMicro > p.MonthlyCapMicro,
		"The soft budget is above the monthly cap: it warns before the cap refuses, not after.")
	check("monthly_budget", p.DailyBudgetMicro > 0 && p.MonthlyBudgetMicro > 0 && p.MonthlyBudgetMicro < p.DailyBudgetMicro,
		"The monthly soft budget is below the daily one, and a month holds a day.")
}

// plainJSON is v as JSON that a command can show: <, > and & as themselves.
func plainJSON(v any) (json.RawMessage, error) {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimRight(b.Bytes(), "\n"), nil
}
