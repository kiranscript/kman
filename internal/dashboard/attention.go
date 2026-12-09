package dashboard

// What Needs attention shows (SPEC §13): unresolved incidents, most severe
// first; then keys at risk; then what was resolved lately.

import (
	"cmp"
	"context"
	"slices"
	"strconv"

	"github.com/kiranscript/kman/internal/admin"
)

// recentlyResolved is how many resolved incidents the list keeps showing.
const recentlyResolved = 5

type attention struct {
	open   []admin.Incident // unresolved, most severe first
	atRisk []keyAtRisk      // without those that have an unresolved incident
	// risky is every key at risk, those with an unresolved incident too.
	risky    int
	resolved []admin.Incident // newest resolution first
	unpriced []unpricedModel  // refused for want of a price, newest first
	prices   admin.PriceDataStatus
	// What kman is watching.
	keys, canaries int
	// planted is where each canary was planted, by key id.
	planted     map[string]string
	spentToday  int64
	metered     bool         // some spend is known
	lastRequest *admin.Event // nil when none is recorded
	upstreams   int
	guide       *guide // the demo's first step, or nil
	// alertsOff says there is no alert channel, so kman tells nobody anything.
	alertsOff bool
}

// firstRun says nothing is connected yet, and nothing waits for an answer.
func (a attention) firstRun() bool { return a.upstreams == 0 && len(a.open) == 0 }

func (s *Server) openIncidents(ctx context.Context) ([]admin.Incident, error) {
	var all []admin.Incident
	query := admin.IncidentQuery{Open: true, Limit: 500}
	for {
		page, err := s.auth.ListIncidents(ctx, query)
		if err != nil {
			return nil, err
		}
		all = append(all, page.Incidents...)
		if !page.More || len(page.Incidents) == 0 {
			return all, nil
		}
		query.Before = page.Incidents[len(page.Incidents)-1].ID
	}
}

var severityRank = map[severity]int{severityLow: 1, severityMedium: 2, severityHigh: 3, severityCritical: 4}

func (s *Server) readAttention(ctx context.Context) (attention, error) {
	var a attention
	var err error
	if a.open, err = s.openIncidents(ctx); err != nil {
		return a, err
	}
	slices.SortStableFunc(a.open, func(x, y admin.Incident) int {
		return cmp.Or(severityRank[severity(y.Severity)]-severityRank[severity(x.Severity)], y.LastFiredAt.Compare(x.LastFiredAt), cmp.Compare(y.ID, x.ID))
	})
	newest, err := s.auth.ListIncidents(ctx, admin.IncidentQuery{Limit: 100})
	if err != nil {
		return a, err
	}
	for _, i := range newest.Incidents {
		if i.State == admin.IncidentResolved && i.ResolvedAt != nil {
			a.resolved = append(a.resolved, i)
		}
	}
	slices.SortStableFunc(a.resolved, func(x, y admin.Incident) int { return y.ResolvedAt.Compare(*x.ResolvedAt) })
	a.resolved = a.resolved[:min(len(a.resolved), recentlyResolved)]

	keys, err := s.auth.ListKeys(ctx, admin.KeyQuery{})
	if err != nil {
		return a, err
	}
	upstreams, err := s.auth.ListUpstreams(ctx)
	if err != nil {
		return a, err
	}
	a.upstreams = len(upstreams.Upstreams)
	risky, err := keysAtRisk(keys.Keys, upstreams.Upstreams, clock(ctx))
	if err != nil {
		return a, err
	}
	a.risky = len(risky)
	for _, k := range risky {
		if !slices.ContainsFunc(a.open, func(i admin.Incident) bool { return i.KeyID == k.key.ID }) {
			a.atRisk = append(a.atRisk, k)
		}
	}
	for _, k := range keys.Keys {
		if k.Status == admin.KeyActive && !k.Expired {
			a.keys++
		}
		if k.Spend != nil {
			a.spentToday += k.Spend.Today.CostMicro
			a.metered = true
		}
	}
	canaries, err := s.auth.ListCanaries(ctx)
	if err != nil {
		return a, err
	}
	a.planted = map[string]string{}
	for _, c := range canaries.Canaries {
		a.planted[c.ID] = c.Planted
		if c.State != admin.CanaryRevoked {
			a.canaries++
		}
	}
	if a.unpriced, err = s.unpriced(ctx, keys.Keys, upstreams.Upstreams); err != nil {
		return a, err
	}
	if a.prices, err = s.auth.PriceDataStatus(ctx); err != nil {
		return a, err
	}
	channels, err := s.auth.ListChannels(ctx)
	if err != nil {
		return a, err
	}
	a.alertsOff = len(channels.Channels) == 0
	a.guide = s.demoGuide(ctx, a)
	events, err := s.auth.Events(ctx, admin.EventQuery{Limit: 1})
	if err != nil {
		return a, err
	}
	if len(events.Events) > 0 {
		a.lastRequest = &events.Events[0]
	}
	return a, nil
}

// calm says nothing but an open incident could need the operator: no key at
// risk, no model without a price, and someone to tell.
func (a attention) calm() bool { return len(a.atRisk) == 0 && len(a.unpriced) == 0 && !a.alertsOff }

