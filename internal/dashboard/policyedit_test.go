package dashboard

import (
	"encoding/json"
	"html"
	"net/url"
	"reflect"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

var (
	anInput   = regexp.MustCompile(`<input\s[^>]*>`)
	aName     = regexp.MustCompile(`\sname="([^"]*)"`)
	aValue    = regexp.MustCompile(`\svalue="([^"]*)"`)
	aTextarea = regexp.MustCompile(`(?s)<textarea\s[^>]*?name="([^"]*)"[^>]*>(.*?)</textarea>`)
	aSelect   = regexp.MustCompile(`(?s)<select\s[^>]*?name="([^"]*)"[^>]*>(.*?)</select>`)
	anyOption = regexp.MustCompile(`<option value="([^"]*)"([^>]*)>`)
)

// filledIn is what the form of a page would send as it stands.
func filledIn(t *testing.T, page, id string) url.Values {
	t.Helper()
	_, form, found := strings.Cut(page, `id="`+id+`"`)
	if !found {
		t.Fatalf("no form %s: %s", id, readable(paneOf(page)))
	}
	form, _, _ = strings.Cut(form, "</form>")
	values := url.Values{}
	for _, input := range anInput.FindAllString(form, -1) {
		name, value := aName.FindStringSubmatch(input), aValue.FindStringSubmatch(input)
		if name == nil {
			continue
		}
		values.Set(name[1], "")
		if value != nil {
			values.Set(name[1], html.UnescapeString(value[1]))
		}
	}
	for _, area := range aTextarea.FindAllStringSubmatch(form, -1) {
		values.Set(area[1], html.UnescapeString(area[2]))
	}
	for _, sel := range aSelect.FindAllStringSubmatch(form, -1) {
		options := anyOption.FindAllStringSubmatch(sel[2], -1)
		for i, o := range options {
			if i == 0 || strings.Contains(o[2], "selected") {
				values.Set(sel[1], html.UnescapeString(o[1]))
			}
		}
	}
	return values
}

// editing is a key whose policy form is open, as it was when it opened.
type editing struct {
	t    *testing.T
	o    *signedIn
	path string
	form url.Values
}

func edit(t *testing.T, o *signedIn, key string) editing {
	t.Helper()
	path := "/ui/keys/" + key + "/edit"
	page := o.get(path)
	if page.status != 200 {
		t.Fatalf("GET %s: %d", path, page.status)
	}
	return editing{t: t, o: o, path: path, form: filledIn(t, page.body, "policy-form")}
}

// review sends the form with what is typed into it, name by name.
func (e editing) review(typed ...string) answer {
	e.t.Helper()
	form := url.Values{}
	for name, v := range e.form {
		form[name] = v
	}
	for i := 0; i < len(typed); i += 2 {
		if _, ok := form[typed[i]]; !ok {
			e.t.Fatalf("the form has no field %s: %v", typed[i], form)
		}
		form.Set(typed[i], typed[i+1])
	}
	return e.o.post(e.path, form)
}

// save reviews what is typed and confirms it.
func (e editing) save(typed ...string) answer {
	e.t.Helper()
	review := e.review(typed...)
	if review.status != 200 {
		e.t.Fatalf("review: %d %s", review.status, readable(review.body))
	}
	action, form := confirmedOn(e.t, review.body)
	return e.o.post(action, form)
}

func (d *live) read(id string) admin.Key {
	d.t.Helper()
	k, err := d.svc.GetKey(d.asOwner(d.t.Context()), admin.KeyRef{ID: id})
	if err != nil {
		d.t.Fatal(err)
	}
	return k
}

// checkPolicy compares a key's stored policy with one, setting by setting.
func checkPolicy(t *testing.T, k admin.Key, want string) {
	t.Helper()
	var got, wanted map[string]any
	if err := json.Unmarshal(k.Policy, &got); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(want), &wanted); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, wanted) {
		t.Errorf("the stored policy\n%s\nwant\n%s", k.Policy, want)
	}
}

