package dashboard

// Fixing what puts a key at risk: the links of the at-risk callout, which open
// the policy form at the field that answers each reason, and the networks that
// form offers to lock the key to.

import (
	"context"
	"net/netip"
	"slices"

	"github.com/kiranscript/kman/internal/admin"
)

// editFocus are the fields the policy form can be opened at.
var editFocus = []string{"daily_cap", "monthly_cap", "cidrs", "ttl"}

// A riskFix is the way to answer a reason for a key to be at risk: the field of
// the policy form, and what following the link does.
type riskFix struct{ field, words string }

func fixOf(r admin.KeyRisk) riskFix {
	switch r.Reason {
	case admin.RiskOpenToEveryAddress:
		return riskFix{"cidrs", "Lock it to where it is used"}
	case admin.RiskNoSpendCap:
		return riskFix{"daily_cap", "Add a spend cap"}
	case admin.RiskNearSpendCap:
		if r.Period == admin.PeriodMonthly {
			return riskFix{"monthly_cap", "Change the cap"}
		}
		return riskFix{"daily_cap", "Change the cap"}
	case admin.RiskExpiringSoon:
		return riskFix{"ttl", "Give it a new expiry"}
	}
	return riskFix{}
}

// fixable says the key's page can lead to the policy form.
func (p *keyPage) fixable() bool { return editable(p.key) && !p.policy.unknown }

// networksShown is how many networks the form offers, the latest used first, and
// incidentsRead how many of the key's incidents are looked through for the
// networks not to offer.
const (
	networksShown = 8
	incidentsRead = 20
)

// networkOffers are what the form says under Allowed networks.
type networkOffers struct {
	// withheld says networks are recorded and not given out.
	withheld bool
	seen     []admin.Place
	// leftOut counts the networks not offered because an incident saw them.
	leftOut int
}

// readNetworkOffers are the networks the key's requests were forwarded from,
// which it does not allow already. One that only refused requests came from is
// not offered, nor one an incident saw, unless it was a false positive: either
// may be where a thief is.
func (s *Server) readNetworkOffers(ctx context.Context, id string, allowed []string) (networkOffers, error) {
	var out networkOffers
	places, err := s.auth.Places(ctx, admin.PlaceQuery{ID: id})
	if err != nil {
		return out, err
	}
	out.withheld = places.NetworksWithheld
	var found []admin.Place
	for _, p := range places.Places {
		if p.Kind == "network" && !p.Other && p.Requests > 0 && !covered(p.Value, allowed) {
			found = append(found, p)
		}
	}
	if len(found) == 0 {
		return out, nil
	}
	incidents, err := s.auth.ListIncidents(ctx, admin.IncidentQuery{Key: id, Limit: incidentsRead})
	if err != nil {
		return out, err
	}
	var suspect []admin.IncidentEvidence
	for _, i := range incidents.Incidents {
		if i.Resolution == admin.ResolutionFalsePositive {
			continue
		}
		detail, err := s.auth.GetIncident(ctx, admin.IncidentRef{ID: i.ID})
		if err != nil {
			return out, err
		}
		for _, d := range detail.Detections {
			suspect = append(suspect, d.Evidence)
		}
	}
	for _, p := range found {
		if slices.ContainsFunc(suspect, func(e admin.IncidentEvidence) bool { return e.Network == p.Value || inNetwork(e.Address, p.Value) }) {
			out.leftOut++
			continue
		}
		out.seen = append(out.seen, p)
	}
	return out, nil
}

// covered says one of the allowed networks holds all of network.
func covered(network string, allowed []string) bool {
	n, err := netip.ParsePrefix(network)
	if err != nil {
		return false
	}
	return slices.ContainsFunc(allowed, func(a string) bool {
		p, err := netip.ParsePrefix(a)
		return err == nil && p.Bits() <= n.Bits() && p.Contains(n.Addr())
	})
}
