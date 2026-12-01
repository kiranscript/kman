package dashboard

import (
	"encoding/json"
	"html"
	"net/url"
	"reflect"
	"regexp"
	"strings"
	"testing"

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