// everyField is a policy with something in each setting there is.
const everyField = `{"allowed_paths":["POST /v1/chat/completions","POST /v1/embeddings"],"allowed_models":["gpt-4o-mini","gpt-4.1*"],` +
	`"allowed_cidrs":["203.0.113.0/24","2001:db8::/32"],"allowed_countries":["DE","US"],"rpm_limit":60,"daily_cap_micro":5000000,"monthly_cap_micro":50000001,` +
	`"daily_budget_micro":2500000,"monthly_budget_micro":40000000,"soft_budget_percents":[50,90,100],"learning_period":"3d","detect":{"new_client":false}}`

func TestTheFormHoldsTheKeysPolicyAndExplainsWhatAnAppSees(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	k := d.key("web", "openai", everyField).Key
	o := d.operator()

	e := edit(t, o, k.ID)
	for name, want := range map[string]string{
		"daily_cap": "5", "monthly_cap": "50.000001", "daily_budget": "2.50", "monthly_budget": "40", "percents": "50, 90, 100",
		"cidrs": "203.0.113.0/24\n2001:db8::/32", "countries": "DE, US", "models": "gpt-4o-mini\ngpt-4.1*",
		"paths": "POST /v1/chat/completions\nPOST /v1/embeddings", "rpm": "60", "ttl": "",
	} {
		if got := e.form.Get(name); got != want {
			t.Errorf("%s holds %q, want %q", name, got, want)
		}
	}
	pane := paneOf(o.get(e.path).body)
	checkReads(t, pane, "Edit the policy of web", "spend_cap_reached", "address_not_allowed", "model_not_allowed", "unmetered_request",
		"unknown_model_price", "GET /v1/models", "path_not_allowed", "rate_limited", "key_expired", "next request", "Review changes")
	// The key page offers it.
	for _, from := range []string{"/ui/keys/" + k.ID} {
		if !strings.Contains(o.get(from).body, `href="`+e.path+`"`) {
			t.Errorf("%s does not offer the form", from)
		}
	}
}

func TestAnEditIsReviewedThenSavedAsOneCommandThatKeepsWhatTheFormDoesNotEdit(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	k := d.key("web", "openai", everyField).Key
	o := d.operator()
	before := d.actions()

	review := edit(t, o, k.ID).review("daily_cap", "$7.25", "cidrs", "198.51.100.0/24, 192.0.2.7")
	if review.status != 200 {
		t.Fatalf("review: %d %s", review.status, readable(review.body))
	}
	c := confirmationOn(review.body)
	checkReads(t, c, "Save the changes to web?", "Daily cap", "$5.00", "$7.25", "Allowed networks", "203.0.113.0/24", "192.0.2.7",
		"What this does", "next request", "What it does not touch", "Can it be undone?", "Save changes", "Change something")
	if strings.Contains(readable(c), "Monthly cap") {
		t.Error("a setting that does not change is listed")
	}
	m := shownCommandCode.FindStringSubmatch(c)
	if m == nil {
		t.Fatal("no command")
	}
	if command := html.UnescapeString(m[1]); !strings.HasPrefix(command, "kman key update "+k.ID+" --policy '{") ||
		!strings.HasSuffix(command, "}' --if-revision "+d.read(k.ID).Revision) || strings.Contains(command, "--ttl") {
		t.Errorf("command: %s", command)
	}
	if got := d.actions(); len(got) != len(before) {
		t.Errorf("a review changed something: %v", got[len(before):])
	}

	action, form := confirmedOn(t, review.body)
	saved := o.post(action, form)
	if saved.status != 200 || saved.header.Get("HX-Replace-Url") != "/ui/keys/"+k.ID {
		t.Fatalf("save: %d at %q: %s", saved.status, saved.header.Get("HX-Replace-Url"), readable(saved.body))
	}
	checkReads(t, saved.body, "Saved.", "Where it is used")
	got := d.read(k.ID)
	want := strings.Replace(everyField, `"daily_cap_micro":5000000`, `"daily_cap_micro":7250000`, 1)
	want = strings.Replace(want, `["203.0.113.0/24","2001:db8::/32"]`, `["198.51.100.0/24","192.0.2.7/32"]`, 1)
	checkPolicy(t, got, want)
	if !got.ExpiresAt.Equal(k.ExpiresAt) {
		t.Errorf("a save that left the expiry alone moved it from %s to %s", k.ExpiresAt, got.ExpiresAt)
	}
	if after := d.actions(); len(after) != len(before)+1 || !strings.HasSuffix(after[len(after)-1], " key.update") {
		t.Errorf("recorded: %v", after[len(before):])
	}
}

