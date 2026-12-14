package e2e_test

import (
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
)

// #88 end to end via /admin/v1: a canary's use opens a critical incident, its
// alert names the incident, a repeat only counts, the incident is acknowledged
// and resolved, and a later use opens a new one that revoking the canary with
// incident_id resolves as confirmed, with the timeline and audit entries right.
func TestACanaryOpensAnIncidentThatIsAcknowledgedAndResolvedByCLI(t *testing.T) {
	t.Parallel()
	p := behindKmanAPI(t, "")
	api := p.admin()
	pager := newSink(t, 200)
	api.mustAddWebhook(t, "pager", pager)
	created := api.mustCreateCanary(t, admin.CreateCanaryRequest{Name: "decoy", Planted: "the deploy repo's .env"})
	use := func() {
		t.Helper()
		resp, body := sendThrough(t, p.s, "POST", "/v1/chat/completions", strings.NewReader("{}"), http.Header{"Authorization": {"Bearer " + string(created.Secret)}})
		wantError(t, resp, body, 401, "invalid_key")
	}

	if got := api.mustOpenIncidents(t); len(got) != 0 {
		t.Fatalf("incidents before any use: %+v", got)
	}
	use()
	got := api.mustWaitIncidents(t, "the use opened no incident", func(l []admin.Incident) bool { return len(l) == 1 })
	if got[0].ID != 1 || got[0].Severity != "critical" || got[0].State != admin.IncidentOpen || !slices.Equal(got[0].Rules, []string{"canary"}) {
		t.Fatalf("incident = %+v, want a critical open incident of the canary rule", got[0])
	}
	// The canary's alert names the incident and how to respond.
	alert := pager.waitFor(t, `"kind":"canary"`, `"incident_id":1`, "/ui/incidents/1", "POST /admin/v1/canaries/"+created.Canary.ID+"/reset")
	if strings.Contains(alert.body, string(created.Secret)) {
		t.Errorf("the alert holds the secret:\n%s", alert.body)
	}

	// The server's own log tells of the leak (#219), once, with no address.
	const opened = `level=ERROR msg="incident opened" id=1 severity=critical rule=canary key=decoy dashboard=/ui/incidents/1`
	logs := p.s.logs.String()
	if n := strings.Count(logs, opened); n != 1 {
		t.Errorf("the log holds the line %d times:\n%s", n, logs)
	}
	for _, line := range strings.Split(logs, "\n") {
		if strings.Contains(line, "incident opened") && strings.Contains(line, "127.0.0.1") {
			t.Errorf("the line gives out the client address: %s", line)
		}
	}

	// More uses are counted on the one incident; none of them is a second incident.
	use()
	use()
	api.mustWaitIncidents(t, "repeats were not counted", func(l []admin.Incident) bool { return len(l) == 1 && l[0].DetectionCount >= 3 })
	if n := pager.count(`"kind":"incident"`); n != 0 {
		t.Errorf("the incident alerted %d times beside the canary's own alert", n)
	}

	listed, err := api.ListIncidents(t.Context(), admin.IncidentQuery{})
	if err != nil {
		t.Fatalf("ListIncidents: %v", err)
	}
	if !slices.ContainsFunc(listed.Incidents, func(i admin.Incident) bool {
		return i.KeyName == "decoy" && i.Severity == "critical" && slices.Contains(i.Rules, "canary")
	}) {
		t.Errorf("ListIncidents = %+v", listed)
	}
	detail := api.mustGetIncident(t, 1)
	if detail.KeyName != "decoy" || detail.Severity != "critical" || detail.Planted != "the deploy repo's .env" ||
		!slices.ContainsFunc(detail.Detections, func(d admin.IncidentDetection) bool { return d.Rule == "canary" }) ||
		!slices.ContainsFunc(detail.Actions, func(a admin.AuditEntry) bool { return a.Actor == "system:detect" && a.Action == "incident.open" }) {
		t.Errorf("GetIncident(1) = %+v", detail)
	}
	detailJSON, err := json.Marshal(detail)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(detailJSON), "127.0.0.1") || !detail.AddressesWithheld {
		t.Errorf("GetIncident(1) leaked address or failed to mark withheld: %s", detailJSON)
	}

	api.mustAckIncident(t, 1)
	if got := api.mustOpenIncidents(t); len(got) != 1 || got[0].State != admin.IncidentAcknowledged {
		t.Errorf("after ack: %+v", got)
	}
	// A canary's incident never expires on its own, and says so by staying open.
	api.mustResolveIncident(t, admin.ResolveIncidentRequest{ID: 1, As: admin.ResolutionFalsePositive})
	if got := api.mustOpenIncidents(t); len(got) != 0 {
		t.Errorf("after resolve: %+v", got)
	}

	// The next use opens a new incident, and revoking the canary for it resolves it.
	api.mustResetCanary(t, created.Canary.ID)
	use()
	got = api.mustWaitIncidents(t, "the next use opened no incident", func(l []admin.Incident) bool { return len(l) == 1 })
	if got[0].ID != 2 {
		t.Fatalf("incident = %+v, want a new one, 2", got[0])
	}
	_, err = api.RevokeKey(t.Context(), admin.ContainKeyRequest{ID: created.Canary.ID, IncidentID: 1})
	var ae *admin.Error
	if !errors.As(err, &ae) || ae.Code != admin.CodeConflict || !strings.Contains(ae.Message, "already resolved") {
		t.Errorf("revoking for a resolved incident: err = %v, want conflict already resolved", err)
	}
	api.mustRevokeKey(t, admin.ContainKeyRequest{ID: created.Canary.ID, IncidentID: 2})
	if got := api.mustOpenIncidents(t); len(got) != 0 {
		t.Errorf("after revoking for it: %+v", got)
	}

	// The audit log has every state change with the incident id.
	audit := api.mustListAudit(t, admin.AuditQuery{})
	for _, want := range []struct {
		action, actor string
		incidentID    int64
	}{
		{"incident.open", "system:detect", 2},
		{"incident.acknowledge", "owner", 1},
		{"incident.resolve", "owner", 1},
		{"key.revoke", "owner", 2},
	} {
		if !slices.ContainsFunc(audit.Entries, func(e admin.AuditEntry) bool {
			return e.Action == want.action && e.Actor == want.actor && (want.incidentID == 0 || e.IncidentID == want.incidentID)
		}) {
			t.Errorf("the audit log lacks %+v: %+v", want, audit.Entries)
		}
	}
	timeline := api.mustGetIncident(t, 2)
	if timeline.State != admin.IncidentResolved || timeline.Resolution != admin.ResolutionConfirmed ||
		!slices.ContainsFunc(timeline.Actions, func(a admin.AuditEntry) bool { return a.Action == "key.revoke" && a.TargetKind == "key" }) {
		t.Errorf("incident 2's timeline = %+v", timeline)
	}
}
