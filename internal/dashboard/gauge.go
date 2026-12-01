package dashboard

import (
	"fmt"
	"strings"
)

// A gauge shows how much of a limit is used.
type gauge struct {
	label string
	value string // what is used, such as "$7.90"
	limit string // "" when nothing limits it
	// used and projected are fractions of the limit.
	used, projected float64
	// ticks are fractions of the limit that warn, such as soft budgets.
	ticks  []float64
	note   string
	locked bool // the value cannot be changed
	// status, when set, says how the gauge stands instead of its fractions, for
	// one that is not about a limit being used up, such as an expiry.
	status *look
}

// nearLimit is the fraction from which a gauge says it is near its limit, the
// terminal client's threshold for a key at risk.
const nearLimit = 0.8

// level is how a gauge stands, in the words shown with it and an icon, so that
// the bar's colour is never the only sign.
func (g gauge) level() look {
	switch {
	case g.status != nil:
		return *g.status
	case g.limit == "":
		return look{"neutral", iconRing, "No limit set"}
	case g.used >= 1:
		return look{"critical", iconCritical, "Limit reached"}
	case g.used >= nearLimit:
		return look{"warn", iconHigh, "Near the limit"}
	case g.projected >= 1:
		return look{"warn", iconHigh, "On course to pass the limit"}
	}
	return look{"good", iconCheckRing, "Within the limit"}
}

func percent(fraction float64) int { return int(min(max(fraction, 0), 1)*100 + 0.5) }

func percentWidth(fraction float64) string { return fmt.Sprintf("%d%%", percent(fraction)) }

// spoken is what a screen reader says of the gauge.
func (g gauge) spoken() string {
	parts := []string{g.value + " of " + g.limit, g.level().label}
	for _, tick := range g.ticks {
		parts = append(parts, fmt.Sprintf("warning at %d%%", percent(tick)))
	}
	return strings.Join(parts, ", ")
}
