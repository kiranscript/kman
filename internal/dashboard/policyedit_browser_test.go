package dashboard

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/chromedp/chromedp"

	"github.com/kiranscript/kman/internal/admin"
)

// elsewhereShown is the word beside the form that the key changed, "" for none.
const elsewhereShown = `[...document.querySelectorAll('.pane-body [data-edit-differs]')].filter((e) => e.getClientRects().length).map((e) => e.textContent.trim()).join()`

// A form open while its key changes is left as it is, says that it changed, and
// shows both on review.
func TestAChangeElsewhereLeavesAnOpenPolicyFormAlone(t *testing.T) {
	var id string
	b, d := signedInPage(t, "/ui/keys", func(d *live) {
		d.upstream("openai")
		id = d.key("web", "openai", safePolicy).Key.ID
	})
	b.click(`a.row[href="/ui/keys/` + id + `"]`)
	b.until("the key", `!!document.querySelector('[data-live-region="key-head"]')`)
	b.click(`.pane-head a[href="/ui/keys/` + id + `/edit"]`)
	b.until("the form", `!!document.querySelector('#policy-form') && document.activeElement.id === 'pane'`)
	b.liveUpdates()
	b.settled()
	b.do(chromedp.SendKeys(chromedp.CSS(`#policy-rpm`), "25"))
	if said := eval[string](b, elsewhereShown); said != "" {
		t.Fatalf("a form just opened says %q", said)
	}
	form := b.place(`#policy-form`)

	// A change of something the form does not edit says nothing.
	note := "billing"
	d.update(id, admin.KeyUpdate{Note: &note})
	b.until("the row to be current", `!!document.querySelector('[data-row="`+id+`"]')`)
	b.wait(1500 * time.Millisecond)
	if said := eval[string](b, elsewhereShown); said != "" {
		t.Errorf("a new note says %q", said)
	}

	d.update(id, admin.KeyUpdate{Policy: json.RawMessage(`{"allowed_cidrs":["203.0.113.0/24"],"daily_cap_micro":3000000}`)})
	b.until("the word that it changed", elsewhereShown+`.includes('Changed elsewhere')`)
	b.until("the form as it was", `document.querySelector('#policy-rpm').value === '25' && document.querySelector('#policy-daily_cap').value === '10' && document.activeElement.id === 'policy-rpm'`)
	if now := b.place(`#policy-form`); now != form {
		t.Errorf("the form moved: %s to %s", form, now)
	}

	b.click(`#policy-form button[type="submit"]`)
	b.until("both", `!!document.querySelector('.edit-conflict') && document.activeElement.classList.contains('edit-conflict')`)
	b.until("what was typed", `document.querySelector('#policy-rpm').value === '25' && document.querySelector('#policy-daily_cap').value === '3'`)
	// The word is gone: the form now starts from the key as it stands.
	if said := eval[string](b, elsewhereShown); said != "" {
		t.Errorf("after both are shown it still says %q", said)
	}
	b.settled()
	b.click(`#policy-form button[type="submit"]`)
	b.confirming()
	b.settled()
	b.click(submitButton)
	b.until("the key", `location.pathname === '/ui/keys/`+id+`' && !!document.querySelector('#toasts .toast')`)
	if got := d.read(id); string(got.Policy) != `{"allowed_cidrs":["203.0.113.0/24"],"rpm_limit":25,"daily_cap_micro":3000000}` {
		t.Errorf("stored %s", got.Policy)
	}

	// A key revoked under its form says it cannot be changed.
	b.open(d, "/ui/keys/"+id+"/edit")
	b.liveUpdates()
	if _, err := d.svc.RevokeKey(d.asOwner(t.Context()), containRequest(id)); err != nil {
		t.Fatal(err)
	}
	b.until("the word that it was revoked", elsewhereShown+`.includes('revoked')`)
}

// The first field to correct takes the focus, and the keyboard alone saves.
func TestThePolicyFormIsFilledAndSavedByKeyboard(t *testing.T) {
	var id string
	b, d := signedInPage(t, "/ui/keys", func(d *live) {
		d.upstream("openai")
		id = d.key("web", "openai", safePolicy).Key.ID
	})
	b.open(d, "/ui/keys/"+id+"/edit")
	b.settled()
	b.run(`document.querySelector('#policy-rpm').focus()`)
	b.do(chromedp.SendKeys(chromedp.CSS(`#policy-rpm`), "many\r"))
	b.until("the field to correct", `document.activeElement.id === 'policy-rpm' && document.activeElement.getAttribute('aria-invalid') === 'true'`)
	b.settled()
	b.run(`const f = document.activeElement; f.select()`)
	b.do(chromedp.SendKeys(chromedp.CSS(`#policy-rpm`), "12\r"))
	b.confirming()
	b.settled()
	b.run(`document.querySelector('.confirm button[type="submit"]').focus()`)
	b.press("\r")
	b.until("saved", `!!document.querySelector('#toasts .toast')`)
	if got := d.read(id); string(got.Policy) != `{"allowed_cidrs":["203.0.113.0/24"],"rpm_limit":12,"daily_cap_micro":10000000}` {
		t.Errorf("stored %s", got.Policy)
	}

	// What kman refuses at the save is read first, above the field it marks.
	b.open(d, "/ui/keys/"+id+"/edit")
	b.choose(`#policy-ttl`, "180d")
	b.reviewPolicy(policyReview)
	longest := int64(100 * 24 * 3600)
	if _, err := d.svc.UpdateSettings(d.asOwner(t.Context()), admin.SettingsUpdate{MaxKeyLifetimeSeconds: &longest}); err != nil {
		t.Fatal(err)
	}
	b.settled()
	b.click(submitButton)
	b.until("why, in focus and in sight", `document.activeElement.classList.contains('refusal') && document.activeElement.getBoundingClientRect().top > -2 && document.activeElement.getBoundingClientRect().top < innerHeight`)
}
