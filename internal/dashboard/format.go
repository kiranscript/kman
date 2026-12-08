package dashboard

// The words and figures pages share.

import (
	"strconv"
	"strings"

	"github.com/kiranscript/kman/internal/admin"
)

// money is an amount in microdollars, to the cent. An amount under a cent is
// not nothing, and is not shown as it.
func money(micro int64) string {
	if micro > 0 && micro < 10_000 {
		return "under $0.01"
	}
	cents := (micro + 5_000) / 10_000
	dollars := strconv.FormatInt(cents/100, 10)
	for i := len(dollars) - 3; i > 0; i -= 3 {
		dollars = dollars[:i] + "," + dollars[i:]
	}
	return "$" + dollars + "." + strconv.FormatInt(100+cents%100, 10)[1:]
}

// counted is a number of things: "1 key", "2 keys".
func counted[N int | int64](n N, one string) string {
	if n != 1 {
		one += "s"
	}
	return strconv.FormatInt(int64(n), 10) + " " + one
}

// keyLabel is what a key is called on a page: its name, or its id when it has
// none. Either may be text someone else chose. Where it may be a canary, a page
// uses admin.KeyLabel instead.
func keyLabel(name, id string) string {
	if name != "" {
		return name
	}
	return id
}

// describedBy names what explains a field: its help, and what is wrong with it.
func describedBy(field, problem string, help bool) string {
	var ids []string
	if problem != "" {
		ids = append(ids, field+"-error")
	}
	if help {
		ids = append(ids, field+"-help")
	}
	return strings.Join(ids, " ")
}

// sentence is s with its first letter in upper case.
func sentence(s string) string {
	if s == "" {
		return s
	}
	return strings.ToUpper(s[:1]) + s[1:]
}

// ruleWords are the detection rules in plain words, as the terminal client has
// them (tui/src/risk.ts). A rule kman learns later goes by its own name.
var ruleWords = map[string]string{
	admin.RuleNewCountry:    "new country",
	admin.RuleNewASN:        "new network operator",
	admin.RuleNewNetwork:    "new network",
	admin.RuleNewClient:     "new client",
	admin.RuleCanary:        "canary used",
	admin.RuleRetiredSecret: "retired secret used",
}

func ruleText(rule string) string {
	if words, ok := ruleWords[rule]; ok {
		return words
	}
	return strings.ReplaceAll(rule, "_", " ")
}

// rulesText is an incident's rules in a line: "New country, new client".
func rulesText(rules []string) string {
	words := make([]string, len(rules))
	for i, r := range rules {
		words[i] = ruleText(r)
	}
	return sentence(strings.Join(words, ", "))
}

// stateOf is how an incident stands: open, acknowledged, or how it ended.
func stateOf(i admin.Incident) state {
	if i.State == admin.IncidentResolved {
		return state(i.Resolution)
	}
	return state(i.State)
}
