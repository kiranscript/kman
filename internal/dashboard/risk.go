package dashboard

// Keys at risk, as every page shows them. What puts a key at risk is
// admin.KeyRisks; its words are here.

import (
	"cmp"
	"slices"
	"strconv"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

// A keyAtRisk is a key and why it is at risk.
type keyAtRisk struct {
	key   admin.Key
	risks []admin.KeyRisk
}

// words are the key's reasons in a line.
func (k keyAtRisk) words(now time.Time) []string {
	words := make([]string, len(k.risks))
	for i, r := range k.risks {
		words[i] = riskText(r, now)
	}
	return words
}

func riskText(r admin.KeyRisk, now time.Time) string {
	switch r.Reason {
	case admin.RiskOpenToEveryAddress:
		return "Open to any address"
	case admin.RiskNoSpendCap:
		return "No spend cap"
	case admin.RiskNearSpendCap:
		if r.Used >= 1 {
			return "At its " + r.Period + " cap"
		}
		return strconv.Itoa(int(r.Used*100)) + "% of its " + r.Period + " cap"
	case admin.RiskExpiringSoon:
		return "Expires " + relative(now, r.ExpiresAt)
	}
	return sentence(ruleText(r.Reason))
}

// keysAtRisk are the keys at risk, those a leak would cost most first: open to
// any address, then by how many reasons they have. upstreams say which keys are
// metered.
func keysAtRisk(keys []admin.Key, upstreams []admin.Upstream, now time.Time) ([]keyAtRisk, error) {
	metered := map[string]bool{}
	for _, u := range upstreams {
		metered[u.ID] = u.Metered()
	}
	var out []keyAtRisk
	for _, k := range keys {
		risks, err := admin.KeyRisks(k, metered[k.UpstreamID], now)
		if err != nil {
			return nil, err
		}
		if len(risks) > 0 {
			out = append(out, keyAtRisk{k, risks})
		}
	}
	open := func(k keyAtRisk) int {
		if k.risks[0].Reason == admin.RiskOpenToEveryAddress {
			return 0
		}
		return 1
	}
	slices.SortStableFunc(out, func(a, b keyAtRisk) int {
		return cmp.Or(open(a)-open(b), len(b.risks)-len(a.risks), cmp.Compare(admin.KeyLabel(a.key.Name, "", a.key.ID), admin.KeyLabel(b.key.Name, "", b.key.ID)))
	})
	return out, nil
}
