package dashboard

import (
	"net/http"
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/store"
)

const demoDir = "/tmp/kman-demo-4821"

// demoDashboard is a dashboard that says it is kman demo.
func demoDashboard(t *testing.T) *live {
	t.Helper()
	return serveDashboard(t, func(s *Server) { s.demo = &Demo{ConfigDir: demoDir} })
}

func (d *live) plainGet(path string) answer {
	d.t.Helper()
	r, err := http.NewRequestWithContext(d.t.Context(), "GET", "http://"+d.addr+path, nil)
	if err != nil {
		d.t.Fatal(err)
	}
	r.Host = strings.TrimPrefix(d.url, "http://")
	resp, err := http.DefaultClient.Do(r)
	if err != nil {
		d.t.Fatal(err)
	}
	defer resp.Body.Close()
	var b strings.Builder
	buf := make([]byte, 4096)
	for {
		n, err := resp.Body.Read(buf)
		b.Write(buf[:n])
		if err != nil {
			break
		}
	}
	return answer{resp.StatusCode, resp.Header, b.String()}
}

func TestEveryDemoPageSaysItIsADemo(t *testing.T) {
	d := demoDashboard(t)
	d.upstream("openai")
	k := d.key("web", "openai", safePolicy)
	incident := d.fire(k.Key.ID, "new_country", store.SeverityHigh, 0, newCountry("FR"))
	o := d.operator()
	pages := map[string]string{
		"the sign-in page":   d.plainGet("/ui/login").body,
		"the expired link":   d.plainGet("/ui/login/" + strings.Repeat("x", 43)).body,
		"Needs attention":    o.get("/ui/").body,
		"an incident":        o.get(incidentPath(incident.ID)).body,
		"a key":              o.get("/ui/keys/" + k.Key.ID).body,
		"a missing page":     o.get("/ui/nothing-here").body,
		"the live feed":      o.get("/ui/feed").body,
		"an htmx fragment":   o.do("GET", "/ui/keys", nil, "HX-Request", "true", "HX-Target", "workspace").body,
		"the audit log":      o.get("/ui/audit").body,
		"the paste fallback": d.plainGet("/ui/login").body,
	}
	for name, page := range pages {
		if strings.Contains(name, "fragment") {
			continue // the banner is in the document around the fragment
		}
		if !strings.Contains(page, `demo-banner`) || !strings.Contains(readable(page), "DEMO") {
			t.Errorf("%s carries no DEMO banner", name)
		}
	}
	if !strings.Contains(readable(pages["Needs attention"]), "Mock upstream, fake data") {
		t.Error("the banner does not say what is fake")
	}
}

func TestADashboardThatIsNotTheDemoHasNoBanner(t *testing.T) {
	d := serveDashboard(t)
	if page := d.operator().get("/ui/").body; strings.Contains(page, "demo-banner") || strings.Contains(page, "--config-dir") {
		t.Error("a real dashboard looks like the demo")
	}
}

// A command copied from the demo to a terminal must reach the demo's install,
// and never one the operator runs.
func TestEveryCommandTheDemoShowsNamesTheDemosInstall(t *testing.T) {
	d := demoDashboard(t)
	d.upstream("openai")
	k := d.key("web", "openai", safePolicy)
	incident := d.fire(k.Key.ID, "new_country", store.SeverityHigh, 0, newCountry("FR"))
	o := d.operator()
	for name, page := range map[string]string{
		"the incident":  o.get(incidentPath(incident.ID)).body,
		"its ack":       o.get(incidentPath(incident.ID) + "/ack").body,
		"the sign-in":   d.plainGet("/ui/login").body,
		"the key":       o.get("/ui/keys/" + k.Key.ID).body,
		"revoke it":     o.get("/ui/keys/" + k.Key.ID + "/revoke").body,
		"sign in again": o.get("/ui/nothing-here").body,
	} {
		for _, line := range commandLines(page) {
			if !strings.HasPrefix(line, "kman ") {
				continue
			}
			if !strings.HasSuffix(line, " --config-dir "+demoDir) {
				t.Errorf("%s shows %q, which would reach the reader's own install", name, line)
			}
		}
	}
	if len(commandLines(o.get(incidentPath(incident.ID)).body)) == 0 {
		t.Fatal("the incident shows no command: the test looks at nothing")
	}
	// The attribute the page's script copies for signing in again says it too.
	if !strings.Contains(o.get("/ui/").body, `data-command="kman dashboard --config-dir `+demoDir+`"`) {
		t.Error("the sign-in command the page keeps for a session that ends does not name the demo's install")
	}
}

func commandLines(page string) []string {
	var out []string
	rest := page
	for {
		_, after, ok := strings.Cut(rest, `<code data-copy-source>`)
		if !ok {
			return out
		}
		line, tail, _ := strings.Cut(after, "</code>")
		out = append(out, strings.ReplaceAll(line, "&#39;", "'"))
		rest = tail
	}
}

// The first thing the demo says is where to look.
func TestTheDemoLeadsToTheDecoyKeysIncidentUntilAnIncidentIsOpened(t *testing.T) {
	d := demoDashboard(t)
	d.upstream("openai")
	web := d.key("web", "openai", safePolicy)
	d.fire(web.Key.ID, "new_country", store.SeverityHigh, 0, newCountry("FR"))
	canary := d.canary("decoy", "the .env of the billing repository")
	used := d.useCanary(canary.Canary.ID, newCountry("NL"))
	o := d.operator()

	home := readable(paneOf(o.get("/ui/").body))
	if !strings.Contains(home, "A decoy key was just used from") || !strings.Contains(home, "NL") {
		t.Fatalf("the demo's first screen does not lead to the decoy key's use:\n%s", home)
	}
	if strings.Contains(home, "Nothing needs attention") {
		t.Errorf("the first screen of a demo with three open incidents says nothing needs attention:\n%s", home)
	}
	if !strings.Contains(paneOf(o.get("/ui/").body), `href="`+incidentPath(used.ID)+`"`) {
		t.Error("the guide does not link to the canary's incident")
	}
	// Looking at something else does not end it.
	o.get("/ui/keys/" + web.Key.ID)
	if !strings.Contains(readable(paneOf(o.get("/ui/").body)), "A decoy key was just used") {
		t.Error("the guide went before an incident was opened")
	}
	// Opening any incident does.
	o.get(incidentPath(used.ID))
	if home := readable(paneOf(o.get("/ui/").body)); strings.Contains(home, "A decoy key was just used") {
		t.Errorf("the guide stays after an incident was opened:\n%s", home)
	}
}

func TestTheGuideNeedsACanaryIncidentAndADemo(t *testing.T) {
	d := demoDashboard(t)
	d.upstream("openai")
	web := d.key("web", "openai", safePolicy)
	d.fire(web.Key.ID, "new_country", store.SeverityHigh, 0, newCountry("FR"))
	if home := readable(paneOf(d.operator().get("/ui/").body)); strings.Contains(home, "decoy key") {
		t.Errorf("the guide names a decoy key nobody used:\n%s", home)
	}
	real := serveDashboard(t)
	real.upstream("openai")
	canary := real.canary("decoy", "somewhere")
	real.useCanary(canary.Canary.ID, newCountry("NL"))
	if home := readable(paneOf(real.operator().get("/ui/").body)); strings.Contains(home, "A decoy key was just used") {
		t.Error("a real dashboard guides the operator as the demo does")
	}
}