// warningsOn are the warnings of a review, as they read.
func warningsOn(review string) string {
	var out []string
	for _, part := range strings.Split(confirmationOn(review), `<div class="callout tone-warn" role="alert">`)[1:] {
		part, _, _ = strings.Cut(part, "</ul>")
		out = append(out, readable(part))
	}
	return strings.Join(out, " | ")
}

func TestTheReviewWarnsWhenAChangeMakesTheKeyAKeyAtRisk(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	d.upstream("github")
	o := d.operator()
	const both = `{"allowed_cidrs":["203.0.113.0/24"],"allowed_countries":["DE"],"daily_cap_micro":10000000,"monthly_cap_micro":90000000}`
	for _, tc := range []struct {
		name, policy string
		typed        []string
		warns        []string
		quiet        bool
	}{
		{name: "removing the only cap", policy: safePolicy, typed: []string{"daily_cap", ""},
			warns: []string{"Saving makes this a key at risk", "No spend cap: nothing stops what it spends"}},
		{name: "removing the only lock", policy: safePolicy, typed: []string{"cidrs", ""},
			warns: []string{"Saving makes this a key at risk", "Open to any address: whoever has the key can use it from anywhere"}},
		{name: "removing the second reason", policy: `{"daily_cap_micro":10000000}`, typed: []string{"daily_cap", ""},
			warns: []string{"Saving adds to why this is a key at risk", "No spend cap"}},
		{name: "a cap below today’s spend", policy: safePolicy, typed: []string{"daily_cap", "1"},
			warns: []string{"At its daily cap: kman refuses its requests as soon as you save"}},
		{name: "a cap near today’s spend", policy: safePolicy, typed: []string{"daily_cap", "2.25"},
			warns: []string{"88% of its daily cap"}},
		{name: "an expiry that is nearly here", policy: safePolicy, typed: []string{"ttl", "1d"},
			warns: []string{"Expires in 24 h"}},
		{name: "removing one of two caps and one of two locks", policy: both, typed: []string{"daily_cap", "", "countries", ""}, quiet: true},
		{name: "a change that guards nothing less", policy: `{}`, typed: []string{"rpm", "10"}, quiet: true},
	} {
		k := d.key(strings.Map(func(r rune) rune {
			if r < 'a' || r > 'z' {
				return '-'
			}
			return r
		}, tc.name), "openai", tc.policy).Key.ID
		d.spends(k, 2_000_000, 2_000_000)
		review := edit(t, o, k).review(tc.typed...)
		if review.status != 200 {
			t.Errorf("%s: %d %s", tc.name, review.status, readable(review.body))
			continue
		}
		warns := warningsOn(review.body)
		if tc.quiet && warns != "" {
			t.Errorf("%s warns: %s", tc.name, warns)
		}
		for _, want := range tc.warns {
			if !strings.Contains(warns, want) {
				t.Errorf("%s: no %q in %q", tc.name, want, warns)
			}
		}
		// A save that adds a reason is marked as the dangerous kind.
		if danger := strings.Contains(review.body, `<section class="confirm is-danger"`); danger != !tc.quiet {
			t.Errorf("%s: danger %t", tc.name, danger)
		}
	}

	repo := d.key("repo-bot", "github", `{"allowed_cidrs":["203.0.113.0/24"]}`).Key.ID
	e := edit(t, o, repo)
	checkReads(t, paneOf(o.get(e.path).body), "Leave the caps and the model list empty on this key")
	for _, typed := range [][]string{{"daily_cap", "5"}, {"models", "gpt-4o"}} {
		if warns := warningsOn(e.review(typed...).body); !strings.Contains(warns, "Every request will be refused") || !strings.Contains(warns, "unmetered_request") {
			t.Errorf("%s on an unmetered upstream: %q", typed[0], warns)
		}
	}
	// Without a cap, a key on it is not at risk for the want of one.
	if warns := warningsOn(e.review("rpm", "5").body); warns != "" {
		t.Errorf("a rate limit on an unmetered upstream warns: %s", warns)
	}
}

