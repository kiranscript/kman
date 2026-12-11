package cli_test

import (
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/cli"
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
	wantNext(t, in.summaryOf(t, nil, true), "kman is ready", "kman dashboard")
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

// When the incidents cannot be listed, the summary says what it says without
// them: it must not drop the setup step that it would have given.
func TestTheSummaryKeepsTheSetupStepWhenTheIncidentsCannotBeListed(t *testing.T) {
	in := withOpenAI(t)
	in.kman(t, "key", "create", "my-app", "--upstream", "openai")
	api, err := url.Parse(in.url)
	if err != nil {
		t.Fatal(err)
	}
	proxy := httputil.NewSingleHostReverseProxy(api)
	broken := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/admin/v1/incidents" {
			http.Error(w, "boom", http.StatusInternalServerError)
			return
		}
		proxy.ServeHTTP(w, r)
	}))
	defer broken.Close()

	out := in.summaryOf(t, map[string]string{cli.URLEnv: broken.URL, cli.TokenEnv: in.owner}, true)
	wantNext(t, out, "kman is ready: 1 working key on 1 upstream.\nNo alert channel", "kman channel add ops --kind slack")
	if strings.Contains(out, "could not be listed") {
		t.Errorf("it blames the incident list for the whole summary:\n%s", out)
	}
}
