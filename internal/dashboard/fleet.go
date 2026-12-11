package dashboard

// The key list (SPEC §13): every virtual key but the canaries, with how it
// stands, when and where it was last used and why it is at risk. Keys that need
// attention come first.

import (
	"cmp"
	"context"
	"slices"
	"strconv"
	"strings"

	"github.com/a-h/templ"

	"github.com/kiranscript/kman/internal/admin"
)

// A listedKey is a key as the list shows it.
type listedKey struct {
	key      admin.Key
	risks    []admin.KeyRisk
	incident *admin.Incident // the unresolved one, if any
}

// A fleet is every key, in the list's order, and what a key can be made on.
type fleet struct {
	keys      []listedKey
	upstreams []admin.Upstream
	// What else lies under Keys: the canaries, and how many known sources there
	// are.
	canaries []admin.Canary
	known    int
}

func (s *Server) readFleet(ctx context.Context) (fleet, error) {
	var f fleet
	keys, err := s.auth.ListKeys(ctx, admin.KeyQuery{})
	if err != nil {
		return f, err
	}
	upstreams, err := s.auth.ListUpstreams(ctx)
	if err != nil {
		return f, err
	}
	f.upstreams = upstreams.Upstreams
	canaries, err := s.auth.ListCanaries(ctx)
	if err != nil {
		return f, err
	}
	f.canaries = canaries.Canaries
	known, err := s.auth.ListKnownSources(ctx, admin.KnownSourceQuery{})
	if err != nil {
		return f, err
	}
	f.known = len(known.KnownSources)
	open, err := s.openIncidents(ctx)
	if err != nil {
		return f, err
	}
	risky, err := keysAtRisk(keys.Keys, f.upstreams, clock(ctx))
	if err != nil {
		return f, err
	}
	for _, k := range keys.Keys {
		listed := listedKey{key: k}
		if i := slices.IndexFunc(open, func(i admin.Incident) bool { return i.KeyID == k.ID }); i >= 0 {
			listed.incident = &open[i]
		}
		if i := slices.IndexFunc(risky, func(r keyAtRisk) bool { return r.key.ID == k.ID }); i >= 0 {
			listed.risks = risky[i].risks
		}
		f.keys = append(f.keys, listed)
	}
	// The order changes only as a key's standing does, so that a live update
	// seldom has a row to move.
	slices.SortStableFunc(f.keys, func(a, b listedKey) int {
		return cmp.Or(a.rank()-b.rank(), b.severity()-a.severity(), a.openRank()-b.openRank(), len(b.risks)-len(a.risks),
			cmp.Compare(admin.KeyLabel(a.key.Name, "", a.key.ID), admin.KeyLabel(b.key.Name, "", b.key.ID)), cmp.Compare(a.key.ID, b.key.ID))
	})
	return f, nil
}

// rank is where a key's standing puts it: an open incident, at risk, in use,
// then those that cannot be used.
func (k listedKey) rank() int {
	switch {
	case k.incident != nil:
		return 0
	case len(k.risks) > 0:
		return 1
	}
	switch keyState(k.key) {
	case stateDisabled:
		return 3
	case stateExpiredKey:
		return 4
	case stateRevoked:
		return 5
	}
	return 2
}

func (k listedKey) severity() int {
	if k.incident == nil {
		return 0
	}
	return severityRank[severity(k.incident.Severity)]
}

// openRank puts the keys open to any address ahead of the others at risk.
func (k listedKey) openRank() int {
	if len(k.risks) > 0 && k.risks[0].Reason == admin.RiskOpenToEveryAddress {
		return 0
	}
	return 1
}

// riskWords is a key's first reason to be at risk, and how many more it has.
func (k listedKey) riskWords(ctx context.Context) string {
	words := riskText(k.risks[0], clock(ctx))
	if more := len(k.risks) - 1; more > 0 {
		words += " +" + strconv.Itoa(more)
	}
	return words
}

// lastFrom is where a key was last used from, in a line.
func lastFrom(s admin.KeyLastSeen) string {
	var parts []string
	switch {
	case s.Country != "":
		parts = append(parts, "last from "+s.Country)
	case s.ASN != "":
		parts = append(parts, "last from "+asLabel(s.ASN, s.ASOrg))
	}
	if s.Client != "" {
		parts = append(parts, s.Client)
	}
	return strings.Join(parts, " · ")
}

// asLabel is an autonomous system as pages name it.
func asLabel(asn, org string) string { return strings.TrimSpace("AS" + asn + " " + org) }

func (f fleet) rows(ctx context.Context) []listRow {
	rows := make([]listRow, 0, len(f.keys))
	for _, k := range f.keys {
		row := listRow{ID: k.key.ID, Href: keyPath(k.key.ID), Title: admin.KeyLabel(k.key.Name, "", k.key.ID), Sub: k.key.Upstream, Tag: keyRowTags(k)}
		if k.incident != nil {
			row.Badge = severityBadge(severity(k.incident.Severity))
		}
		row.Meta = words("never used")
		if seen := k.key.LastSeen; seen != nil {
			row.Meta = relTime(seen.At)
			if from := lastFrom(*seen); from != "" {
				row.Sub = strings.TrimPrefix(row.Sub+" · "+from, " · ")
			}
		}
		rows = append(rows, row)
	}
	return rows
}

func (f fleet) list(ctx context.Context) listView {
	l := listView{id: "keys", title: "Keys", note: "Incidents and risks first", actions: newKeyButton(), rows: f.rows(ctx),
		empty: &empty{icon: iconKey, title: "No keys yet", text: "A key is what an app uses in place of the provider’s own."}}
	l.tools = keysMore()
	if len(f.keys) > 0 {
		l.tools = templ.Join(keysMore(), keyFilters())
	}
	return l
}

// canTakeKeys says whether there is an upstream a key can be made on.
func (f fleet) canTakeKeys() bool {
	return slices.ContainsFunc(f.upstreams, func(u admin.Upstream) bool { return len(u.Credentials) > 0 })
}

// summaryGauges are the figures shown with no key selected.
func (f fleet) summaryGauges() []gauge {
	var active, atRisk, open int
	for _, k := range f.keys {
		if keyState(k.key) == stateActive {
			active++
		}
		if len(k.risks) > 0 {
			atRisk++
		}
		if k.incident != nil {
			open++
		}
	}
	gauges := []gauge{
		{label: "Active keys", value: strconv.Itoa(active), status: &look{"neutral", iconRing, counted(len(f.keys), "key") + " in all"}},
		{label: "At risk", value: strconv.Itoa(atRisk), status: &look{"good", iconCheckRing, "None at risk"}},
		{label: "With an open incident", value: strconv.Itoa(open), status: &look{"good", iconCheckRing, "None open"}},
	}
	if atRisk > 0 {
		gauges[1].status = &look{"warn", iconHigh, "A leak would cost more"}
	}
	if open > 0 {
		gauges[2].status = &look{"high", iconHigh, "Respond to these first"}
	}
	return gauges
}

// firstUpstream is one a key can be made on, which canTakeKeys has said there
// is.
func (f fleet) firstUpstream() string {
	i := slices.IndexFunc(f.upstreams, func(u admin.Upstream) bool { return len(u.Credentials) > 0 })
	if i < 0 {
		return ""
	}
	return f.upstreams[i].Name
}
