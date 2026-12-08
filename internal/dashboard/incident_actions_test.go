package dashboard

import (
	"context"
	"errors"
	"html"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
	"github.com/kiranscript/kman/internal/token"
)

// confirmationOn is the confirmation a pane has open, and "" for none.
func confirmationOn(page string) string {
	_, c, found := strings.Cut(page, `<section class="confirm`)
	if !found {
		return ""
	}
	c, _, _ = strings.Cut(c, "</section>")
	return c
}

var shownCommandCode = regexp.MustCompile(`(?s)<code data-copy-source>(.*?)</code>`)
var formAction = regexp.MustCompile(`<form hx-post="([^"]*)"`)
var hiddenInput = regexp.MustCompile(`<input type="hidden" name="([^"]*)" value="([^"]*)"`)

// confirmed is what the page's confirmation would send: its address and its
// hidden fields, with what the operator types added.
func confirmed(t *testing.T, o *signedIn, path string, typed ...string) (string, url.Values) {
	t.Helper()
	return confirmedOn(t, o.get(path).body, typed...)
}

// confirmedOn is confirmed for a confirmation already on the page.
func confirmedOn(t *testing.T, page string, typed ...string) (string, url.Values) {
	t.Helper()
	c := confirmationOn(page)
	m := formAction.FindStringSubmatch(c)
	if m == nil {
		t.Fatalf("no confirmation is open: %s", readable(paneOf(page)))
	}
	form := url.Values{}
	for _, f := range hiddenInput.FindAllStringSubmatch(c, -1) {
		form.Set(f[1], html.UnescapeString(f[2]))
	}
	for i := 0; i < len(typed); i += 2 {
		form.Set(typed[i], typed[i+1])
	}
	return html.UnescapeString(m[1]), form
}

// act opens an action's confirmation and confirms it.
func act(t *testing.T, o *signedIn, path string, typed ...string) answer {
	t.Helper()
	action, form := confirmed(t, o, path, typed...)
	return o.post(action, form)
}

func TestEveryStepConfirmsInPlaceBeforeItActs(t *testing.T) {
	d, o, k, path := leaked(t)
	d.key("web-eu", "openai", safePolicy)
	before := d.actions()
	id := k.Key.ID
	for _, tc := range []struct {
		action, step, command string
		reads                 []string
		typed                 string
	}{
		{action: "acknowledge", step: "Seen it", command: "kman incident ack 1",
			reads: []string{"Repeats of it stop alerting", "The key keeps working", "No."}},
		{action: "this-was-me", step: "Was this you?", command: "kman incident this-was-me 1 --add-known-sources",
			reads: []string{"false positive", "Country FR", "Network operator AS64500 Example Net", "Program curl/8", "for this key"}},
		{action: "this-was-me/every-key", step: "Was this you?", command: "kman incident this-was-me 1 --add-known-sources --install-wide",
			reads: []string{"for every key"}},
		{action: "this-was-me/only", step: "Was this you?", command: "kman incident this-was-me 1",
			reads: []string{"Adds no known source", "answer N"}},
		{action: "disable", step: "Contain it", command: "kman key disable " + id + " --incident 1",
			reads: []string{"Refuses every request with this key from the next one on", "The incident stays open", "Yes.", "Enable the key again"}},
		{action: "rotate", step: "Replace the secret", command: "kman key rotate " + id + " --incident 1",
			reads: []string{"stops working at the next request", "Resolves incident 1 as confirmed", "The key id, policy, spend and history stay", "No."}},
		{action: "rotate/24h", step: "Replace the secret", command: "kman key rotate " + id + " --grace 24h --incident 1",
			reads: []string{"keeps working for 24 hours"}},
		{action: "revoke", step: "Replace the secret", command: "kman key revoke " + id + " --incident 1", typed: "web",
			reads: []string{"Ends the key for good", "Resolves incident 1 as confirmed", "Other keys on the credential keep working", "No."}},
		{action: "compromise", step: "Did the real credential leak?", command: "kman credential compromise openai-prod --incident 1", typed: "openai-prod",
			reads: []string{"Rotates the 3 virtual keys on it", "web, web-eu, worker", "revoke the leaked key there yourself", "No.", "asks for the new key"}},
		{action: "resolve", step: "Close it", command: "kman incident resolve 1 --as confirmed",
			reads: []string{"it was real", "does not block or unblock", "No."}},
		{action: "resolve/false-positive", step: "Close it", command: "kman incident resolve 1 --as false-positive",
			reads: []string{"it was not a problem"}},
	} {
		page := o.get(path + "/" + tc.action)
		if page.status != 200 {
			t.Errorf("%s: %d", tc.action, page.status)
			continue
		}
		c := confirmationOn(stepNamed(t, page.body, tc.step))
		if c == "" || strings.Count(page.body, `<section class="confirm`) != 1 {
			t.Errorf("%s: not confirmed under %q", tc.action, tc.step)
			continue
		}
		checkReads(t, c, append(tc.reads, "What this does", "What it does not touch", "Can it be undone?")...)
		if m := shownCommandCode.FindStringSubmatch(c); m == nil || html.UnescapeString(m[1]) != tc.command {
			t.Errorf("%s: command %q, want %q", tc.action, m, tc.command)
		}
		if got := strings.Contains(c, `data-confirm-name="`+tc.typed+`"`); (tc.typed != "") != strings.Contains(c, "data-confirm-name") || (tc.typed != "" && !got) {
			t.Errorf("%s: the name to type is wrong", tc.action)
		}
		if !strings.Contains(c, `hx-post="`+path+"/"+tc.action+`"`) || !strings.Contains(c, `href="`+path+`"`) {
			t.Errorf("%s: the form or the way back is wrong: %s", tc.action, c)
		}
		// A secret is only taken and shown by the page's script.
		secret := strings.HasPrefix(tc.action, "rotate") || tc.action == "compromise"
		if secret != strings.Contains(c, `method="dialog"`) {
			t.Errorf("%s: wrong fallback without script", tc.action)
		}
	}
	if after := d.actions(); !slices.Equal(after, before) {
		t.Errorf("opening confirmations changed something: %v", after[len(before):])
	}
}

