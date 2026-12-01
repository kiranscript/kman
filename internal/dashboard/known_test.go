package dashboard

// Known sources, under Keys: seeing them, adding one and removing one.

import (
	"net/url"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
)

// knownSources are the install's, as "kind value for scope".
func (d *live) knownSources() []string {
	d.t.Helper()
	list, err := d.svc.ListKnownSources(d.asOwner(d.t.Context()), admin.KnownSourceQuery{})
	if err != nil {
		d.t.Fatal(err)
	}
	var out []string
	for _, k := range list.KnownSources {
		scope := k.KeyName
		if k.Scope == "" {
			scope = "every key"
		}
		out = append(out, k.Kind+" "+k.Value+" for "+scope)
	}
	return out
}

func sourceRemovePath(id int64) string {
	return sourcesPath + "/" + strconv.FormatInt(id, 10) + "/remove"
}

func TestTheKnownSourcesPageSaysWhatEachNamesForWhichKeysAndWhoAddedIt(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	key := d.key("web", "openai", safePolicy).Key.ID
	everywhere := d.known("cidr", "203.0.113.0/24", "CI runners", "")
	one := d.known("asn", "AS3320", "Home provider", key)
	page := d.operator().get(sourcesPath)
	if page.status != 200 {
		t.Fatalf("%d", page.status)
	}
	pane := paneOf(page.body)
	checkReads(t, pane, "Known sources", "Add a known source",
		"CI runners Network 203.0.113.0/24 Every key Added by owner",
		"Home provider Network operator AS3320 Only web Added by owner",
		"It never silences a canary", "kman known-source list")
	for _, link := range []string{`href="` + sourcesPath + `/new"`, `href="` + sourceRemovePath(everywhere.ID) + `"`, `href="` + sourceRemovePath(one.ID) + `"`, `href="/ui/keys/` + key + `"`} {
		if !strings.Contains(pane, link) {
			t.Errorf("no %s", link)
		}
	}
}

func TestAnInstallWithoutKnownSourcesSaysWhatOneIs(t *testing.T) {
	d := serveDashboard(t)
	checkReads(t, paneOf(d.operator().get(sourcesPath).body), "No known source yet", "never counts as a new location", "This was me", "Add a known source",
		"kman known-source add")
}

func TestRemovingAKnownSourceSaysWhatChangesBeforeItDoesIt(t *testing.T) {
	d := serveDashboard(t)
	source := d.known("country", "DE", "Office", "")
	d.known("client", "curl/8", "Health check", "")
	o := d.operator()
	before := d.actions()
	path := sourceRemovePath(source.ID)
	c := confirmationOn(o.get(path).body)
	checkReads(t, c, "Remove the known source Office?", "Use from country DE counts as new again", "every key",
		"A place a key has already been used from stays in its history", "Yes.", "Add it again", "kman known-source rm "+strconv.FormatInt(source.ID, 10))
	if got := d.actions(); !slices.Equal(got, before) {
		t.Fatalf("looking changed something: %v", got)
	}
	left := changed(t, act(t, o, path), sourcesPath, "Known source removed", "Health check")
	if strings.Contains(readable(left), "country DE counts") || strings.Contains(left, `href="`+path+`"`) {
		t.Errorf("it is still listed: %s", readable(left))
	}
	if got := newActions(d, before); !slices.Contains(got, "owner known_source.delete") {
		t.Errorf("audit %v", got)
	}
	if got := d.knownSources(); !slices.Equal(got, []string{"client curl/8 for every key"}) {
		t.Errorf("left %v", got)
	}
}

func TestAKnownSourceThatIsGoneSaysSo(t *testing.T) {
	d := serveDashboard(t)
	source := d.known("country", "DE", "Office", "")
	o := d.operator()
	action, form := confirmed(t, o, sourceRemovePath(source.ID))
	// Removed elsewhere as the operator confirms.
	if _, err := d.svc.RemoveKnownSource(d.asOwner(t.Context()), admin.KnownSourceRef{ID: source.ID}); err != nil {
		t.Fatal(err)
	}
	got := o.post(action, form)
	if got.status != 404 {
		t.Errorf("%d", got.status)
	}
	checkReads(t, got.body, "That was not done", "does not exist")
	for _, path := range []string{sourceRemovePath(source.ID), sourcesPath + "/x/remove", sourcesPath + "/1", sourcesPath + "/"} {
		got := o.get(path)
		if got.status != 404 {
			t.Errorf("%s: %d", path, got.status)
		}
		checkReads(t, paneOf(got.body), "No such known source", "kman known-source list")
	}
}

func TestWhatThisWasMeAddsIsListedAndCanBeRemoved(t *testing.T) {
	d, o, k, path := leaked(t)
	before := d.actions()
	act(t, o, path+"/this-was-me")
	pane := paneOf(o.get(sourcesPath).body)
	checkReads(t, pane, "Country FR Only web", "Network operator AS64500", "Program curl/8")
	list, err := d.svc.ListKnownSources(d.asOwner(t.Context()), admin.KnownSourceQuery{Key: k.Key.ID})
	if err != nil || len(list.KnownSources) != 3 {
		t.Fatalf("%v %v", list, err)
	}
	for _, source := range list.KnownSources {
		act(t, o, sourceRemovePath(source.ID))
	}
	if got := d.knownSources(); len(got) != 0 {
		t.Errorf("left %v", got)
	}
	var made, removed int
	for _, a := range newActions(d, before) {
		switch a {
		case "owner known_source.create":
			made++
		case "owner known_source.delete":
			removed++
		}
	}
	if made != 3 || removed != 3 {
		t.Errorf("%d created, %d removed", made, removed)
	}
}