func (d *live) update(id string, u admin.KeyUpdate) {
	d.t.Helper()
	u.ID = id
	if _, err := d.svc.UpdateKey(d.asOwner(d.t.Context()), u); err != nil {
		d.t.Fatal(err)
	}
}

func TestSavingAfterTheKeyChangedElsewhereSaysSoAndShowsBoth(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	k := d.key("web", "openai", safePolicy).Key.ID
	o := d.operator()
	e := edit(t, o, k)

	// From a terminal, while the form is open.
	d.update(k, admin.KeyUpdate{Policy: json.RawMessage(`{"allowed_cidrs":["203.0.113.0/24"],"daily_cap_micro":3000000,"rpm_limit":5}`)})
	stored := d.read(k)
	entries := len(d.actions())

	got := e.review("daily_cap", "20", "countries", "DE")
	if got.status != 409 || confirmationOn(got.body) != "" {
		t.Fatalf("review: %d %s", got.status, readable(got.body))
	}
	page := readable(got.body)
	checkReads(t, got.body, "This key changed while you were editing. Nothing was saved.",
		"Setting When you opened the form Stored now In your form",
		// Both changed it: what was typed stays, beside what is stored.
		"Daily cap $10.00 $3.00 changed elsewhere 20",
		// Changed elsewhere alone: the form takes it.
		"Requests a minute No limit 5 changed elsewhere You left it: now the stored value",
		// Changed here alone.
		"Allowed countries Any country Any country DE")
	if strings.Contains(page, "Allowed networks $") || strings.Contains(page, "Allowed networks 203") {
		t.Error("a setting nobody changed is listed")
	}
	again := editing{t: t, o: o, path: e.path, form: filledIn(t, got.body, "policy-form")}
	for name, want := range map[string]string{"daily_cap": "20", "countries": "DE", "rpm": "5", "cidrs": "203.0.113.0/24"} {
		if v := again.form.Get(name); v != want {
			t.Errorf("after the conflict %s holds %q, want %q", name, v, want)
		}
	}
	if after := d.read(k); string(after.Policy) != string(stored.Policy) || len(d.actions()) != entries {
		t.Errorf("a conflicting review saved something: %s", after.Policy)
	}

	// Seen both, the operator saves.
	if saved := again.save(); saved.status != 200 {
		t.Fatalf("save: %d %s", saved.status, readable(saved.body))
	}
	checkPolicy(t, d.read(k), `{"allowed_cidrs":["203.0.113.0/24"],"allowed_countries":["DE"],"daily_cap_micro":20000000,"rpm_limit":5}`)
}

func TestAChangeBetweenTheReviewAndTheSaveIsNotWrittenOver(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	k := d.key("web", "openai", safePolicy).Key.ID
	o := d.operator()
	review := edit(t, o, k).review("daily_cap", "20")
	action, form := confirmedOn(t, review.body)

	d.update(k, admin.KeyUpdate{Policy: json.RawMessage(`{"daily_cap_micro":1000000}`)})
	entries := len(d.actions())
	got := o.post(action, form)
	if got.status != 409 {
		t.Fatalf("save: %d %s", got.status, readable(got.body))
	}
	checkReads(t, got.body, "This key changed while you were editing. Nothing was saved.", "Daily cap $10.00 $1.00 changed elsewhere 20",
		"Allowed networks 203.0.113.0/24 Any address changed elsewhere")
	checkPolicy(t, d.read(k), `{"daily_cap_micro":1000000}`)
	if len(d.actions()) != entries {
		t.Error("a refused save was recorded")
	}
}

