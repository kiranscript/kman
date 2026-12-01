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

func (d *live) canaries() []admin.Canary {
	d.t.Helper()
	list, err := d.svc.ListCanaries(d.asOwner(d.t.Context()))
	if err != nil {
		d.t.Fatal(err)
	}
	return list.Canaries
}

var madeSecret = regexp.MustCompile(`kmn_[0-9A-Za-z_]{20,}`)

func TestTheNewCanaryFormStartsWithKmansAddressAndWarnsWhoMustReachIt(t *testing.T) {
	d := serveDashboard(t)
	page := d.operator().get(newCanaryPath)
	if page.status != 200 {
		t.Fatalf("%d", page.status)
	}
	pane := paneOf(page.body)
	checkReads(t, pane, "New canary", "Where will you plant it?", "a repository", "a wiki page", "a CI secret", "Name", "Format",
		"Address a thief would call", "A canary fires only if the thief’s request reaches kman", "must be one they can reach",
		"reaches kman only from its own machine", "More options", "Variable", "Tags", "Ignore", "Nothing is created until you have reviewed it")
	if !strings.Contains(pane, `value="http://127.0.0.1:8080/v1"`) {
		t.Errorf("the address is not filled in: %s", pane)
	}
	for _, field := range []string{`name="planted"`, `name="name"`, `name="format"`, `name="base_url"`, `name="var"`, `name="tags"`, `name="ignore"`} {
		if !strings.Contains(pane, field) {
			t.Errorf("no %s", field)
		}
	}
	if strings.Contains(pane, "<details class=\"more-options\" open") {
		t.Error("the further options start open")
	}
}

func TestCreatingACanaryIsReviewedThenShownOnceAsTheLinesToPlant(t *testing.T) {
	d := serveDashboard(t)
	o := d.operator()
	before := d.actions()
	typed := url.Values{"step": {"review"}, "name": {"deploy-env"}, "planted": {" the deploy repo's .env "}, "format": {"env"},
		"base_url": {"https://kman.example.com/v1"}, "var": {""}, "tags": {"team:web, prod"}, "ignore": {"192.0.2.0/24 198.51.100.7"}}
	review := o.post(newCanaryPath, typed)
	if review.status != 200 {
		t.Fatalf("review: %d %s", review.status, readable(review.body))
	}
	c := confirmationOn(review.body)
	checkReads(t, c, "Create the canary deploy-env?", "forwards nothing", "critical alert", "the deploy repo's .env",
		"Shows you the lines to plant, once", "https://kman.example.com/v1", "only if that address reaches kman from where they are",
		"Use from 192.0.2.0/24, 198.51.100.7 does not set it off", "No upstream, credential or other key is touched", "Nothing in the lines says what they are",
		"Yes.", "Revoke the canary", "Change something")
	want := "kman canary create deploy-env --planted 'the deploy repo'\\''s .env' --base-url https://kman.example.com/v1 --tag team:web --tag prod --ignore 192.0.2.0/24 --ignore 198.51.100.7"
	if m := shownCommandCode.FindStringSubmatch(c); m == nil || html.UnescapeString(m[1]) != want {
		t.Errorf("command %v, want %s", m, want)
	}
	if got := d.actions(); !slices.Equal(got, before) {
		t.Fatalf("reviewing changed something: %v", got)
	}
	action, form := confirmedOn(t, review.body)

	// A plain form is refused: only the page's script can show the secret.
	if plain := o.do("POST", action, form, "Origin", d.url, "Sec-Fetch-Site", "same-origin"); plain.status != 400 || len(d.canaries()) != 0 {
		t.Fatalf("a plain form: %d, %d canaries", plain.status, len(d.canaries()))
	}
	made := o.post(action, form)
	if made.status != 200 {
		t.Fatalf("create: %d %s", made.status, readable(made.body))
	}
	canaries := d.canaries()
	if len(canaries) != 1 || canaries[0].Name != "deploy-env" || canaries[0].Planted != "the deploy repo's .env" {
		t.Fatalf("made %+v", canaries)
	}
	pane, modal, found := strings.Cut(made.body, `<div id="modal"`)
	if !found {
		t.Fatalf("no modal: %s", readable(made.body))
	}
	secret := madeSecret.FindString(modal)
	if secret == "" || strings.Contains(pane, secret) {
		t.Fatalf("the secret is %q, in the pane: %v", secret, secret != "" && strings.Contains(pane, secret))
	}
	lines := shownCommandCode.FindStringSubmatch(modal)
	if lines == nil || html.UnescapeString(lines[1]) != "OPENAI_BASE_URL=https://kman.example.com/v1\nOPENAI_API_KEY="+secret+"\n" {
		t.Errorf("the lines to plant: %q", lines)
	}
	if strings.Contains(strings.ToLower(lines[1]), "canary") || strings.Contains(lines[1], "deploy") {
		t.Errorf("the lines say what they are: %q", lines[1])
	}
	checkReads(t, modal, "Plant the canary deploy-env", "Put these lines where you said", "the deploy repo's .env", "Shown once", ".env file",
		"a repository", "a wiki page", "a CI secret", "I have saved it")
	checkReads(t, pane, "deploy-env", "Armed", "Planted at", "the deploy repo's .env")
	if made.header.Get("HX-Replace-Url") != "/ui/keys/"+canaries[0].ID {
		t.Errorf("address %q", made.header.Get("HX-Replace-Url"))
	}
	if got := newActions(d, before); !slices.Equal(got, []string{"owner canary.create"}) {
		t.Errorf("audit %v", got)
	}
	// It is not shown again.
	for _, path := range []string{"/ui/keys/" + canaries[0].ID, canariesPath, newCanaryPath} {
		if got := o.get(path).body; strings.Contains(got, secret) {
			t.Errorf("%s shows the secret", path)
		}
	}
}