// changed checks a change was answered with the incident's page, at its own
// address.
func changed(t *testing.T, got answer, path string, reads ...string) string {
	t.Helper()
	if got.status != 200 || got.header.Get("HX-Replace-Url") != path {
		t.Fatalf("%d, address %q:\n%s", got.status, got.header.Get("HX-Replace-Url"), readable(got.body))
	}
	if confirmationOn(got.body) != "" {
		t.Error("a confirmation is still open")
	}
	checkReads(t, got.body, reads...)
	return got.body
}

func newActions(d *live, before []string) []string { return d.actions()[len(before):] }

func TestAcknowledgingDisablingAndEnablingFromTheIncident(t *testing.T) {
	d, o, k, path := leaked(t)
	before := d.actions()
	changed(t, act(t, o, path+"/acknowledge"), path, "Acknowledged. Repeats stop alerting.")
	page := changed(t, act(t, o, path+"/disable"), path, "Key disabled. kman refuses it from the next request on.", "Disabled")
	checkSteps(t, page, "Seen it: done", "Was this you?: passed", "Contain it: done", "Replace the secret: current",
		"Did the real credential leak?: ahead", "Close it: ahead")
	changed(t, act(t, o, path+"/enable"), path, "Key enabled.")
	if got, want := newActions(d, before), []string{"owner incident.acknowledge", "owner key.disable", "owner key.enable"}; !slices.Equal(got, want) {
		t.Errorf("audit: %v, want %v", got, want)
	}
	key, err := d.svc.GetKey(d.asOwner(t.Context()), admin.KeyRef{ID: k.Key.ID})
	if err != nil || key.Status != admin.KeyActive {
		t.Errorf("the key is %s, %v", key.Status, err)
	}
}

var secretValue = regexp.MustCompile(`kmn_[0-9A-Za-z]{8}_[0-9A-Za-z]{49}`)

