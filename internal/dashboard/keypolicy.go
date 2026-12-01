package dashboard

// A key's policy as pages read it (docs/policy.md). The dashboard may not
// import the policy package, so it decodes the stored JSON itself, and says
// when that holds something it does not know.

import (
	"bytes"
	"encoding/json"
	"slices"
	"strconv"
	"strings"
)

type keyPolicy struct {
	AllowedPaths       []string        `json:"allowed_paths"`
	AllowedModels      []string        `json:"allowed_models"`
	AllowedCIDRs       []string        `json:"allowed_cidrs"`
	AllowedCountries   []string        `json:"allowed_countries"`
	RPMLimit           int             `json:"rpm_limit"`
	DailyCapMicro      int64           `json:"daily_cap_micro"`
	MonthlyCapMicro    int64           `json:"monthly_cap_micro"`
	DailyBudgetMicro   int64           `json:"daily_budget_micro"`
	MonthlyBudgetMicro int64           `json:"monthly_budget_micro"`
	SoftBudgetPercents []int           `json:"soft_budget_percents"`
	LearningPeriod     string          `json:"learning_period"`
	Detect             map[string]bool `json:"detect"`
	// unknown says the policy holds a setting this page does not show.
	unknown bool
}

func readPolicy(raw json.RawMessage) (keyPolicy, error) {
	var p keyPolicy
	strict := json.NewDecoder(bytes.NewReader(raw))
	strict.DisallowUnknownFields()
	if strict.Decode(&p) == nil {
		return p, nil
	}
	p = keyPolicy{}
	if err := json.Unmarshal(raw, &p); err != nil {
		return keyPolicy{}, err
	}
	p.unknown = true
	return p, nil
}

// locked says the key may be used only from somewhere.
func (p keyPolicy) locked() bool { return len(p.AllowedCIDRs)+len(p.AllowedCountries) > 0 }

// lock says where the key may be used from.
func (p keyPolicy) lock() string {
	var parts []string
	if len(p.AllowedCIDRs) > 0 {
		parts = append(parts, strings.Join(p.AllowedCIDRs, ", "))
	}
	if n := len(p.AllowedCountries); n > 0 {
		word := "the countries "
		if n == 1 {
			word = "the country "
		}
		parts = append(parts, word+strings.Join(p.AllowedCountries, ", "))
	}
	if len(parts) == 0 {
		return "Open to any address"
	}
	return "Locked to " + strings.Join(parts, " and ")
}

// rulesOff are the detection rules the policy turns off, in words.
func (p keyPolicy) rulesOff() []string {
	var off []string
	for rule, on := range p.Detect {
		if !on {
			off = append(off, ruleText(rule))
		}
	}
	slices.Sort(off)
	return off
}

// perPeriod words amounts counted by the day and by the month.
func perPeriod(daily, monthly int64) string {
	var parts []string
	if daily > 0 {
		parts = append(parts, money(daily)+" a day")
	}
	if monthly > 0 {
		parts = append(parts, money(monthly)+" a month")
	}
	return strings.Join(parts, ", ")
}

// percentList words thresholds: "50%, 80% and 100%".
func percentList(percents []int) string {
	words := make([]string, len(percents))
	for i, p := range percents {
		words[i] = strconv.Itoa(p) + "%"
	}
	if n := len(words); n > 1 {
		return strings.Join(words[:n-1], ", ") + " and " + words[n-1]
	}
	return strings.Join(words, "")
}

// A setting is one line of a policy as a page lists it.
type setting struct {
	name, value string
	// warn says the setting is a reason for the key to be at risk.
	warn bool
}

// settings lists the policy, in the order of what matters for a leak.
func (p keyPolicy) settings(metered bool) []setting {
	or := func(value, none string) string {
		if value == "" {
			return none
		}
		return value
	}
	list := []setting{{name: "Used from", value: p.lock(), warn: !p.locked()}}
	caps := or(perPeriod(p.DailyCapMicro, p.MonthlyCapMicro), "None")
	if !metered && caps == "None" {
		caps = "None: this upstream is not metered, and a cap would refuse every request"
	}
	list = append(list,
		setting{name: "Spend caps", value: caps, warn: metered && p.DailyCapMicro == 0 && p.MonthlyCapMicro == 0},
		setting{name: "Soft budgets", value: or(perPeriod(p.DailyBudgetMicro, p.MonthlyBudgetMicro), "None")},
	)
	if len(p.SoftBudgetPercents) > 0 {
		list = append(list, setting{name: "Warns at", value: percentList(p.SoftBudgetPercents)})
	}
	rpm := "No limit"
	if p.RPMLimit > 0 {
		rpm = strconv.Itoa(p.RPMLimit)
	}
	return append(list,
		setting{name: "Models", value: or(strings.Join(p.AllowedModels, ", "), "Any model")},
		setting{name: "Paths", value: or(strings.Join(p.AllowedPaths, ", "), "The upstream’s own list")},
		setting{name: "Requests a minute", value: rpm},
		setting{name: "Learning period", value: or(p.LearningPeriod, "The install’s")},
		setting{name: "Rules turned off", value: or(strings.Join(p.rulesOff(), ", "), "None")},
	)
}
