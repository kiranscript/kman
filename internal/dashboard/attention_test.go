package dashboard

import (
	"html"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/store"
)

// signedIn is a signed-in operator without a browser: the requests the
// dashboard's own page makes.
type signedIn struct {
	d      *live
	cookie *http.Cookie
}

func (d *live) operator() *signedIn {
	d.t.Helper()
	session, err := d.svc.SignInWithAdminToken(d.t.Context(), d.owner, nil, "127.0.0.1")
	if err != nil {
		d.t.Fatal(err)
	}
	return &signedIn{d: d, cookie: &http.Cookie{Name: d.dashboard().origin.cookieName(), Value: session}}
}

type answer struct {
	status int
	header http.Header
	body   string
}

func (o *signedIn) do(method, path string, form url.Values, headers ...string) answer {
	o.d.t.Helper()
	r, err := http.NewRequestWithContext(o.d.t.Context(), method, "http://"+o.d.addr+path, strings.NewReader(form.Encode()))
	if err != nil {
		o.d.t.Fatal(err)
	}
	r.Host = strings.TrimPrefix(o.d.url, "http://")
	r.AddCookie(o.cookie)
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	for i := 0; i < len(headers); i += 2 {
		r.Header.Set(headers[i], headers[i+1])
	}
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(r)
	if err != nil {
		o.d.t.Fatal(err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		o.d.t.Fatal(err)
	}
	return answer{resp.StatusCode, resp.Header, string(body)}
}

func (o *signedIn) get(path string) answer {
	o.d.t.Helper()
	return o.do("GET", path, nil)
}

// post is a change as the page's htmx makes it.
func (o *signedIn) post(path string, form url.Values) answer {
	o.d.t.Helper()
	return o.do("POST", path, form, "HX-Request", "true", "HX-Target", "pane", "Origin", o.d.url, "Sec-Fetch-Site", "same-origin")
}

// paneOf is what a whole page holds in its pane.
func paneOf(page string) string {
	_, pane, _ := strings.Cut(page, `<main id="pane" class="pane" tabindex="-1">`)
	pane, _, _ = strings.Cut(pane, "</main>")
	return pane
}

// inline elements sit within a line of text and add no space to it.
var inlineTags = regexp.MustCompile(`</?(?:bdi|time)(?:\s[^>]*)?>`)
var markupTags = regexp.MustCompile(`(?s)<[^>]*>`)

// words is what a piece of a page reads as.
func readable(fragment string) string {
	fragment = markupTags.ReplaceAllString(inlineTags.ReplaceAllString(fragment, ""), " ")
	return strings.Join(strings.Fields(html.UnescapeString(fragment)), " ")
}

var rowStart = regexp.MustCompile(`<li class="row-item[^"]*" id="row-attention-([^"]+)"`)

// rows are the attention list's, in order, as "id: what it reads".
func rows(page string) []string {
	_, list, _ := strings.Cut(page, `data-live-list="attention"`)
	_, list, _ = strings.Cut(list, ">")
	list, _, _ = strings.Cut(list, "</ul>")
	at := rowStart.FindAllStringSubmatchIndex(list, -1)
	var out []string
	for i, m := range at {
		end := len(list)
		if i+1 < len(at) {
			end = at[i+1][0]
		}
		out = append(out, list[m[2]:m[3]]+": "+readable(list[m[0]:end]))
	}
	return out
}

// checkRows holds each row to an id and the words it must read, in order.
func checkRows(t *testing.T, page string, want ...[]string) {
	t.Helper()
	got := rows(page)
	var ids, wantIDs []string
	for _, r := range got {
		id, _, _ := strings.Cut(r, ":")
		ids = append(ids, id)
	}
	for _, w := range want {
		wantIDs = append(wantIDs, w[0])
	}
	if !slices.Equal(ids, wantIDs) {
		t.Fatalf("rows %v, want %v:\n%s", ids, wantIDs, strings.Join(got, "\n"))
	}
	for i, w := range want {
		for _, words := range w[1:] {
			if !strings.Contains(got[i], words) {
				t.Errorf("row %s reads %q, without %q", w[0], got[i], words)
			}
		}
	}
}

func incidentRowID(i store.Incident) string { return "incident-" + strconv.FormatInt(i.ID, 10) }

func TestNeedsAttentionListsIncidentsMostSevereFirstThenKeysAtRiskThenResolved(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	d.upstream("github")
	api := d.key("api", "openai", safePolicy)
	web := d.key("web", "openai", safePolicy)
	d.key("safe", "openai", safePolicy)
	d.key("repo-bot", "github", `{"allowed_cidrs":["203.0.113.0/24"]}`) // not metered, so a cap is not missing
	worker := d.key("worker", "openai", `{}`)
	near := d.key("batch", "openai", safePolicy)
	d.spends(near.Key.ID, 9_100_000, 9_100_000)
	old := d.key("old", "openai", safePolicy)
	canary := d.canary("decoy", "the deploy repo's .env")

	low := d.fire(api.Key.ID, "new_network", store.SeverityLow, time.Hour, store.Evidence{})
	critical := d.fire(canary.Canary.ID, "canary", store.SeverityCritical, 2*time.Hour, store.Evidence{Detail: "Planted: the deploy repo's .env"})
	high := d.fire(web.Key.ID, "new_country", store.SeverityHigh, 3*time.Hour, newCountry("FR"))
	d.fire(web.Key.ID, "new_client", store.SeverityMedium, 3*time.Hour, newCountry("FR"))
	d.resolve(low.ID, "confirmed") // resolved later than the next, so it comes first
	gone := d.fire(old.Key.ID, "new_asn", store.SeverityMedium, 5*time.Hour, store.Evidence{})
	d.resolve(gone.ID, "false-positive")
	low = d.fire(api.Key.ID, "new_network", store.SeverityLow, time.Minute, store.Evidence{})
	if _, err := d.svc.AckIncident(d.asOwner(t.Context()), adminRef(high.ID)); err != nil {
		t.Fatal(err)
	}

	page := d.operator().get("/ui/")
	if page.status != 200 {
		t.Fatalf("Needs attention: %d", page.status)
	}
	checkRows(t, page.body,
		[]string{"group-incidents", "Open incidents"},
		[]string{incidentRowID(critical), "decoy", "Canary planted at the deploy repo's .env", "Critical", "Open"},
		[]string{incidentRowID(high), "web", "New country, new client", "2 detections", "High", "Acknowledged"},
		[]string{incidentRowID(low), "api", "New network", "1 detection", "Low", "Open"},
		[]string{"alerts-off"},
		[]string{"group-risk", "Keys at risk"},
		[]string{"key-" + worker.Key.ID, "worker", "Open to any address", "No spend cap", "At risk"},
		[]string{"key-" + near.Key.ID, "batch", "91% of its daily cap"},
		[]string{"group-resolved", "Recently resolved"},
		[]string{incidentRowID(gone), "old", "Resolved: false positive"},
		[]string{"incident-1", "api", "Resolved: confirmed"},
	)
	for _, id := range []string{"incident-1", incidentRowID(high)} {
		if !strings.Contains(page.body, `href="/ui/incidents/`+strings.TrimPrefix(id, "incident-")+`"`) {
			t.Errorf("no link to %s", id)
		}
	}
	if !strings.Contains(page.body, `href="/ui/keys/`+worker.Key.ID+`"`) {
		t.Error("no link to the key at risk")
	}
}

func TestNothingToAttendToSaysWhatIsWatched(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	a := d.key("a", "openai", safePolicy)
	b := d.key("b", "openai", safePolicy)
	d.spends(a.Key.ID, 1_230_000, 5_000_000)
	d.spends(b.Key.ID, 770_000, 770_000)
	d.canary("decoy", "a wiki page") // not a key of any app's
	d.channel("ops", "")
	o := d.operator()

	page := o.get("/ui/").body
	checkRows(t, page, []string{"all-clear", "Nothing needs attention", "Watching 2 keys and 1 canary · No request recorded yet"})
	d.called(b.Key.ID, "curl/8", 2*time.Minute)
	page = o.get("/ui/").body
	checkRows(t, page, []string{"all-clear", "Watching 2 keys and 1 canary", "last request 2 min ago"})

	said := readable(paneOf(page))
	for _, want := range []string{"Nothing needs attention", "Open incidents 0", "Active keys 2", "Spend today $2.00", "last request 2 min ago"} {
		if !strings.Contains(said, want) {
			t.Errorf("the pane lacks %q: %s", want, said)
		}
	}
}

func TestThePaneOfNeedsAttentionSumsUp(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	a := d.key("a", "openai", safePolicy)
	d.key("b", "openai", `{}`)
	incident := d.fire(a.Key.ID, "new_country", store.SeverityHigh, time.Minute, newCountry("FR"))

	page := d.operator().get("/ui/").body
	pane := paneOf(page)
	said := readable(pane)
	for _, want := range []string{"Open incidents 1", "Active keys 2", "Spend today $0.00"} {
		if !strings.Contains(said, want) {
			t.Errorf("the pane lacks %q: %s", want, said)
		}
	}
	if strings.Contains(said, "Nothing needs attention") {
		t.Error("an open incident is not all clear")
	}
	if !strings.Contains(pane, `href="/ui/incidents/`+strconv.FormatInt(incident.ID, 10)+`"`) {
		t.Error("no way from the summary to the incident")
	}
}

// A key at risk with an open incident is listed under its incident, not under
// Keys at risk, but it is still at risk: the gauge counts it, as the Keys page
// does. Found in the #164 usability walkthrough, where the demo's two keys at
// risk read "None at risk" here and "At risk 2" on the Keys page.
func TestTheGaugeCountsAKeyAtRiskWithAnOpenIncident(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	a := d.key("a", "openai", `{}`)
	d.fire(a.Key.ID, "new_country", store.SeverityHigh, time.Minute, newCountry("FR"))

	said := readable(paneOf(d.operator().get("/ui/").body))
	if strings.Contains(said, "None at risk") {
		t.Errorf("a key at risk reads as none: %s", said)
	}
	if !strings.Contains(said, "Active keys 1 1 at risk") {
		t.Errorf("the gauge does not count the key at risk: %s", said)
	}
}

// Before there is an upstream, the home page welcomes instead (upstreams_test.go).
func TestAnInstallWithNoKeySaysWhatToDoFirst(t *testing.T) {
	d := serveDashboard(t)
	d.channel("ops", "")
	d.upstream("openai")
	page := d.operator().get("/ui/").body
	checkRows(t, page, []string{"all-clear", "No key to watch yet", "Add an upstream, then create a key for your app."})
	said := readable(paneOf(page))
	for _, want := range []string{"Open incidents 0", "Active keys 0", "Spend today $0.00", "No key to watch yet"} {
		if !strings.Contains(said, want) {
			t.Errorf("the pane lacks %q: %s", want, said)
		}
	}
}
