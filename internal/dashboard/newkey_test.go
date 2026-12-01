package dashboard

import (
	"html"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
)

var hiddenField = regexp.MustCompile(`<input type="hidden" name="([^"]*)" value="([^"]*)"`)

// formOf is what a form of the page would send, as it stands.
func formOf(page, id string) url.Values {
	_, form, _ := strings.Cut(page, `id="`+id+`"`)
	form, _, _ = strings.Cut(form, "</form>")
	values := url.Values{}
	for _, f := range hiddenField.FindAllStringSubmatch(form, -1) {
		values.Add(f[1], html.UnescapeString(f[2]))
	}
	return values
}

func (d *live) keyNames() []string {
	d.t.Helper()
	list, err := d.svc.ListKeys(d.asOwner(d.t.Context()), admin.KeyQuery{})
	if err != nil {
		d.t.Fatal(err)
	}
	var names []string
	for _, k := range list.Keys {
		names = append(names, k.Name)
	}
	return names
}

func (d *live) credential(name, upstream string) {
	d.t.Helper()
	if _, err := d.svc.AddCredential(d.asOwner(d.t.Context()), admin.AddCredentialRequest{Name: name, Upstream: upstream, Secret: worldSecret}); err != nil {
		d.t.Fatal(err)
	}
}

func TestCreatingAKeyIsReviewedThenShownOnceWithTheLinesForTheApp(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	d.upstream("anthropic")
	o := d.operator()

	page := o.get("/ui/keys/new")
	if page.status != 200 {
		t.Fatalf("the form: %d", page.status)
	}
	pane := paneOf(page.body)
	checkReads(t, pane, "Create a key", "Name", "Upstream", "openai", "anthropic", "Expires", "Note", "Tags", "Review")
	for _, field := range []string{`name="name"`, `name="credential"`, `name="ttl"`, `name="note"`, `name="tags"`} {
		if !strings.Contains(pane, field) {
			t.Errorf("the form has no %s", field)
		}
	}
	// An upstream with one credential is chosen by its name alone.
	if strings.Contains(pane, "openai-prod") {
		t.Error("the form asks which credential where there is one")
	}
	credential := regexp.MustCompile(`<option value="(cr_[^"]+)"[^>]*>anthropic</option>`).FindStringSubmatch(pane)
	if credential == nil {
		t.Fatalf("no choice of anthropic: %s", pane)
	}

	typed := url.Values{"step": {"review"}, "name": {" web "}, "credential": {credential[1]}, "ttl": {"7d"}, "note": {"the web app"}, "tags": {"team:web, prod"}}
	review := o.post("/ui/keys/new", typed)
	if review.status != 200 {
		t.Fatalf("review: %d %s", review.status, readable(review.body))
	}
	c := confirmationOn(review.body)
	checkReads(t, c, "Create the key web?", "forwards to anthropic", "after 7 days", "open to any address", "no spend cap",
		"What it does not touch", "Can it be undone?", "Create key")
	if m := shownCommandCode.FindStringSubmatch(c); m == nil || html.UnescapeString(m[1]) != "kman key create web --upstream anthropic --ttl 7d --note 'the web app' --tag team:web --tag prod" {
		t.Errorf("command %q", m)
	}
	if !strings.Contains(c, `method="dialog"`) {
		t.Error("a secret can be had without the page's script")
	}
	if names := d.keyNames(); len(names) != 0 {
		t.Fatalf("reviewing made %v", names)
	}

	// The review, and what is wrong with a form, are at the form's address.
	if got := review.header.Get("HX-Replace-Url"); got != "/ui/keys/new" {
		t.Errorf("the review is at %q", got)
	}
	form := formOf(review.body, "create-key-form")
	// Changing something goes back to the form as it was filled.
	change := url.Values{"change": {"1"}}
	for name, v := range form {
		change[name] = v
	}
	again := o.post("/ui/keys/new", change).body
	for _, kept := range []string{`value="web"`, `value="the web app"`, `value="team:web, prod"`, `<option value="7d" selected`, `<option value="` + credential[1] + `" selected`} {
		if !strings.Contains(again, kept) {
			t.Errorf("the form lost %s", kept)
		}
	}

	if got := o.do("POST", "/ui/keys/new", form, "Origin", d.url, "Sec-Fetch-Site", "same-origin"); got.status != 400 || len(d.keyNames()) != 0 {
		t.Fatalf("a plain form: %d, made %v", got.status, d.keyNames())
	}
	made := o.post("/ui/keys/new", form)
	if made.status != 200 {
		t.Fatalf("create: %d %s", made.status, readable(made.body))
	}
	keys, err := d.svc.ListKeys(d.asOwner(t.Context()), admin.KeyQuery{})
	if err != nil || len(keys.Keys) != 1 {
		t.Fatal(keys, err)
	}
	k := keys.Keys[0]
	if k.Name != "web" || k.Upstream != "anthropic" || k.Note != "the web app" || !slices.Equal(k.Tags, []string{"team:web", "prod"}) {
		t.Errorf("made %+v", k)
	}
	before, modal, found := strings.Cut(made.body, `<div id="modal"`)
	if !found {
		t.Fatal("no modal")
	}
	secret := secretValue.FindString(modal)
	if !strings.HasPrefix(secret, "kmn_"+k.ID+"_") {
		t.Fatal("the modal shows no secret of the key")
	}
	checkReads(t, modal, "Your new key: web", "Shown once", "export ANTHROPIC_API_KEY="+secret, "export ANTHROPIC_BASE_URL=http://127.0.0.1:8080",
		"reaches kman from the machine it runs on", "I have saved it")
	if strings.Contains(before, secret) || secretValue.MatchString(before) {
		t.Error("the secret is outside the modal")
	}
	// Behind the modal is the new key's page, at its own address.
	checkReads(t, before, "web", "Waiting for its first request")
	if got := made.header.Get("HX-Replace-Url"); got != "/ui/keys/"+k.ID {
		t.Errorf("the address becomes %q", got)
	}
	if got := d.actions(); got[len(got)-1] != "owner key.create" {
		t.Errorf("audited %q", got[len(got)-1])
	}
	for _, path := range []string{"/ui/keys/" + k.ID, "/ui/keys/new", "/ui/keys"} {
		if secretValue.MatchString(o.get(path).body) {
			t.Errorf("%s shows the secret again", path)
		}
	}
}