func TestASaveHeldToAnExpiryThatMovedShowsBoth(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	k := d.key("web", "openai", safePolicy).Key.ID
	o := d.operator()
	e := edit(t, o, k)
	week := int64(7 * 24 * 3600)
	d.update(k, admin.KeyUpdate{TTLSeconds: &week})
	moved := d.read(k).ExpiresAt

	got := e.review("ttl", "30d")
	if got.status != 409 {
		t.Fatalf("review: %d %s", got.status, readable(got.body))
	}
	checkReads(t, got.body, "Nothing was saved", "Expiry", "changed elsewhere 30 days from now")
	if !d.read(k).ExpiresAt.Equal(moved) {
		t.Error("the expiry moved")
	}
	if form := filledIn(t, got.body, "policy-form"); form.Get("ttl") != "30d" {
		t.Errorf("the expiry chosen is lost: %v", form)
	}
}

func TestChangesTheFormDoesNotTouchAreNoConflict(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	k := d.key("web", "openai", safePolicy).Key.ID
	o := d.operator()

	// Its note and state change while the form is open, and again after the review.
	e := edit(t, o, k)
	note := "billing"
	d.update(k, admin.KeyUpdate{Note: &note})
	review := e.review("daily_cap", "20")
	if review.status != 200 || confirmationOn(review.body) == "" {
		t.Fatalf("review: %d %s", review.status, readable(review.body))
	}
	if _, err := d.svc.DisableKey(d.asOwner(t.Context()), containRequest(k)); err != nil {
		t.Fatal(err)
	}
	action, form := confirmedOn(t, review.body)
	if saved := o.post(action, form); saved.status != 200 {
		t.Fatalf("save: %d %s", saved.status, readable(saved.body))
	}
	if got := d.read(k); got.Note != "billing" || got.Status != "disabled" {
		t.Errorf("the key: %+v", got)
	}

	// A setting without a field changes: saving keeps its new value.
	e = edit(t, o, k)
	d.update(k, admin.KeyUpdate{Policy: json.RawMessage(`{"allowed_cidrs":["203.0.113.0/24"],"daily_cap_micro":20000000,"learning_period":"1d"}`)})
	review = e.review("rpm", "9")
	if review.status != 200 {
		t.Fatalf("review: %d %s", review.status, readable(review.body))
	}
	checkReads(t, confirmationOn(review.body), "detection rules of this key changed elsewhere", "Saving keeps them")
	action, form = confirmedOn(t, review.body)
	// And once more after the review: nothing is saved, and the new review is shown.
	d.update(k, admin.KeyUpdate{Policy: json.RawMessage(`{"allowed_cidrs":["203.0.113.0/24"],"daily_cap_micro":20000000,"learning_period":"2d"}`)})
	refused := o.post(action, form)
	if refused.status != 409 {
		t.Fatalf("save: %d %s", refused.status, readable(refused.body))
	}
	checkReads(t, refused.body, "Nothing was saved yet", "Check the review again")
	action, form = confirmedOn(t, refused.body)
	if saved := o.post(action, form); saved.status != 200 {
		t.Fatalf("save: %d %s", saved.status, readable(saved.body))
	}
	checkPolicy(t, d.read(k), `{"allowed_cidrs":["203.0.113.0/24"],"daily_cap_micro":20000000,"learning_period":"2d","rpm_limit":9}`)
}

