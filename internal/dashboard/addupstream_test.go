package dashboard

import (
	"html"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

func (d *live) upstreams() []admin.Upstream {
	d.t.Helper()
	list, err := d.svc.ListUpstreams(d.asOwner(d.t.Context()))
	if err != nil {
		d.t.Fatal(err)
	}
	return list.Upstreams
}

// commandOn is the command a part of a page shows, as it reads.
func commandOn(fragment string) string {
	m := shownCommandCode.FindStringSubmatch(fragment)
	if m == nil {
		return ""
	}
	return html.UnescapeString(m[1])
}

// problemAt is what a page says next to a field, and whether the field is marked.
func problemAt(page, id, name string) (string, bool) {
	said := regexp.MustCompile(`(?s)<p class="field-error" id="` + id + `-error">(.*?)</p>`).FindStringSubmatch(page)
	if said == nil {
		return "", false
	}
	return readable(said[1]), regexp.MustCompile(`name="` + name + `"[^>]*aria-invalid="true"`).MatchString(page)
}

// stepStates are the states of the three steps of connecting a provider.
func stepStates(page string) []string {
	var out []string
	for _, m := range regexp.MustCompile(`<li class="step step-([a-z]+)"`).FindAllStringSubmatch(paneOf(page)+afterFragment(page), -1) {
		out = append(out, m[1])
	}
	return out
}

// afterFragment is the whole of an answer that has no page around its pane.
func afterFragment(page string) string {
	if strings.Contains(page, `<main id="pane"`) {
		return ""
	}
	return page
}

func TestAPresetProviderIsConnectedInThreeStepsEachSavedOnItsOwn(t *testing.T) {
	d := serveDashboard(t)
	o := d.operator()

	page := o.get("/ui/upstreams/new")
	if page.status != 200 {
		t.Fatalf("the page: %d", page.status)
	}
	pane := paneOf(page.body)
	checkReads(t, pane, "Connect a provider", "The upstream", "The provider’s key", "A key for your app",
		"Provider", "Name", "Base URL", "Custom provider", "Review", "Save step 1 first.", "Save steps 1 and 2 first.")
	if got := stepStates(page.body); !slices.Equal(got, []string{"current", "later", "later"}) {
		t.Errorf("steps %v", got)
	}
	// Each preset says what choosing it fills in.
	if !regexp.MustCompile(`<option value="openai" data-name="openai" data-url="https://api.openai.com/v1"[^>]*>OpenAI</option>`).MatchString(pane) {
		t.Error("choosing a preset cannot fill in its name and base URL")
	}
	if strings.Contains(pane, `type="password"`) {
		t.Error("the provider's key is asked for before there is an upstream")
	}

	// A preset chosen and nothing else typed takes its name and its base URL.
	review := o.post("/ui/upstreams/new", url.Values{"step": {"review"}, "preset": {"openai"}, "name": {""}, "base_url": {""}})
	if review.status != 200 {
		t.Fatalf("review: %d %s", review.status, readable(review.body))
	}
	c := confirmationOn(review.body)
	checkReads(t, c, "Add the upstream openai?", "OpenAI", "https://api.openai.com/v1", "refuses every other request",
		"What it does not touch", "Can it be undone?", "Add upstream")
	if got, want := commandOn(c), "kman upstream add openai --preset openai --no-credential"; got != want {
		t.Errorf("command %q, want %q", got, want)
	}
	if got := d.upstreams(); len(got) != 0 {
		t.Fatalf("reviewing added %v", got)
	}
	if got := review.header.Get("HX-Replace-Url"); got != "/ui/upstreams/new" {
		t.Errorf("the review is at %q", got)
	}

	saved := o.post("/ui/upstreams/new", formOf(review.body, "add-upstream-form"))
	if saved.status != 200 {
		t.Fatalf("add: %d %s", saved.status, readable(saved.body))
	}
	added := d.upstreams()
	if len(added) != 1 || added[0].Name != "openai" || added[0].Preset != "openai" || len(added[0].Credentials) != 0 {
		t.Fatalf("added %+v", added)
	}
	id := added[0].ID
	// The address now says which upstream, so a reload goes on from here.
	if got := saved.header.Get("HX-Replace-Url"); got != "/ui/upstreams/new/"+id {
		t.Errorf("the address becomes %q", got)
	}
	for name, body := range map[string]string{"the answer": saved.body, "a reload": o.get("/ui/upstreams/new/" + id).body} {
		if got := stepStates(body); !slices.Equal(got, []string{"done", "current", "later"}) {
			t.Errorf("%s: steps %v", name, got)
		}
		c = confirmationOn(body)
		checkReads(t, body, "openai", "https://api.openai.com/v1", "Save step 2 first.")
		checkReads(t, c, "Add the key from OpenAI", "Seals", "never shows it again", "Save credential")
		if got, want := commandOn(c), "kman credential add openai --upstream openai"; got != want {
			t.Errorf("%s: command %q, want %q", name, got, want)
		}
		if !regexp.MustCompile(`<input[^>]*name="secret"[^>]*type="password"[^>]*autocomplete="off"`).MatchString(c) {
			t.Errorf("%s: the key is not asked for in a masked field", name)
		}
		if !strings.Contains(c, `method="dialog"`) {
			t.Errorf("%s: the key can be sent without the page's script", name)
		}
	}

	const typed = "sk-first-run-credential-0123456789abcdWXYZ"
	secretForm := formOf(o.get("/ui/upstreams/new/"+id).body, "add-credential-form")
	secretForm.Set("secret", " "+typed+" ")
	path := "/ui/upstreams/new/" + id + "/credential"
	if got := o.do("POST", path, secretForm, "Origin", d.url, "Sec-Fetch-Site", "same-origin"); got.status != 400 || len(d.upstreams()[0].Credentials) != 0 {
		t.Fatalf("a plain form: %d", got.status)
	}
	saved = o.post(path, secretForm)
	if saved.status != 200 {
		t.Fatalf("credential: %d %s", saved.status, readable(saved.body))
	}
	if creds := d.upstreams()[0].Credentials; len(creds) != 1 || creds[0].Name != "openai" || creds[0].Last4 != "WXYZ" {
		t.Fatalf("credentials %+v", creds)
	}
	if got := saved.header.Get("HX-Replace-Url"); got != "/ui/upstreams/new/"+id {
		t.Errorf("the address becomes %q", got)
	}
	reloaded := o.get("/ui/upstreams/new/" + id).body
	for name, body := range map[string]string{"the answer": saved.body, "a reload": reloaded} {
		if strings.Contains(body, typed) {
			t.Fatalf("%s holds the provider's key", name)
		}
		if got := stepStates(body); !slices.Equal(got, []string{"done", "done", "current"}) {
			t.Errorf("%s: steps %v", name, got)
		}
		checkReads(t, body, "ends in WXYZ", "Name", "Expires", "Review")
	}
	if strings.Contains(d.log.String(), typed) {
		t.Fatal("the log holds the provider's key")
	}

	review = o.post("/ui/upstreams/new/"+id, url.Values{"step": {"review"}, "name": {"my-app"},
		"credential": {d.upstreams()[0].Credentials[0].ID}})
	c = confirmationOn(review.body)
	if got, want := commandOn(c), "kman key create my-app --upstream openai"; got != want {
		t.Errorf("command %q, want %q", got, want)
	}
	made := o.post("/ui/upstreams/new/"+id, formOf(review.body, "create-key-form"))
	if made.status != 200 {
		t.Fatalf("create: %d %s", made.status, readable(made.body))
	}
	keys, err := d.svc.ListKeys(d.asOwner(t.Context()), admin.KeyQuery{})
	if err != nil || len(keys.Keys) != 1 {
		t.Fatal(keys, err)
	}
	k := keys.Keys[0]
	waiting := "/ui/upstreams/new/" + id + "/" + k.ID
	if got := made.header.Get("HX-Replace-Url"); got != waiting {
		t.Errorf("the address becomes %q", got)
	}
	before, modal, found := strings.Cut(made.body, `<div id="modal"`)
	if !found {
		t.Fatal("no modal")
	}
	secret := secretValue.FindString(modal)
	checkReads(t, modal, "Your new key: my-app", "Shown once", "export OPENAI_API_KEY="+secret, "export OPENAI_BASE_URL=http://127.0.0.1:8080/v1")
	// The secret is nowhere but the modal: the page behind it, and every later
	// one, shows where it goes.
	for name, body := range map[string]string{"behind the modal": before, "a reload": o.get(waiting).body, "the flow's address": o.get("/ui/upstreams/new/" + id).body} {
		if secretValue.MatchString(body) {
			t.Errorf("%s shows the secret", name)
		}
		checkReads(t, body, "Waiting for your app’s first request…",
			"export OPENAI_API_KEY=<the key you saved when it was made>", "export OPENAI_BASE_URL=http://127.0.0.1:8080/v1")
		if got := stepStates(body); !slices.Equal(got, []string{"done", "done", "done"}) {
			t.Errorf("%s: steps %v", name, got)
		}
		if !strings.Contains(body, `href="/ui/keys/`+k.ID+`"`) {
			t.Errorf("%s: no link to the key", name)
		}
	}
	if got := d.actions(); !slices.Equal(got[len(got)-3:], []string{"owner upstream.create", "owner credential.create", "owner key.create"}) {
		t.Errorf("audited %v", got)
	}
}

func TestACustomProviderListsWhatItAllows(t *testing.T) {
	d := serveDashboard(t)
	o := d.operator()
	typed := url.Values{"step": {"review"}, "preset": {"custom"}, "name": {"local-llm"}, "base_url": {" http://127.0.0.1:9999/v1/ "},
		"paths": {"POST /v1/chat/completions\r\n\r\n  GET /v1/models  \r\n"}}
	review := o.post("/ui/upstreams/new", typed)
	if review.status != 200 {
		t.Fatalf("review: %d %s", review.status, readable(review.body))
	}
	c := confirmationOn(review.body)
	checkReads(t, c, "Add the upstream local-llm?", "http://127.0.0.1:9999/v1", "POST /v1/chat/completions", "GET /v1/models",
		"refuses every other request", "without encryption")
	want := "kman upstream add local-llm --host 127.0.0.1 --port 9999 --no-tls --path 'POST /v1/chat/completions' --path 'GET /v1/models' --sdk-base-path /v1 --no-credential"
	if got := commandOn(c); got != want {
		t.Errorf("command %q, want %q", got, want)
	}
	// Changing something goes back to the form as it was filled.
	change := formOf(review.body, "add-upstream-form")
	change.Set("change", "1")
	again := o.post("/ui/upstreams/new", change).body
	for _, kept := range []string{`value="local-llm"`, `value="http://127.0.0.1:9999/v1/"`, "GET /v1/models", `<option value="custom" data-name="" data-url="" selected`} {
		if !strings.Contains(again, kept) {
			t.Errorf("the form lost %s", kept)
		}
	}
	if got := o.post("/ui/upstreams/new", formOf(review.body, "add-upstream-form")); got.status != 200 {
		t.Fatalf("add: %d %s", got.status, readable(got.body))
	}
	u := d.upstreams()[0]
	if u.Preset != "" || u.Host != "127.0.0.1" || u.Port != 9999 || u.TLS || u.SDKBasePath != "/v1" || u.Profile != "generic" ||
		!slices.Equal(u.Paths, []string{"POST /v1/chat/completions", "GET /v1/models"}) {
		t.Errorf("added %+v", u)
	}
	// It names no variable for an SDK: its apps are told the base URL.
	d.credential("local-llm", "local-llm")
	k := d.key("app", "local-llm", `{}`)
	waiting := o.get("/ui/upstreams/new/" + u.ID + "/" + k.Key.ID).body
	checkReads(t, waiting, "base URL", "http://127.0.0.1:8080/v1", "Use the key you saved when it was made as the app’s API key.")
	if strings.Contains(readable(waiting), "placeholder") {
		t.Error("there is no placeholder to speak of")
	}
}

func TestAPresetAtAnotherAddressKeepsItsRules(t *testing.T) {
	d := serveDashboard(t)
	o := d.operator()
	review := o.post("/ui/upstreams/new", url.Values{"step": {"review"}, "preset": {"openai"}, "name": {"gateway"},
		"base_url": {"https://gw.example.com:8443/v1"}})
	c := confirmationOn(review.body)
	if got, want := commandOn(c), "kman upstream add gateway --preset openai --host gw.example.com --port 8443 --no-credential"; got != want {
		t.Errorf("command %q, want %q", got, want)
	}
	o.post("/ui/upstreams/new", formOf(review.body, "add-upstream-form"))
	u := d.upstreams()[0]
	if u.Preset != "openai" || u.Host != "gw.example.com" || u.Port != 8443 || !u.TLS || u.SDKBasePath != "/v1" || len(u.Paths) < 5 {
		t.Errorf("added %+v", u)
	}
}

func TestWhatIsWrongWithAnUpstreamIsSaidNextToItsField(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("anthropic")
	o := d.operator()
	custom := func(base, paths string) url.Values {
		return url.Values{"preset": {"custom"}, "name": {"mine"}, "base_url": {base}, "paths": {paths}}
	}
	for _, tc := range []struct {
		name  string
		typed url.Values
		field string
		reads string
	}{
		{"no provider", url.Values{"preset": {""}}, "preset", "Choose your provider, or Custom provider."},
		{"an unknown preset", url.Values{"preset": {"nope"}}, "preset", "Choose your provider, or Custom provider."},
		{"a name taken", url.Values{"preset": {"anthropic"}}, "name", "An upstream already has this name. Choose another."},
		{"a bad name", url.Values{"preset": {"openai"}, "name": {"My OpenAI"}}, "name", "use 1 to 63 of a-z"},
		{"a custom provider without a name", url.Values{"preset": {"custom"}, "base_url": {"https://a.example"}, "paths": {"GET /x"}}, "name", "Give it a name, such as my-provider."},
		{"no base URL", custom("", "GET /x"), "base_url", "Type the provider’s base URL, such as https://api.example.com/v1."},
		{"no scheme", custom("api.example.com/v1", "GET /v1/x"), "base_url", "Start it with https://"},
		{"another scheme", custom("ftp://api.example.com", "GET /x"), "base_url", "Start it with https://"},
		{"an address with a port and no scheme", custom("127.0.0.1:11434/v1", "GET /v1/x"), "base_url", "Start it with https://"},
		{"a query", custom("https://api.example.com/v1?key=abc", "GET /v1/x"), "base_url", "Leave out what follows ? or #."},
		{"a password", custom("https://me:hunter2@api.example.com", "GET /x"), "base_url", "Leave out the user name and password"},
		{"a bad host", custom("https://exa mple.com", "GET /x"), "base_url", "not a URL"},
		{"a bad port", custom("https://api.example.com:99999", "GET /x"), "base_url", "port"},
		{"nothing allowed", custom("https://api.example.com", " \n "), "paths", "List at least one request to allow, such as POST /v1/chat/completions."},
		{"a bad rule", custom("https://api.example.com", "GET /x\n/v1/y"), "paths", `/v1/y`},
		{"rules outside the base path", custom("https://api.example.com/v1", "POST /chat/completions"), "paths", "None of these is under /v1"},
		{"a preset on another path", url.Values{"preset": {"openai"}, "base_url": {"https://gw.example.com/openai/v1"}}, "base_url",
			"The OpenAI preset expects the path /v1. End the base URL with it, or choose Custom provider to allow other paths."},
	} {
		typed := url.Values{"step": {"review"}}
		for name, v := range tc.typed {
			typed[name] = v
		}
		got := o.post("/ui/upstreams/new", typed)
		if got.status != 400 || confirmationOn(got.body) != "" {
			t.Errorf("%s: %d", tc.name, got.status)
		}
		id := "upstream-" + strings.ReplaceAll(tc.field, "_", "-")
		said, marked := problemAt(got.body, id, tc.field)
		if !strings.Contains(said, tc.reads) || !marked {
			t.Errorf("%s: next to %s: %q (marked %v)", tc.name, tc.field, said, marked)
		}
		if strings.Contains(got.body, "hunter2") && tc.field == "base_url" && !strings.Contains(tc.name, "password") {
			t.Errorf("%s: echoed", tc.name)
		}
	}
	if got := d.upstreams(); len(got) != 1 {
		t.Errorf("added %v", got)
	}
	// A name taken is said at once, beside what else is wrong.
	both := o.post("/ui/upstreams/new", url.Values{"step": {"review"}, "preset": {"custom"}, "name": {"anthropic"}, "base_url": {"api.example.com"}, "paths": {"GET /x"}})
	if said, _ := problemAt(both.body, "upstream-name", "name"); !strings.Contains(said, "already has this name") {
		t.Errorf("a name taken, with a bad base URL: %q", said)
	}

	// What only adding finds out keeps what was typed.
	got := o.post("/ui/upstreams/new", url.Values{"step": {"create"}, "preset": {"anthropic"}, "name": {"anthropic"}, "base_url": {""}})
	checkReads(t, got.body, "That was not done", "already")
	if got.status != 409 || !strings.Contains(got.body, `value="anthropic"`) {
		t.Errorf("refused: %d %s", got.status, readable(got.body))
	}
}

// A password typed into the base URL is not sent back, however the rest of it
// is written.
func TestAPasswordInABaseURLIsNotShownAgain(t *testing.T) {
	d := serveDashboard(t)
	o := d.operator()
	for _, typed := range []string{"https://me:hunter2@api.example.com", "me:hunter2@api.example.com", "https:me:hunter2@api.example.com",
		"//me:hunter2@api.example.com", "https://me:hunter2@exa mple.com", "https://api.example.com/?key=hunter2", "https://api.example.com/#hunter2",
		"api.example.com?key=hunter2", "ftp://me:hunter2@api.example.com"} {
		for _, step := range []string{"review", "create"} {
			got := o.post("/ui/upstreams/new", url.Values{"step": {step}, "preset": {"custom"}, "name": {"mine"}, "base_url": {typed}, "paths": {"GET /x"}})
			if got.status != 400 || strings.Contains(got.body, "hunter2") {
				t.Errorf("%s, %s: %d, shown again: %v", step, typed, got.status, strings.Contains(got.body, "hunter2"))
			}
		}
	}
}

func TestWhatIsWrongWithACredentialIsSaidNextToItsFieldAndItIsNeverShown(t *testing.T) {
	d := serveDashboard(t)
	u, err := d.svc.AddUpstream(d.asOwner(t.Context()), admin.AddUpstreamRequest{Preset: "twilio"})
	if err != nil {
		t.Fatal(err)
	}
	o := d.operator()
	page := o.get("/ui/upstreams/new/" + u.ID).body
	// Basic auth takes both halves, and the field says so before anything is typed.
	checkReads(t, confirmationOn(page), "user name and password", "user:password")
	path := "/ui/upstreams/new/" + u.ID + "/credential"
	for _, tc := range []struct{ name, secret, reads string }{
		{"nothing", "   ", "Paste the key from the provider."},
		{"one half", "only-the-token-0123456789", "user:password"},
		{"two lines", "AC123:tok\r\nen-0123456789", "line break"},
		{"far too long", "AC123:" + strings.Repeat("k", 17<<10), "longer than any key"},
	} {
		form := formOf(page, "add-credential-form")
		form.Set("secret", tc.secret)
		got := o.post(path, form)
		said, marked := problemAt(got.body, "credential-secret", "secret")
		if got.status != 400 || !strings.Contains(said, tc.reads) || !marked {
			t.Errorf("%s: %d %q %v", tc.name, got.status, said, marked)
		}
		if s := strings.TrimSpace(tc.secret); s != "" && (strings.Contains(got.body, s) || strings.Contains(got.body, "0123456789")) {
			t.Errorf("%s: what was typed came back", tc.name)
		}
	}
	if creds := d.upstreams()[0].Credentials; len(creds) != 0 {
		t.Errorf("saved %v", creds)
	}
}

// A credential's name is the upstream's, or the next one free.
func TestAFirstCredentialTakesAFreeName(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("anthropic")
	d.credential("openai", "anthropic")
	u, err := d.svc.AddUpstream(d.asOwner(t.Context()), admin.AddUpstreamRequest{Preset: "openai"})
	if err != nil {
		t.Fatal(err)
	}
	o := d.operator()
	page := o.get("/ui/upstreams/new/" + u.ID).body
	if got, want := commandOn(confirmationOn(page)), "kman credential add openai-2 --upstream openai"; got != want {
		t.Errorf("command %q, want %q", got, want)
	}
}

func TestTheFirstRequestIsWaitedForUntilOneGetsThrough(t *testing.T) {
	d := serveDashboard(t)
	u := d.upstream("openai")
	k := d.key("my-app", "openai", `{}`)
	o := d.operator()
	path := "/ui/upstreams/new/" + u.ID + "/" + k.Key.ID
	status := func() string {
		t.Helper()
		page := o.get(path).body
		_, region, _ := strings.Cut(page, `data-live-status="first-request"`)
		region, _, _ = strings.Cut(region, `data-after-status`)
		return "<div" + region
	}
	event := func(ago time.Duration, kind, client string, status int, code string) {
		t.Helper()
		d.events(store.EventRow{Time: time.Now().Add(-ago), Kind: kind, KeyID: k.Key.ID, Client: client, Operation: "POST /v1/chat/completions", Status: status, BlockedCode: code})
	}
	checkReads(t, status(), "Waiting for your app’s first request…")

	event(5*time.Minute, "blocked", "curl/8", 403, "path_not_allowed")
	said := status()
	checkReads(t, said, "Still waiting", "kman refused a request", "path_not_allowed", "POST /v1/chat/completions", "base URL")

	event(4*time.Minute, "request", "curl/8", 401, "")
	checkReads(t, status(), "Still waiting", "openai answered 401", "did not accept its key")

	event(3*time.Minute, "request", "openai-python/1", 200, "")
	event(2*time.Minute, "request", "openai-node/6", 200, "")
	event(time.Minute, "blocked", "curl/8", 403, "path_not_allowed")
	said = status()
	checkReads(t, said, "Working: first request from openai-python/1 at")
	if strings.Contains(readable(said), "Waiting") || !strings.Contains(said, `href="/ui/keys/`+k.Key.ID+`"`) {
		t.Errorf("working: %s", readable(said))
	}
	at := time.Now().Add(-3 * time.Minute).UTC().Format("15:04")
	if !strings.Contains(said, at) || !strings.Contains(said, "data-clock") {
		t.Errorf("no time of the request (%s): %s", at, said)
	}
}

// A request refused for the cap may be a key's first, with nothing spent (#225).
func TestARequestRefusedForTheCapIsNotSaidToHaveReachedIt(t *testing.T) {
	d := serveDashboard(t)
	u := d.upstream("openai")
	k := d.key("my-app", "openai", `{"daily_cap_micro":100}`)
	d.events(store.EventRow{Time: time.Now(), Kind: "blocked", KeyID: k.Key.ID, Client: "curl/8",
		Operation: "POST /v1/chat/completions", Status: 403, BlockedCode: "spend_cap_reached"})
	o := d.operator()
	for path, want := range map[string]string{
		"/ui/upstreams/new/" + u.ID + "/" + k.Key.ID: "That request would take the key over its spend cap.",
		"/ui/feed": "Refused: the request would take the key over its spend cap",
	} {
		said := readable(o.get(path).body)
		if !strings.Contains(said, want) || strings.Contains(said, "reached its spend cap") {
			t.Errorf("%s: want %q: %s", path, want, said)
		}
	}
}

func TestASetupAddressThatLeadsNowhereSaysSo(t *testing.T) {
	d := serveDashboard(t)
	u := d.upstream("openai")
	d.upstream("anthropic")
	other := d.key("other", "anthropic", `{}`)
	o := d.operator()
	for _, path := range []string{"/ui/upstreams/new/up_nothing", "/ui/upstreams/new/" + u.ID + "/" + other.Key.ID,
		"/ui/upstreams/new/" + u.ID + "/nokey", "/ui/upstreams/new/" + u.ID + "/a/b"} {
		if got := o.get(path); got.status != 404 {
			t.Errorf("%s: %d", path, got.status)
		}
	}
}