func TestEachPresetsLinesAreThoseOfTheDocs(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openrouter")
	d.upstream("openai")
	o := d.operator()
	for _, tc := range []struct{ upstream, reads, not string }{
		{"openai", "export OPENAI_API_KEY=kmn_ export OPENAI_BASE_URL=http://127.0.0.1:8080/v1", ""},
		// An SDK reads no variable for this one's base URL: it is told.
		{"openrouter", "base URL at kman: http://127.0.0.1:8080/api/v1", "OPENROUTER_BASE_URL"},
	} {
		page := paneOf(o.get("/ui/keys/new").body)
		credential := regexp.MustCompile(`<option value="(cr_[^"]+)"[^>]*>` + tc.upstream + `</option>`).FindStringSubmatch(page)
		made := o.post("/ui/keys/new", url.Values{"step": {"create"}, "name": {tc.upstream + "-app"}, "credential": {credential[1]}})
		_, modal, _ := strings.Cut(made.body, `<div id="modal"`)
		// The key itself differs at every run.
		said := readable(`<div` + secretValue.ReplaceAllString(modal, "kmn_"))
		if !strings.Contains(said, tc.reads) || (tc.not != "" && strings.Contains(said, tc.not)) {
			t.Errorf("%s: %s", tc.upstream, said)
		}
	}
}