func TestWhatIsWrongWithACanaryIsSaidNextToItsField(t *testing.T) {
	d := serveDashboard(t)
	d.canary("taken", "a wiki page")
	o := d.operator()
	before := d.actions()
	got := o.post(newCanaryPath, url.Values{"step": {"review"}, "name": {"taken"}, "planted": {""}, "format": {"yaml"}, "base_url": {"kman.local"},
		"var": {"lower"}, "tags": {"Prod"}, "ignore": {"10.0.0.0/8"}})
	if got.status != 400 || confirmationOn(got.body) != "" {
		t.Fatalf("%d", got.status)
	}
	checkReads(t, got.body, "Nothing was created", "already has this name", "Say where the canary is planted", "Choose one of the formats",
		"an http or https address", "capital letters", "too wide")
	for _, field := range []string{"name", "planted", "format", "base_url", "var", "tags", "ignore"} {
		if !strings.Contains(got.body, `id="canary-`+field+`-error"`) {
			t.Errorf("no error beside %s", field)
		}
	}
	// What is wrong is in sight, and what was typed stays.
	for _, w := range []string{`<details class="more-options" open`, `value="kman.local"`, `value="10.0.0.0/8"`} {
		if !strings.Contains(got.body, w) {
			t.Errorf("no %s", w)
		}
	}
	if now := d.actions(); !slices.Equal(now, before) {
		t.Errorf("something changed: %v", now)
	}
}

func TestACanaryWithNoAddressSaysWhoCanSetItOff(t *testing.T) {
	d := serveDashboard(t)
	o := d.operator()
	for address, says := range map[string]string{
		"":                         "fires only if the thief already knows where kman is",
		"http://127.0.0.1:8080/v1": "a thief elsewhere cannot set the canary off",
		"http://localhost:8080/v1": "a thief elsewhere cannot set the canary off",
	} {
		got := o.post(newCanaryPath, url.Values{"step": {"review"}, "planted": {"a wiki page"}, "format": {"ci"}, "base_url": {address}, "var": {"ANTHROPIC_API_KEY"}})
		c := confirmationOn(got.body)
		checkReads(t, c, "Create a canary without a name?", says, "--format ci", "--var ANTHROPIC_API_KEY")
	}
}