func TestWhatIsWrongWithAFieldIsSaidBesideItAndNothingIsLost(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	k := d.key("web", "openai", safePolicy).Key.ID
	o := d.operator()
	e := edit(t, o, k)
	before := d.read(k)
	for _, tc := range []struct{ field, typed, says string }{
		{"daily_cap", "ten", "Write dollars such as 25 or 2.50"},
		{"daily_cap", "0", "An amount of 0 is refused"},
		{"daily_cap", "-1", "Write dollars"},
		{"daily_cap", "1,000", "Write dollars"},
		{"daily_cap", "0.0000001", "six decimal places"},
		{"daily_cap", "99999999999999999999", "too large"},
		{"monthly_cap", "5", "below the daily cap"},
		{"daily_budget", "11", "above the daily cap"},
		{"percents", "80, 50", "rising percentages"},
		{"cidrs", "203.0.113.5/24", "Did you mean 203.0.113.0/24?"},
		{"cidrs", "office", "office: Use an address or a network"},
		{"cidrs", "0.0.0.0/0", "every address"},
		{"cidrs", "192.0.2.1\n192.0.2.1/32", "listed twice"},
		{"countries", "Germany", "two-letter country code"},
		{"models", "*", "leave the field empty"},
		{"models", "a*b", "may only end an id"},
		{"paths", "/v1/embeddings", "a method in capitals or *"},
		{"rpm", "1.5", "whole number"},
		{"ttl", "5y", "Choose one of the expiries"},
	} {
		got := e.review(tc.field, tc.typed)
		if got.status != 400 || confirmationOn(got.body) != "" {
			t.Errorf("%s %q: %d", tc.field, tc.typed, got.status)
			continue
		}
		_, said, _ := strings.Cut(got.body, `id="policy-`+tc.field+`-error"`)
		said, _, _ = strings.Cut(said, "</p>")
		if !strings.Contains(readable("<p "+said), tc.says) {
			t.Errorf("%s %q: beside the field %q, want %q", tc.field, tc.typed, readable("<p "+said), tc.says)
		}
		if form := filledIn(t, got.body, "policy-form"); tc.field != "ttl" && form.Get(tc.field) != tc.typed {
			t.Errorf("%s: what was typed is lost: %q", tc.field, form.Get(tc.field))
		}
		if !strings.Contains(got.body, `aria-invalid="true"`) {
			t.Errorf("%s %q: not marked invalid", tc.field, tc.typed)
		}
	}
	if after := d.read(k); string(after.Policy) != string(before.Policy) {
		t.Errorf("saved: %s", after.Policy)
	}
	// Nothing changed is said, and offers no save.
	got := e.review("daily_cap", "10.00")
	if got.status != 200 || confirmationOn(got.body) != "" {
		t.Errorf("nothing changed: %d", got.status)
	}
	checkReads(t, got.body, "Nothing is changed yet")
}

func TestChangingYourMindReturnsToTheFormAsItWas(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	k := d.key("web", "openai", safePolicy).Key.ID
	o := d.operator()
	review := edit(t, o, k).review("daily_cap", "20", "models", "gpt-a\ngpt-b")
	action, form := confirmedOn(t, review.body)
	form.Set("change", "1")
	back := o.post(action, form)
	if got := filledIn(t, back.body, "policy-form"); back.status != 200 || got.Get("daily_cap") != "20" || got.Get("models") != "gpt-a\ngpt-b" {
		t.Errorf("%d %v", back.status, got)
	}
	checkPolicy(t, d.read(k), safePolicy)
}

func TestThePolicyPagesExplainTheirWords(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	k := d.key("web", "openai", safePolicy).Key.ID
	e := edit(t, d.operator(), k)
	form := paneOf(e.o.get(e.path).body)
	for _, term := range []string{"Spend cap", "Soft budget", "Address lock"} {
		if !strings.Contains(form, `<strong>`+term+`.</strong>`) {
			t.Errorf("the form does not explain %q", term)
		}
	}
	if review := e.review("daily_cap", "").body; !strings.Contains(confirmationOn(review), `<strong>Key at risk.</strong>`) {
		t.Error("the warning does not explain a key at risk")
	}
}

func TestTheReviewOfAKeyThatCannotBeUsedSaysSo(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	past := d.key("demo", "openai", safePolicy).Key.ID
	d.expire(past, time.Now().Add(-time.Hour))
	o := d.operator()
	checkReads(t, confirmationOn(edit(t, o, past).review("rpm", "5").body), "The key has expired: it stays refused until it has a new expiry")
	again := confirmationOn(edit(t, o, past).review("rpm", "5", "ttl", "7d").body)
	if strings.Contains(readable(again), "stays refused") {
		t.Error("with a new expiry it still says the key stays refused")
	}
}