func TestRotatingShowsTheNewSecretOnceWithTheAppsThatNeedIt(t *testing.T) {
	d, o, k, path := leaked(t)
	note, tags := "the web app, owned by Sam", []string{"team:web", "prod"}
	if _, err := d.svc.UpdateKey(d.asOwner(t.Context()), admin.KeyUpdate{ID: k.Key.ID, Note: &note, Tags: &tags}); err != nil {
		t.Fatal(err)
	}
	d.called(k.Key.ID, "openai-python/1", 0)
	d.called(k.Key.ID, "curl/8", 0) // the one the incident saw
	before := d.actions()

	action, form := confirmed(t, o, path+"/rotate")
	// Without the page's script nothing happens: the secret would be lost.
	if got := o.do("POST", action, form, "Origin", d.url, "Sec-Fetch-Site", "same-origin"); got.status != 400 {
		t.Errorf("a plain form: %d", got.status)
	}
	if got := newActions(d, before); len(got) != 0 {
		t.Fatalf("a plain form changed something: %v", got)
	}
	got := o.post(action, form)
	body := changed(t, got, path, "Resolved: confirmed")
	_, modal, found := strings.Cut(body, `<div id="modal"`)
	secrets := secretValue.FindAllString(modal, -1)
	if !found || len(secrets) != 1 || strings.Count(body, secrets[0]) != 1 {
		t.Fatalf("the new secret is shown %d times, in the modal alone: %v", len(secrets), found)
	}
	if parsed, err := token.Parse(secrets[0]); err != nil || string(parsed.ID) != k.Key.ID || secrets[0] == string(k.Secret) {
		t.Errorf("not the key's new secret: %v", err)
	}
	checkReads(t, modal, "New secret for web", "The old secret stopped working at once", "Shown once",
		"the web app, owned by Sam", "team:web, prod", "openai-python/1", "curl/8 (seen in this incident)", "OPENAI_API_KEY")
	if got, want := newActions(d, before), []string{"owner key.rotate", "owner incident.resolve"}; !slices.Equal(got, want) {
		t.Errorf("audit: %v, want %v", got, want)
	}
	for _, again := range []string{path, path + "/rotate", "/ui/"} {
		if strings.Contains(o.get(again).body, secrets[0]) {
			t.Errorf("%s shows the secret again", again)
		}
	}
	if strings.Contains(d.log.String(), secrets[0]) {
		t.Error("the secret is in the log")
	}
}

func TestARotationWithAGracePeriodSaysUntilWhenTheOldSecretWorks(t *testing.T) {
	d, o, _, path := leaked(t)
	body := changed(t, act(t, o, path+"/rotate/24h"), path, "The old secret keeps working until")
	// Whoever holds the old secret can still use it: the key is not contained.
	checkSteps(t, body, "Seen it: skipped", "Was this you?: done", "Contain it: skipped", "Replace the secret: done",
		"Did the real credential leak?: current", "Close it: done")
	checkReads(t, stepNamed(t, body, "Contain it"), "The old secret still works until", "Disable the key to stop it now")
	if !strings.Contains(stepNamed(t, body, "Contain it"), `href="`+path+`/disable"`) {
		t.Error("no way to stop the old secret")
	}
	if entries := d.actions(); entries[len(entries)-2] != "owner key.rotate" {
		t.Errorf("audit: %v", entries)
	}
}

func TestRevokeAndCompromiseNeedTheNameTyped(t *testing.T) {
	d, o, k, path := leaked(t)
	before := d.actions()
	for _, tc := range []struct {
		action string
		typed  []string
		says   string
	}{
		{"/revoke", []string{"confirm_name", "we"}, "Type web exactly"},
		{"/revoke", nil, "Type web exactly"},
		{"/compromise", []string{"confirm_name", "openai", "secret", "sk-new-0123456789abcdef"}, "Type openai-prod exactly"},
		{"/compromise", []string{"confirm_name", "openai-prod"}, "Paste the new key"},
	} {
		got := act(t, o, path+tc.action, tc.typed...)
		if got.status != 400 || got.header.Get("Kman-Fragment") != "error" {
			t.Errorf("%s %v: %d", tc.action, tc.typed, got.status)
		}
		checkReads(t, got.body, "That was not done", tc.says)
		if strings.Contains(got.body, "sk-new-0123456789abcdef") {
			t.Error("a credential is shown back")
		}
	}
	if got := newActions(d, before); len(got) != 0 {
		t.Fatalf("something changed: %v", got)
	}
	changed(t, act(t, o, path+"/revoke", "confirm_name", "web"), path, "Key revoked.", "Resolved: confirmed", "Revoked by owner")
	key, err := d.svc.GetKey(d.asOwner(t.Context()), admin.KeyRef{ID: k.Key.ID})
	if err != nil || key.Status != admin.KeyRevoked {
		t.Errorf("the key is %s, %v", key.Status, err)
	}
}