func TestAddingAKnownSourceIsReviewedAndThenListed(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	key := d.key("web", "openai", safePolicy).Key.ID
	gone := d.key("gone", "openai", safePolicy).Key.ID
	if _, err := d.svc.RevokeKey(d.asOwner(t.Context()), containRequest(gone)); err != nil {
		t.Fatal(err)
	}
	decoy := d.canary("decoy", "a wiki page").Canary.ID
	o := d.operator()
	page := o.get(newSourcePath)
	if page.status != 200 {
		t.Fatalf("%d", page.status)
	}
	pane := paneOf(page.body)
	checkReads(t, pane, "Add a known source", "What it is", "Network (address range)", "Country", "Network operator (AS number)", "Program",
		"203.0.113.0/24", "DE", "AS3320", "curl/8", "Label", "Applies to", "Every key", "Only web", "Nothing is added until you have reviewed it")
	for _, id := range []string{gone, decoy} {
		if strings.Contains(pane, `value="`+id+`"`) {
			t.Errorf("a key that takes no known source is offered: %s", id)
		}
	}
	before := d.actions()
	typed := url.Values{"step": {"review"}, "kind": {"cidr"}, "value": {" 203.0.113.0/24 "}, "label": {"CI runners"}, "key": {key}}
	review := o.post(newSourcePath, typed)
	if review.status != 200 {
		t.Fatalf("review: %d %s", review.status, readable(review.body))
	}
	c := confirmationOn(review.body)
	checkReads(t, c, "Add the known source CI runners?", "203.0.113.0/24", "never counts as a new location", "for the key web",
		"A request from inside it raises no location rule at all", "Never silences a canary", "refuses nothing",
		"Yes.", "Remove it", "kman known-source add cidr 203.0.113.0/24 --label 'CI runners' --key "+key, "Change something")
	if got := d.actions(); !slices.Equal(got, before) {
		t.Fatalf("reviewing changed something: %v", got)
	}
	action, form := confirmedOn(t, review.body)
	// A change of mind brings the form back as it was filled.
	form.Set("change", "1")
	again := o.post(action, form)
	for _, w := range []string{`value="203.0.113.0/24"`, `value="CI runners"`, `<option value="cidr" selected`, `<option value="` + key + `" selected`} {
		if !strings.Contains(again.body, w) {
			t.Errorf("the form lost %s", w)
		}
	}
	form.Del("change")
	changed(t, o.post(action, form), sourcesPath, "Known source added", "CI runners Network 203.0.113.0/24 Only web")
	if got := newActions(d, before); !slices.Equal(got, []string{"owner known_source.create"}) {
		t.Errorf("audit %v", got)
	}
	// The same again is refused, and says why.
	got := o.post(action, form)
	if got.status != 409 {
		t.Errorf("the same again: %d", got.status)
	}
	checkReads(t, got.body, "That was not done", "already a known source", "Add a known source")
	// Without the script the page is sent on to the list.
	plain := o.do("POST", newSourcePath, url.Values{"step": {"create"}, "kind": {"country"}, "value": {"DE"}, "label": {"Office"}},
		"Origin", d.url, "Sec-Fetch-Site", "same-origin")
	if plain.status != 303 || plain.header.Get("Location") != sourcesPath {
		t.Errorf("%d to %q", plain.status, plain.header.Get("Location"))
	}
}

func TestWhatIsWrongWithAKnownSourceIsSaidNextToItsField(t *testing.T) {
	d := serveDashboard(t)
	o := d.operator()
	before := d.actions()
	got := o.post(newSourcePath, url.Values{"step": {"review"}, "kind": {"cidr"}, "value": {"10.0.0.0/8"}, "label": {""}})
	if got.status != 400 || confirmationOn(got.body) != "" {
		t.Fatalf("%d", got.status)
	}
	checkReads(t, got.body, "Nothing was added", "say what it is", "too wide")
	for _, field := range []string{"value", "label"} {
		if !strings.Contains(got.body, `id="source-`+field+`-error"`) {
			t.Errorf("no error beside %s", field)
		}
	}
	// A kind or a key the form does not offer.
	got = o.post(newSourcePath, url.Values{"step": {"review"}, "kind": {"city"}, "value": {"x"}, "label": {"x"}, "key": {"nokey123"}})
	checkReads(t, got.body, "Choose what it is", "Choose which keys")
	if got := o.post(newSourcePath, url.Values{"step": {"create"}, "kind": {"country"}, "value": {"DE"}, "label": {"x"}, "key": {"nokey123"}}); got.status != 400 {
		t.Errorf("an unknown key: %d", got.status)
	}
	if got := d.actions(); !slices.Equal(got, before) {
		t.Errorf("something changed: %v", got)
	}
}

func TestAKnownSourceOfACountryCoversOnlyANewCountry(t *testing.T) {
	d := serveDashboard(t)
	o := d.operator()
	for kind, tc := range map[string][2]string{
		"country": {"DE", "Only a new country is covered"},
		"asn":     {"3320", "Only a new network operator is covered"},
		"client":  {"curl/8", "Only a new program is covered"},
	} {
		got := o.post(newSourcePath, url.Values{"step": {"review"}, "kind": {kind}, "value": {tc[0]}, "label": {"x"}})
		checkReads(t, confirmationOn(got.body), tc[1], "for every key")
	}
}

func TestTheKeyPageAndThisWasMeLeadToTheKnownSourcesPage(t *testing.T) {
	_, o, k, path := leaked(t)
	checkReads(t, confirmationOn(o.get(path+"/this-was-me").body), "removed under Keys, on the Known sources page")
	pane := paneOf(o.get("/ui/keys/" + k.Key.ID).body)
	if !strings.Contains(pane, `href="`+sourcesPath+`"`) {
		t.Error("the key's page does not lead to known sources")
	}
}
