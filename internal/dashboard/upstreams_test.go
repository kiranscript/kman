package dashboard

import (
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
)

// linksIn are the addresses a part of a page links to, in order.
func linksIn(fragment string) []string {
	var out []string
	for _, m := range regexp.MustCompile(`<a [^>]*href="([^"]*)"`).FindAllStringSubmatch(fragment, -1) {
		out = append(out, m[1])
	}
	return out
}

func TestAFreshInstallOpensOnAWelcomeThatConnectsAProvider(t *testing.T) {
	d := serveDashboard(t)
	o := d.operator()
	page := o.get("/ui/")
	pane := paneOf(page.body)
	checkReads(t, pane, "Welcome to kman",
		"kman keeps your provider’s API key and gives each of your apps a key of its own.",
		"It watches where every key is used, so that a leaked one can be stopped without touching the others.",
		"Connect a provider")
	// One button, and nothing else to choose between.
	_, welcome, _ := strings.Cut(pane, `class="welcome"`)
	welcome, _, _ = strings.Cut(welcome, "</div>")
	if got := linksIn(pane); !slices.Equal(got, []string{"/ui/upstreams/new"}) || !strings.Contains(welcome, `href="/ui/upstreams/new"`) || strings.Contains(welcome, "<button") {
		t.Errorf("the welcome offers %v", got)
	}
	// The rail still works.
	for _, path := range []string{"/ui/keys", "/ui/upstreams", "/ui/feed", "/ui/audit"} {
		if !strings.Contains(page.body, `href="`+path+`"`) {
			t.Errorf("the rail has no %s", path)
		}
		if got := o.get(path); got.status != 200 {
			t.Errorf("%s: %d", path, got.status)
		}
	}

	d.upstream("openai")
	pane = paneOf(o.get("/ui/").body)
	if strings.Contains(pane, "Welcome to kman") {
		t.Error("an install with an upstream is still welcomed")
	}
	checkReads(t, pane, "Right now")
}

func TestTheUpstreamListSaysWhatEachOneStillNeeds(t *testing.T) {
	d := serveDashboard(t)
	o := d.operator()
	page := o.get("/ui/upstreams")
	checkReads(t, page.body, "No upstreams yet", "Connect a provider", "kman upstream add openai --preset openai")
	if !strings.Contains(paneOf(page.body), `href="/ui/upstreams/new"`) {
		t.Error("no way to add one")
	}

	d.upstream("openai")
	d.key("web", "openai", safePolicy)
	d.key("worker", "openai", safePolicy)
	d.upstream("anthropic")
	if _, err := d.svc.AddUpstream(d.asOwner(t.Context()), admin.AddUpstreamRequest{Preset: "groq"}); err != nil {
		t.Fatal(err)
	}
	page = o.get("/ui/upstreams")
	ids, read := rowsOf(page.body, "upstreams")
	if len(ids) != 3 {
		t.Fatalf("rows %v", read)
	}
	var said []string
	for _, id := range ids {
		said = append(said, read[id])
	}
	for i, want := range [][]string{
		{"anthropic", "api.anthropic.com", "No key yet"},
		{"groq", "api.groq.com", "No credential"},
		{"openai", "api.openai.com", "2 keys"},
	} {
		for _, w := range want {
			if !strings.Contains(said[i], w) {
				t.Errorf("row %d reads %q, without %q", i, said[i], w)
			}
		}
	}
	for _, name := range []string{"openai", "anthropic", "groq"} {
		if !strings.Contains(page.body, `href="/ui/upstreams/`+name+`"`) {
			t.Errorf("no link to %s", name)
		}
	}
	pane := paneOf(page.body)
	checkReads(t, pane, "Upstreams", "Connect a provider")
	if !strings.Contains(pane, `href="/ui/upstreams/new"`) {
		t.Error("no way to add another")
	}
}

