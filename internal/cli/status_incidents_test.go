package cli_test

import (
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

func TestTheSummaryLeadsWithAnOpenIncident(t *testing.T) {
	in, _ := withIncident(t)
	in.withDashboard(t)
	out := in.summaryOf(t, nil, true)
	want := "kman has 1 open incident: high, key my-app.\nNext: kman dashboard --next /ui/incidents/1\n"
	if !strings.HasPrefix(out, want) {
		t.Errorf("want the summary to begin\n%s\nnot:\n%s", want, out)
	}
	if strings.Contains(out, "kman is ready") || strings.Contains(out, "203.0.113") {
		t.Errorf("it also says:\n%s", out)
	}

	in.kman(t, "incident", "ack", "1")
	if out := in.summaryOf(t, nil, true); !strings.HasPrefix(out, want) {
		t.Errorf("an acknowledged incident is still open:\n%s", out)
	}
	in.kman(t, "incident", "resolve", "1")
	in.kmanIn(t, hookURL+"\n", "channel", "add", "ops", "--kind", "slack")
	wantNext(t, in.summaryOf(t, nil, true), "kman is ready", "kman key list")
}

func TestTheSummaryNamesTheMostSevereIncidentAndWithoutADashboardIncidentShow(t *testing.T) {
	in, _ := withIncident(t)
	in.now = func() time.Time { return t0 }
	var c admin.CreatedCanary
	in.kmanJSON(t, &c, "canary", "create", "--planted", "the deploy repo's .env")
	in.detect(t, c.Canary.ID, "canary", store.SeverityCritical, store.Evidence{})
	var other admin.CreatedKey
	in.kmanJSON(t, &other, "key", "create", "cron", "--upstream", "openai")
	in.detect(t, other.Key.ID, "new_asn", store.SeverityLow, store.Evidence{ASN: 1})

	wantNext(t, in.summaryOf(t, nil, true),
		"kman has 3 open incidents, the most severe: critical, canary planted at the deploy repo's .env.",
		"kman incident show 2")
}

// An incident matters more than the next step of setting up.
func TestTheSummaryLeadsWithAnIncidentBeforeAKeyWorks(t *testing.T) {
	in, k := withIncident(t)
	in.kman(t, "key", "disable", k.ID)
	wantNext(t, in.summaryOf(t, nil, true), "kman has 1 open incident: high, key my-app.", "kman incident show 1")
}