func TestACompromiseShowsEveryNewSecretOnce(t *testing.T) {
	d, o, _, path := leaked(t)
	const replacement = "sk-the-replacement-credential-0123456789"
	before := d.actions()
	got := act(t, o, path+"/compromise", "confirm_name", "openai-prod", "secret", replacement)
	body := changed(t, got, path, "Resolved: confirmed", "openai-prod was replaced")
	_, modal, _ := strings.Cut(body, `<div id="modal"`)
	secrets := secretValue.FindAllString(modal, -1)
	if len(secrets) != 2 || secrets[0] == secrets[1] {
		t.Fatalf("%d new secrets for 2 keys", len(secrets))
	}
	checkReads(t, modal, "New secrets for 2 keys on openai-prod", "Save all 2 before you close this", "web", "worker", "knows of no app")
	if strings.Contains(body, replacement) || strings.Contains(d.log.String(), replacement) {
		t.Error("the credential is shown back or logged")
	}
	if got, want := newActions(d, before), []string{"owner credential.compromise", "owner key.rotate", "owner key.rotate", "owner incident.resolve"}; !slices.Equal(got, want) {
		t.Errorf("audit: %v, want %v", got, want)
	}
}

func TestResolvingAsTheCauseAddsKnownSources(t *testing.T) {
	d, o, _, path := leaked(t)
	changed(t, act(t, o, path+"/this-was-me"), path, "Resolved as a false positive.", "3 known sources added",
		"1 network was not added", "Resolved: false positive")
	sources, err := d.svc.ListKnownSources(d.asOwner(t.Context()), admin.KnownSourceQuery{})
	if err != nil || len(sources.KnownSources) != 3 {
		t.Errorf("%d known sources, %v", len(sources.KnownSources), err)
	}
	// The timeline says in words what was added.
	page := o.get(path).body
	checkReads(t, page, "Added a known source")
	if strings.Contains(page, "known_source.create") {
		t.Error("the timeline shows an action by its name")
	}
}

func TestAChangeTheInstallRefusesSaysWhyAndShowsHowThingsStand(t *testing.T) {
	d, o, k, path := leaked(t)
	action, form := confirmed(t, o, path+"/disable")
	d.resolve(1, "confirmed") // from a terminal, meanwhile
	before := d.actions()
	got := o.post(action, form)
	if got.status != 409 || got.header.Get("Kman-Fragment") != "error" || got.header.Get("HX-Replace-Url") != path {
		t.Fatalf("%d %q", got.status, got.header.Get("HX-Replace-Url"))
	}
	checkReads(t, got.body, "That was not done", "incident 1 is already resolved", "Resolved: confirmed")
	if changed := newActions(d, before); len(changed) != 0 {
		t.Errorf("changed: %v", changed)
	}
	// Asked again from the page as it now is, the disable is done without the
	// incident, as the command shown says.
	if _, form := confirmed(t, o, path+"/disable"); form.Get("for_incident") != "" {
		t.Error("a resolved incident is still named")
	}
	changed(t, act(t, o, path+"/disable"), path, "Key disabled.")
	if key, err := d.svc.GetKey(d.asOwner(t.Context()), admin.KeyRef{ID: k.Key.ID}); err != nil || key.Status != admin.KeyDisabled {
		t.Error("the key was not disabled", err)
	}
	// A form naming another incident than its page's is refused.
	if got := o.post(path+"/disable", url.Values{"for_incident": {"7"}}); got.status != 400 {
		t.Errorf("another incident: %d", got.status)
	}
	// A body past what any form sends is refused.
	if got := o.post(path+"/compromise", url.Values{"secret": {strings.Repeat("a", 1<<17)}}); got.status != 400 {
		t.Errorf("an enormous form: %d", got.status)
	}
}

// A plain form, without the page's script, makes a change that takes no secret
// and is sent back to the incident.
func TestAPlainFormIsSentBackToTheIncident(t *testing.T) {
	d, o, _, path := leaked(t)
	action, form := confirmed(t, o, path+"/disable")
	got := o.do("POST", action, form, "Origin", d.url, "Sec-Fetch-Site", "same-origin")
	if got.status != 303 || got.header.Get("Location") != path {
		t.Errorf("%d to %q", got.status, got.header.Get("Location"))
	}
}