func TestAnUpstreamsPageShowsItsCredentialAndTheKeysThatUseIt(t *testing.T) {
	d := serveDashboard(t)
	u := d.upstream("openai")
	d.credential("openai-eu", "openai")
	onCredential := func(name, credential string) admin.CreatedKey {
		k, err := d.svc.CreateKey(d.asOwner(t.Context()), admin.CreateKeyRequest{Name: name, Upstream: "openai", Credential: credential})
		if err != nil {
			t.Fatal(err)
		}
		return k
	}
	web, other, gone := onCredential("web", "openai-prod"), onCredential("eu-app", "openai-eu"), onCredential("old", "openai-prod")
	if _, err := d.svc.RevokeKey(d.asOwner(t.Context()), containRequest(gone.Key.ID)); err != nil {
		t.Fatal(err)
	}
	// One credential's secret was replaced since it was added.
	next := admin.Secret("sk-replaced-credential-0123456789-wxyz")
	if _, err := d.svc.UpdateCredential(d.asOwner(t.Context()), admin.CredentialUpdate{Ref: "openai-eu", Secret: &next}); err != nil {
		t.Fatal(err)
	}
	o := d.operator()
	page := o.get("/ui/upstreams/openai")
	if page.status != 200 {
		t.Fatalf("%d", page.status)
	}
	pane := paneOf(page.body)
	checkReads(t, pane, "openai", "OpenAI", "https://api.openai.com/v1",
		"openai-prod", "ends in 6789", "Added just now",
		"openai-eu", "ends in wxyz", "Replaced just now",
		"web", "eu-app", "old", "Revoked",
		"This credential leaked…",
		"Base URL for your apps", "http://127.0.0.1:8080/v1",
		"Allowed requests", "POST /v1/chat/completions",
		"kman upstream show openai")
	if strings.Contains(page.body, worldSecret) || strings.Contains(page.body, string(next)) {
		t.Fatal("the page shows a credential")
	}
	// Each key is under its own credential, and links to its page.
	first, second := strings.Index(pane, ">openai-eu<"), strings.Index(pane, ">openai-prod<")
	if first < 0 || second < 0 || first > second {
		t.Fatalf("the credentials: %d %d", first, second)
	}
	eu, prod := pane[first:second], pane[second:]
	if !strings.Contains(eu, `href="/ui/keys/`+other.Key.ID+`"`) || strings.Contains(eu, `href="/ui/keys/`+web.Key.ID+`"`) {
		t.Error("the eu credential lists the wrong keys")
	}
	if !strings.Contains(prod, `href="/ui/keys/`+web.Key.ID+`"`) {
		t.Error("the prod credential does not list its key")
	}
	for _, c := range []string{u.Credentials[0].ID} {
		if !strings.Contains(pane, `href="/ui/upstreams/openai/compromise/`+c+`"`) {
			t.Error("no way to answer a leak of the credential")
		}
	}
	// It loads whole at its address, with its row marked in the list.
	if !strings.Contains(page.body, `aria-label="Sections"`) || !strings.Contains(page.body, `aria-labelledby="list-title-upstreams"`) {
		t.Error("the page is not whole")
	}
	// The same page by id.
	checkReads(t, paneOf(o.get("/ui/upstreams/"+u.ID).body), "openai-prod")

	missing := o.get("/ui/upstreams/nothing")
	if missing.status != 404 {
		t.Errorf("an unknown upstream: %d", missing.status)
	}
	checkReads(t, missing.body, "No such upstream", "kman upstream list")
}

func TestAHalfAddedUpstreamSaysWhatComesNext(t *testing.T) {
	d := serveDashboard(t)
	o := d.operator()
	u, err := d.svc.AddUpstream(d.asOwner(t.Context()), admin.AddUpstreamRequest{Preset: "openai"})
	if err != nil {
		t.Fatal(err)
	}
	pane := paneOf(o.get("/ui/upstreams/openai").body)
	checkReads(t, pane, "No credential yet", "Add its credential")
	if !strings.Contains(pane, `href="/ui/upstreams/new/`+u.ID+`"`) || strings.Contains(pane, "This credential leaked") {
		t.Errorf("without a credential: %s", readable(pane))
	}
	d.credential("openai", "openai")
	pane = paneOf(o.get("/ui/upstreams/openai").body)
	checkReads(t, pane, "No key uses it yet", "Create its first key")
	if !strings.Contains(pane, `href="/ui/upstreams/new/`+u.ID+`"`) {
		t.Error("no way to the first key")
	}
}

// An upstream may be named like the form's address, and must stay reachable.
func TestAnUpstreamNamedLikeAFormIsStillReachable(t *testing.T) {
	d := serveDashboard(t)
	u, err := d.svc.AddUpstream(d.asOwner(t.Context()), admin.AddUpstreamRequest{Name: "new", Preset: "openai",
		Credential: &admin.NewCredential{Secret: worldSecret}})
	if err != nil {
		t.Fatal(err)
	}
	d.key("web", "new", safePolicy)
	o := d.operator()
	list := o.get("/ui/upstreams").body
	if !strings.Contains(list, `href="/ui/upstreams/`+u.ID+`"`) {
		t.Fatalf("the list does not lead to it by id: %v", linksIn(list))
	}
	pane := paneOf(o.get("/ui/upstreams/" + u.ID).body)
	checkReads(t, pane, "new", "This credential leaked…")
	if !strings.Contains(pane, `href="/ui/upstreams/`+u.ID+`/compromise/`) {
		t.Error("its actions are not under its id")
	}
	// The form is at its own address, and the audit log leads to the upstream.
	checkReads(t, paneOf(o.get("/ui/upstreams/new").body), "Connect a provider")
	audit := o.get("/ui/audit").body
	if strings.Contains(audit, `href="/ui/upstreams/new"`) || !strings.Contains(audit, `href="/ui/upstreams/`+u.ID+`"`) {
		t.Errorf("the audit log links it as %v", linksIn(audit))
	}
}
