package cli

import (
	"context"
	"slices"
	"strconv"

	"github.com/kiranscript/kman/internal/admin"
)

// openIncidentStage is where an install with an unresolved incident stands, and
// the command that opens the one to answer first: on the dashboard, or in the
// terminal when this server has none. ok is false when there is nothing to
// answer, or when the incidents could not be listed: the summary then gives its
// other stage, which an error must not replace.
func openIncidentStage(ctx context.Context, cl *client, dashboard bool) (st stage, ok bool) {
	var open []admin.Incident
	query := admin.IncidentQuery{Open: true, Limit: 500}
	for {
		page, err := cl.ListIncidents(ctx, query)
		if err != nil {
			return stage{}, false // the summary says what it would without them, not nothing of the setup
		}
		open = append(open, page.Incidents...)
		if !page.More || len(page.Incidents) == 0 {
			break
		}
		query.Before = page.Incidents[len(page.Incidents)-1].ID
	}
	if len(open) == 0 {
		return stage{}, false
	}
	first := slices.MinFunc(open, admin.ByUrgency)
	many := "1 open incident: "
	if len(open) > 1 {
		many = count(len(open), "open incident") + ", the most severe: "
	}
	st.where = "kman has " + many + cleanDashboard(first.Severity+", "+incidentSubject(first)) + "."
	id := strconv.FormatInt(first.ID, 10)
	st.next = "kman incident show " + id
	if dashboard {
		st.page = "/ui/incidents/" + id
		st.next = dashboardCommand(st.page)
	}
	return st, true
}

// incidentSubject is what an incident is about, in a sentence.
func incidentSubject(i admin.Incident) string {
	if slices.Contains(i.Rules, admin.RuleCanary) {
		return "canary " + admin.NameAfterCanary(i.KeyName, i.Planted, i.KeyID)
	}
	return "key " + i.KeyLabel()
}