// A disabled key stays disabled through a rotation, and the new secret says so.
func TestRotatingADisabledKeySaysItStaysDisabled(t *testing.T) {
	_, o, _, path := leaked(t)
	changed(t, act(t, o, path+"/disable"), path, "Key disabled.")
	body := changed(t, act(t, o, path+"/rotate"), path, "The key is still disabled: enable it, or the new secret is refused too.")
	checkReads(t, stepNamed(t, body, "Contain it"), "The key is disabled", "Enable the key")
}

// A secret kman made is shown even if the page cannot be read afterwards: it is
// not to be had again.
func TestANewSecretIsShownEvenIfThePageCannotBeReadAfterwards(t *testing.T) {
	var broken atomic.Bool
	d := serveDashboard(t, func(s *Server) { s.auth = breaking{s.auth, &broken} })
	aLeak(d)
	o := d.operator()
	action, form := confirmed(t, o, "/ui/incidents/1/rotate")
	// The page is read once to take the form, and fails from then on.
	broken.Store(true)
	got := o.post(action, form)
	broken.Store(false)
	if got.status != 200 || len(secretValue.FindAllString(got.body, -1)) != 1 || strings.Count(got.body, `<div id="modal"`) != 1 ||
		strings.Count(got.body, "<title>") != 1 || strings.Contains(got.body, "could not be loaded") {
		t.Errorf("%d: %d secrets in the answer:\n%.600s", got.status, len(secretValue.FindAllString(got.body, -1)), readable(got.body))
	}
}

// breaking fails every reading of an incident after the first, while broken.
type breaking struct {
	dashboardAdmin
	broken *atomic.Bool
}

var readsOfABrokenPage atomic.Int32

func (a breaking) GetIncident(ctx context.Context, req admin.IncidentRef) (admin.IncidentDetail, error) {
	if a.broken.Load() && readsOfABrokenPage.Add(1) > 1 {
		return admin.IncidentDetail{}, errors.New("the disk is gone")
	}
	return a.dashboardAdmin.GetIncident(ctx, req)
}

// A canary refuses every request and its alert is its own, throttled by use and
// not by the incident (ADR 0013): acknowledging it must not read as a key that
// carries on working, or as an alert gone quiet.
func TestAcknowledgingACanaryIncidentSpeaksOfACanary(t *testing.T) {
	d := serveDashboard(t)
	c := d.canary("decoy", "the deploy repo's .env")
	d.useCanary(c.Canary.ID, store.Evidence{Country: "FR", Client: "curl/8"})
	o := d.operator()
	const path = "/ui/incidents/1"
	const still = "Its further uses still alert, at most once every 10 minutes."
	not := func(fragment string, claims ...string) {
		t.Helper()
		for _, claim := range claims {
			if strings.Contains(readable(fragment), claim) {
				t.Errorf("says %q of a canary: %s", claim, readable(fragment))
			}
		}
	}
	step := stepNamed(t, o.get(path).body, "Seen it")
	checkReads(t, step, "Say you are on it.", still)
	not(step, "Repeats stop alerting")
	confirm := confirmationOn(o.get(path + "/acknowledge").body)
	checkReads(t, confirm, "The canary still refuses every request.", still, "The incident stays open.", "nothing about the canary changes")
	not(confirm, "keeps working", "stop alerting", "about the key")
	resolve := confirmationOn(o.get(path + "/resolve").body)
	checkReads(t, resolve, "it was real")
	not(resolve, "baseline")
	body := changed(t, act(t, o, path+"/acknowledge"), path, "Acknowledged. "+still)
	not(body, "Repeats stop alerting")
}

// A revoked canary raises nothing more, so nothing is left to alert.
func TestAcknowledgingTheIncidentOfARevokedCanaryPromisesNoMoreAlerts(t *testing.T) {
	d := serveDashboard(t)
	c := d.canary("decoy", "the deploy repo's .env")
	d.useCanary(c.Canary.ID, store.Evidence{Client: "curl/8"})
	if _, err := d.svc.RevokeKey(d.asOwner(t.Context()), admin.ContainKeyRequest{ID: c.Canary.ID}); err != nil {
		t.Fatal(err)
	}
	confirm := confirmationOn(d.operator().get("/ui/incidents/1/acknowledge").body)
	checkReads(t, confirm, "The canary is revoked, so it alerts no more.")
	if strings.Contains(readable(confirm), "still alert") {
		t.Errorf("a revoked canary does not alert: %s", readable(confirm))
	}
}
