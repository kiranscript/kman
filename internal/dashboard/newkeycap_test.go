package dashboard

import (
	"net/url"
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
)

// newKeyForm is the create form as it first opens, with what is typed into it.
func newKeyForm(t *testing.T, o *signedIn, typed ...string) url.Values {
	t.Helper()
	form := filledIn(t, o.get(newKeyPath).body, "new-key-form")
	for i := 0; i < len(typed); i += 2 {
		form.Set(typed[i], typed[i+1])
	}
	return form
}

func (d *live) onlyKey() admin.Key {
	d.t.Helper()
	keys, err := d.svc.ListKeys(d.asOwner(d.t.Context()), admin.KeyQuery{})
	if err != nil || len(keys.Keys) != 1 {
		d.t.Fatal(keys, err)
	}
	return keys.Keys[0]
}

func TestTheCreateFormStartsWithADailyCapOfFiveDollars(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	o := d.operator()

	page := o.get(newKeyPath).body
	checkReads(t, paneOf(page), "Daily cap", "GET /v1/models", "403 unmetered_request", "403 unknown_model_price")
	form := newKeyForm(t, o, "name", "web")
	if got := form.Get("daily_cap"); got != "5" {
		t.Fatalf("the form starts with a cap of %q", got)
	}
	review := o.post(newKeyPath, form).body
	c := confirmationOn(review)
	checkReads(t, c, "daily spend cap of $5.00", "403 unmetered_request", "open to any address")
	if strings.Contains(readable(c), "no spend cap") {
		t.Errorf("a capped key is said to have none: %s", readable(c))
	}
	if got, want := commandOn(c), `kman key create web --upstream openai --policy '{"daily_cap_micro":5000000}'`; got != want {
		t.Errorf("command %q, want %q", got, want)
	}
	if made := o.post(newKeyPath, formOf(review, "create-key-form")); made.status != 200 {
		t.Fatalf("create: %d %s", made.status, readable(made.body))
	}
	checkPolicy(t, d.onlyKey(), `{"daily_cap_micro":5000000}`)
}

func TestAClearedCapStaysClearedAndMakesAKeyWithNone(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	o := d.operator()

	review := o.post(newKeyPath, newKeyForm(t, o, "daily_cap", "")).body
	checkReads(t, confirmationOn(review), "no spend cap")
	form := formOf(review, "create-key-form")
	change := url.Values{"change": {"1"}}
	for name, v := range form {
		change[name] = v
	}
	if got := filledIn(t, o.post(newKeyPath, change).body, "new-key-form").Get("daily_cap"); got != "" {
		t.Errorf("the cleared cap came back as %q", got)
	}
	if made := o.post(newKeyPath, form); made.status != 200 {
		t.Fatalf("create: %d %s", made.status, readable(made.body))
	}
	checkPolicy(t, d.onlyKey(), `{}`)
}

func TestTheCreateFormRefusesACapItCannotRead(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	o := d.operator()
	for _, typed := range []string{"ten", "0", "-1"} {
		got := o.post(newKeyPath, newKeyForm(t, o, "daily_cap", typed))
		if said, marked := problemAt(got.body, "new-key-daily-cap", "daily_cap"); got.status != 400 || !marked || said == "" {
			t.Errorf("a cap of %q: %d, %q", typed, got.status, said)
		}
	}
}

// On an upstream kman cannot price, a cap would refuse every request.
func TestTheCreateFormSetsNoCapWhereKmanCannotPrice(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("github")
	o := d.operator()
	if page := o.get(newKeyPath).body; strings.Contains(page, `name="daily_cap"`) {
		t.Error("a cap is offered on an upstream kman cannot price")
	}

	// With a choice of upstreams the cap is there before one is chosen.
	d.upstream("openai")
	upstreams := d.upstreams()
	var github string
	for _, u := range upstreams {
		if u.Name == "github" {
			github = u.Credentials[0].ID
		}
	}
	form := newKeyForm(t, o, "credential", github)
	if got := form.Get("daily_cap"); got != "5" {
		t.Fatalf("the form starts with a cap of %q", got)
	}
	review := o.post(newKeyPath, form).body
	checkReads(t, confirmationOn(review), "No spend cap is set", "kman cannot price")
	if got, want := commandOn(confirmationOn(review)), "kman key create --upstream github"; got != want {
		t.Errorf("command %q, want %q", got, want)
	}
	if made := o.post(newKeyPath, formOf(review, "create-key-form")); made.status != 200 {
		t.Fatalf("create: %d %s", made.status, readable(made.body))
	}
	checkPolicy(t, d.onlyKey(), `{}`)

	// A cap the operator chose is not dropped unsaid.
	form.Set("daily_cap", "20")
	got := o.post(newKeyPath, form)
	if said, marked := problemAt(got.body, "new-key-daily-cap", "daily_cap"); got.status != 400 || !marked || !strings.Contains(said, "cannot price") {
		t.Errorf("a cap of 20 on github: %d, %q", got.status, said)
	}
}
