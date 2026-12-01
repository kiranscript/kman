package dashboard

// The three gauges of a key's page: today's spend, the month's, with the soft
// budget's thresholds and where the month is heading, and the expiry, with
// where the key is locked to.

import (
	"strings"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

func spendGauge(label string, spend *admin.KeySpend, month, metered bool, policy keyPolicy) gauge {
	if !metered {
		return gauge{label: label, value: "Not metered", status: &look{"neutral", iconRing, "Cost unknown"},
			note: "kman does not know what requests to this upstream cost."}
	}
	if spend == nil {
		return gauge{label: label, value: "Unknown", status: &look{"neutral", iconRing, "No meter"}}
	}
	period, budget := spend.Today, policy.DailyBudgetMicro
	if month {
		period, budget = spend.Month, policy.MonthlyBudgetMicro
	}
	g := gauge{label: label, value: money(period.CostMicro)}
	// Spend that is not known is never shown as nothing.
	if period.CostMicro == 0 && period.UnmeteredRequests > 0 {
		g.value = "Unknown"
	}
	spent := period.CostMicro + period.ReservedMicro
	limit := period.CapMicro
	if limit == 0 {
		limit = budget
	}
	var notes []string
	switch {
	case limit == 0:
		notes = append(notes, "No cap: nothing stops the spending.")
	default:
		g.limit, g.used = money(limit), float64(spent)/float64(limit)
		// A soft budget is what the warnings count from, where there is one.
		from, of := period.CapMicro, "the cap"
		if budget > 0 {
			from, of = budget, "it"
		}
		for _, p := range spend.WarnPercents {
			if at := float64(p) / 100 * float64(from) / float64(limit); at < 1 {
				g.ticks = append(g.ticks, at)
			}
		}
		warns := ""
		if len(spend.WarnPercents) > 0 {
			warns = "warns at " + percentList(spend.WarnPercents) + " of " + of + "."
		}
		switch {
		case budget > 0:
			notes = append(notes, strings.TrimSuffix("Soft budget "+money(budget)+": "+warns, ": "))
		case warns != "":
			notes = append(notes, sentence(warns))
		}
		if period.CapMicro == 0 { // the limit is the soft budget, which refuses nothing
			g.limit += " soft budget"
			g.status = &look{"good", iconCheckRing, "Within the soft budget"}
			if g.used >= 1 {
				g.status = &look{"warn", iconHigh, "Past the soft budget"}
			}
		}
	}
	if month && period.ProjectedMicro > period.CostMicro {
		if limit > 0 {
			g.projected = float64(period.ProjectedMicro) / float64(limit)
		}
		notes = append(notes, "On course for "+money(period.ProjectedMicro)+" this month, at the last 7 days’ rate.")
	}
	if n := period.UnmeteredRequests; n > 0 {
		notes = append(notes, "Plus "+counted(n, "request")+" of unknown cost.")
	}
	g.note = strings.Join(notes, " ")
	return g
}

// untilExpiry counts an expiry in days however far off it is, which is how one
// is planned for.
func untilExpiry(now, at time.Time) string {
	if left := at.Sub(now); left >= 48*time.Hour {
		return "in " + counted(int64(left/(24*time.Hour)), "day")
	}
	return relative(now, at)
}

func expiryGauge(key admin.Key, policy keyPolicy, now time.Time) gauge {
	if key.Status == admin.KeyRevoked {
		return gauge{label: "Expires", value: "Revoked", status: &look{"neutral", iconBlocked, "Never works again"},
			note: "A revoked key is over, whatever its expiry was."}
	}
	g := gauge{label: "Expires", value: untilExpiry(now, key.ExpiresAt), locked: policy.locked(), status: &look{"good", iconCheckRing, "Not soon"}}
	switch {
	case key.Expired:
		g.status = &look{"critical", iconCritical, "Expired"}
	case key.ExpiresAt.Sub(now) < admin.ExpiringSoon:
		g.status = &look{"warn", iconHigh, "Expires soon"}
	}
	g.note = "On " + exactTime(key.ExpiresAt) + ". " + visible(policy.lock()) + "."
	return g
}
