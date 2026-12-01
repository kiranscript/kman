package dashboard

import (
	"errors"
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/policy"
	"github.com/kiranscript/kman/internal/store"
)

func TestWhatKmanRefusesIsSaidAndTheFormKept(t *testing.T) {
	// kman without a country database, as cmd/kman refuses a country lock then.
	d := serveInstall(t, func(o *admin.Options) {
		o.NormalizePolicy = func(raw []byte) (int, []byte, error) {
			if strings.Contains(string(raw), "allowed_countries") {
				return 0, nil, errors.New("the policy: allowed_countries needs a GeoIP country database, and this kman has none")
			}
			return policy.Normalize(raw)
		}
	})
	d.upstream("openai")
	k := d.key("web", "openai", safePolicy).Key.ID
	o := d.operator()

	got := edit(t, o, k).save("countries", "DE")
	if got.status != 400 {
		t.Fatalf("%d %s", got.status, readable(got.body))
	}
	checkReads(t, got.body, "That was not done", "needs a GeoIP country database", "kman refused this setting")
	if form := filledIn(t, got.body, "policy-form"); form.Get("countries") != "DE" {
		t.Errorf("the form lost what was typed: %v", form)
	}
	checkPolicy(t, d.read(k), safePolicy)

	// An expiry past the longest lifetime, which the form does not know.
	longest := int64(100 * 24 * 3600)
	if _, err := d.svc.UpdateSettings(d.asOwner(t.Context()), admin.SettingsUpdate{MaxKeyLifetimeSeconds: &longest}); err != nil {
		t.Fatal(err)
	}
	got = edit(t, o, k).save("ttl", "180d")
	if got.status != 400 {
		t.Fatalf("%d %s", got.status, readable(got.body))
	}
	checkReads(t, got.body, "may not outlive", "Choose a nearer expiry")
}

func TestOnlyAKeyThatCanBeChangedHasTheForm(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	gone := d.key("gone", "openai", safePolicy).Key.ID
	later := d.key("later", "openai", safePolicy).Key.ID
	newer := d.key("newer", "openai", safePolicy).Key.ID
	decoy := d.canary("decoy", "a wiki page").Canary.ID
	o := d.operator()
	open := edit(t, o, later)
	review := open.review("rpm", "5")
	ctx := d.asOwner(t.Context())
	for _, id := range []string{gone, later} {
		if _, err := d.svc.RevokeKey(ctx, containRequest(id)); err != nil {
			t.Fatal(err)
		}
	}
	for _, id := range []string{gone, decoy} {
		page := o.get("/ui/keys/" + id + "/edit")
		if page.status != 200 || strings.Contains(page.body, "policy-form") || strings.Contains(page.body, "/edit\"") {
			t.Errorf("%s: %d, a form or its button", id, page.status)
		}
		if strings.Contains(o.get("/ui/keys/"+id).body, "Edit policy") {
			t.Errorf("%s: the key page offers editing", id)
		}
	}
	if page := o.get("/ui/keys/nokey123/edit"); page.status != 404 {
		t.Errorf("no such key: %d", page.status)
	}
	// Revoked while the form or its review was open.
	action, form := confirmedOn(t, review.body)
	for what, got := range map[string]answer{"saving": o.post(action, form), "reviewing": open.review("rpm", "6")} {
		if got.status != 409 || strings.Contains(got.body, "policy-form") {
			t.Errorf("%s a revoked key: %d %s", what, got.status, readable(got.body))
		}
		checkReads(t, got.body, "That was not done", "Revoked")
	}

	// A setting this kman does not know is not written over.
	if err := d.db.Do(t.Context(), func(tx *store.Tx) error {
		row, err := tx.Key(newer)
		if err != nil {
			return err
		}
		row.PolicyJSON = `{"from_a_newer_kman":true,"rpm_limit":5}`
		_, err = tx.UpdateKey(row)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	page := o.get("/ui/keys/" + newer + "/edit")
	if strings.Contains(page.body, "policy-form") {
		t.Error("a policy with an unknown setting has a form")
	}
	checkReads(t, page.body, "settings this page does not know", "kman key show "+newer)

	// A form that is not one the page sent changes nothing.
	fine := d.key("fine", "openai", safePolicy).Key.ID
	e := edit(t, o, fine)
	e.form.Set("was_policy", "not json")
	if got := e.review(); got.status != 400 {
		t.Errorf("a broken form: %d", got.status)
	}
	checkPolicy(t, d.read(fine), safePolicy)
}