// watchesNothing says the install has no key whose use could be watched.
func (a attention) watchesNothing() bool { return a.keys == 0 && a.canaries == 0 }

// watching says what kman is watching.
func (a attention) watching() string {
	words := "Watching " + counted(a.keys, "key")
	if a.canaries == 1 {
		words += " and 1 canary"
	} else if a.canaries > 1 {
		words += " and " + strconv.Itoa(a.canaries) + " canaries"
	}
	return words
}

func incidentPath(id int64) string { return "/ui/incidents/" + strconv.FormatInt(id, 10) }

func incidentListRow(i admin.Incident) listRow {
	row := listRow{
		ID: "incident-" + strconv.FormatInt(i.ID, 10), Href: incidentPath(i.ID), Title: i.KeyLabel(),
		Sub:   rulesText(i.Rules) + " · " + counted(i.DetectionCount, "detection"),
		Badge: severityBadge(severity(i.Severity)), Tag: stateBadge(stateOf(i)), Unread: i.State == "open",
		Meta: relTime(i.LastFiredAt),
	}
	if i.Quiet {
		row.Sub += " · quiet"
	}
	if i.ResolvedAt != nil {
		row.Meta = relTime(*i.ResolvedAt)
	}
	return row
}

// incidentRow is an incident's row. A canary's says where it was planted, which
// is where to look for the leak, in place of the rule's name, unless it has no
// name and the place already heads the row.
func (a attention) incidentRow(i admin.Incident) listRow {
	row := incidentListRow(i)
	if place, ok := a.planted[i.KeyID]; ok && i.KeyName != "" {
		row.Sub = "Canary planted at " + place + " · " + counted(i.DetectionCount, "detection")
		if i.Quiet {
			row.Sub += " · quiet"
		}
	}
	return row
}

// rows are the list's. A heading or a note is a row too, so that a live update
// moves it as calmly as any other.
func (a attention) rows(ctx context.Context) []listRow {
	var rows []listRow
	group := func(id, title string) {
		rows = append(rows, listRow{ID: "group-" + id, block: groupHeading(title)})
	}
	if len(a.open) == 0 {
		rows = append(rows, listRow{ID: "all-clear", block: allClear(a)})
	} else {
		group("incidents", "Open incidents")
		for _, i := range a.open {
			rows = append(rows, a.incidentRow(i))
		}
	}
	if a.alertsOff {
		rows = append(rows, listRow{ID: "alerts-off", Href: alertsPath, Title: "Alerts are off: no channel",
			Sub: "kman will tell nobody about a leak.", Tag: stateBadge(stateAtRisk)})
	}
	if len(a.atRisk) > 0 {
		group("risk", "Keys at risk")
		for _, k := range a.atRisk {
			rows = append(rows, keyRiskRow(k.key.ID, keyLabel(k.key.Name, k.key.ID), k.words(clock(ctx))))
		}
	}
	if len(a.unpriced) > 0 {
		group("prices", "Models without a price")
		rows = append(rows, unpricedRow(a.unpriced))
	}
	if a.prices.Stale {
		rows = append(rows, listRow{ID: "stale-prices", block: stalePrices(staleTitle(a.prices))})
	}
	if len(a.resolved) > 0 {
		group("resolved", "Recently resolved")
		for _, i := range a.resolved {
			rows = append(rows, a.incidentRow(i))
		}
	}
	return rows
}

func keyRiskRow(id, title string, reasons []string) listRow {
	line := ""
	for i, r := range reasons {
		if i > 0 {
			line += " · "
		}
		line += r
	}
	return listRow{ID: "key-" + id, Href: "/ui/keys/" + id, Title: title, Sub: line, Tag: stateBadge(stateAtRisk)}
}

func (a attention) riskSentence() string {
	if len(a.atRisk) == 1 {
		return "1 key, listed under Keys at risk, would cost more than it should if it leaked."
	}
	return strconv.Itoa(len(a.atRisk)) + " keys, listed under Keys at risk, would cost more than they should if they leaked."
}

// summaryGauges are the figures shown with nothing selected.
func (a attention) summaryGauges() []gauge {
	incidents := gauge{label: "Open incidents", value: strconv.Itoa(len(a.open)), status: &look{"good", iconCheckRing, "None open"}}
	if len(a.open) > 0 {
		worst := severity(a.open[0].Severity).look()
		incidents.status = &look{worst.tone, worst.icon, "Most severe: " + worst.label}
	}
	keys := gauge{label: "Active keys", value: strconv.Itoa(a.keys), status: &look{"good", iconCheckRing, "None at risk"}}
	if a.risky > 0 {
		keys.status = &look{"warn", iconHigh, strconv.Itoa(a.risky) + " at risk"}
	}
	spend := gauge{label: "Spend today", value: money(a.spentToday), status: &look{"neutral", iconRing, "Metered requests"}, note: "Requests to OpenAI and Anthropic upstreams."}
	if !a.metered && a.keys > 0 {
		spend = gauge{label: "Spend today", value: "Unknown", status: &look{"neutral", iconRing, "Not metered"}}
	}
	return []gauge{incidents, keys, spend}
}