func TestAnUpstreamWithTwoCredentialsAsksWhich(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	d.credential("openai-eu", "openai")
	o := d.operator()
	pane := paneOf(o.get("/ui/keys/new").body)
	m := regexp.MustCompile(`<option value="(cr_[^"]+)"[^>]*>openai · openai-eu</option>`).FindStringSubmatch(pane)
	if m == nil || !strings.Contains(pane, ">openai · openai-prod</option>") {
		t.Fatalf("no choice between the credentials: %s", pane)
	}
	c := confirmationOn(o.post("/ui/keys/new", url.Values{"step": {"review"}, "credential": {m[1]}}).body)
	checkReads(t, c, "Create a key without a name?", "credential openai-eu", "default lifetime")
	if got := shownCommandCode.FindStringSubmatch(c); got == nil || got[1] != "kman key create --upstream openai --credential openai-eu" {
		t.Errorf("command %q", got)
	}
}

func TestWhatIsWrongWithAKeyIsSaidNextToItsField(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	d.key("web", "openai", `{}`)
	o := d.operator()
	pane := paneOf(o.get("/ui/keys/new").body)
	credential := regexp.MustCompile(`<option value="(cr_[^"]+)"`).FindStringSubmatch(pane)[1]
	for _, tc := range []struct {
		name  string
		typed url.Values
		field string
		reads string
	}{
		{"a name taken", url.Values{"name": {"web"}}, "name", "A key that is not revoked already has this name. Choose another."},
		{"a bad name", url.Values{"name": {"My App"}}, "name", "use 1 to 63 of a-z"},
		{"a bad tag", url.Values{"tags": {"Prod"}}, "tags", `Tag "Prod"`},
		{"a long note", url.Values{"note": {strings.Repeat("n", 1025)}}, "note", "over 1024 bytes"},
		{"no upstream", url.Values{"credential": {""}}, "credential", "Choose the upstream"},
		{"an upstream gone", url.Values{"credential": {"cred_gone"}}, "credential", "Choose the upstream"},
		{"an odd expiry", url.Values{"ttl": {"1y"}}, "ttl", "Choose one of the lifetimes"},
	} {
		typed := url.Values{"step": {"review"}, "credential": {credential}}
		for name, v := range tc.typed {
			typed[name] = v
		}
		got := o.post("/ui/keys/new", typed)
		form := got.body
		if at := got.header.Get("HX-Replace-Url"); at != "/ui/keys/new" {
			t.Errorf("%s: the form is at %q", tc.name, at)
		}
		if got.status != 400 || confirmationOn(form) != "" {
			t.Errorf("%s: %d", tc.name, got.status)
		}
		said := regexp.MustCompile(`(?s)<p class="field-error" id="new-key-` + tc.field + `-error">(.*?)</p>`).FindStringSubmatch(form)
		if said == nil || !strings.Contains(readable(said[1]), tc.reads) {
			t.Errorf("%s: next to %s: %q", tc.name, tc.field, said)
		}
		if !regexp.MustCompile(`name="` + tc.field + `"[^>]*aria-invalid="true"`).MatchString(form) {
			t.Errorf("%s: the field is not marked", tc.name)
		}
	}
	if names := d.keyNames(); !slices.Equal(names, []string{"web"}) {
		t.Errorf("made %v", names)
	}

	// What only creating finds out keeps what was typed.
	week := int64(7 * 24 * 3600)
	if _, err := d.svc.UpdateSettings(d.asOwner(t.Context()), admin.SettingsUpdate{DefaultKeyTTLSeconds: &week, MaxKeyLifetimeSeconds: &week}); err != nil {
		t.Fatal(err)
	}
	got := o.post("/ui/keys/new", url.Values{"step": {"create"}, "credential": {credential}, "name": {"long-lived"}, "ttl": {"365d"}})
	form := got.body
	checkReads(t, form, "That was not done", "maximum key lifetime")
	if got.status != 400 || !strings.Contains(form, `value="long-lived"`) || strings.Contains(got.body, `<div id="modal"`) {
		t.Errorf("refused: %d %s", got.status, readable(form))
	}
}

func TestAKeyNeedsAProviderFirst(t *testing.T) {
	d := serveDashboard(t)
	pane := paneOf(d.operator().get("/ui/keys/new").body)
	checkReads(t, pane, "Connect a provider first", "kman upstream add openai --preset openai")
	if strings.Contains(pane, "<form") {
		t.Error("a form with nothing to choose")
	}
}
