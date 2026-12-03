package dashboard

import (
	"strings"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
	"github.com/chromedp/chromedp/kb"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

// onALeak opens a page of an install with a key turned up in a new country.
func onALeak(t *testing.T, path string) (*browser, *live, string) {
	t.Helper()
	var key string
	b, d := signedInPage(t, path, func(d *live) { key = aLeak(d) })
	return b, d, key
}

// clicks follows a link or presses a button of the pane, as an operator does,
// and counts it.
type clicks struct {
	b *browser
	n int
}

func (c *clicks) on(selector string) {
	c.b.t.Helper()
	c.b.until(selector, `!!document.querySelector(`+quoteJS(selector)+`) && !document.querySelector('.htmx-request, .htmx-swapping, .htmx-settling')`)
	c.b.settled()
	c.b.click(selector)
	c.n++
}

const (
	pillShown    = `!!document.querySelector('[data-pane-changed]:not([hidden])')`
	secretShown  = `!!document.querySelector('#modal dialog:modal')`
	submitButton = `[data-confirm] button[type="submit"]`
)

func offering(action string) string {
	return `.checklist a.button[href="/ui/incidents/1/` + action + `"]`
}

// confirming waits for an action's confirmation to be open and ready.
func (b *browser) confirming() {
	b.t.Helper()
	b.until("the confirmation, with the focus", `document.activeElement === document.querySelector('.pane-body [data-confirm]')`)
}

func (b *browser) stepIs(n int, state string) {
	b.t.Helper()
	b.until("step "+count(int64(n))+" to be "+state, `document.querySelectorAll('.checklist > li')[`+count(int64(n-1))+`]?.classList.contains('step-`+state+`')`)
}

// From an incident's link to a disabled key is at most 3 clicks: the action,
// then its confirmation.
func TestFromAnIncidentsLinkToADisabledKeyIsTwoClicks(t *testing.T) {
	b, d, key := onALeak(t, "/ui/incidents/1")
	c := &clicks{b: b}
	c.on(offering("disable"))
	b.confirming()
	if got := eval[string](b, `location.pathname`); got != "/ui/incidents/1/disable" {
		t.Errorf("the confirmation is at %s", got)
	}
	if !eval[bool](b, `(() => { const r = document.querySelector(`+quoteJS(submitButton)+`).getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight })()`) {
		t.Error("the confirmation's button is out of sight")
	}
	c.on(submitButton)
	b.stepIs(3, "done")
	b.until("its own address", `location.pathname === '/ui/incidents/1'`)
	b.until("the word", `document.querySelector('#toasts').textContent.includes('Key disabled')`)
	if k, err := d.svc.GetKey(d.asOwner(t.Context()), admin.KeyRef{ID: key}); err != nil || k.Status != admin.KeyDisabled {
		t.Fatal("the key is not disabled", err)
	}
	if c.n > 3 {
		t.Errorf("%d clicks", c.n)
	}
	// The pointer rests on the checklist, which shows the change already: the
	// live update that brings it again says nothing.
	b.wait(2500 * time.Millisecond)
	if eval[bool](b, pillShown) {
		t.Error("the page says it has changed when it shows the change")
	}
	if got := eval[string](b, `document.querySelector('.app [data-row="incident-1"] a[aria-current]') ? 'selected' : ''`); got != "selected" {
		t.Error("the incident's row is not marked")
	}
}

// An open confirmation stays open, with what was typed into it, while the
// incident changes around it, and the checklist says that it has.
func TestALiveUpdateLeavesAnOpenConfirmationAlone(t *testing.T) {
	b, d, key := onALeak(t, "/ui/incidents/1")
	c := &clicks{b: b}
	c.on(offering("revoke"))
	b.confirming()
	if !eval[bool](b, `document.querySelector(`+quoteJS(submitButton)+`).disabled`) {
		t.Error("revoking is offered before the name is typed")
	}
	b.do(chromedp.SendKeys(chromedp.CSS(`[data-confirm-name]`), "we"))
	d.fire(key, "new_client", store.SeverityMedium, 0, newCountry("FR"))
	b.until("the head to change", `document.querySelector('[data-live-region="incident-head"]').textContent.includes('2 detections')`)
	b.wait(1500 * time.Millisecond)
	if got := eval[string](b, `document.querySelector('[data-confirm-name]')?.value ?? 'gone'`); got != "we" {
		t.Fatalf("what was typed is now %q", got)
	}
	b.do(chromedp.SendKeys(chromedp.CSS(`[data-confirm-name]`), "b"))
	b.until("revoking to be offered", `!document.querySelector(`+quoteJS(submitButton)+`).disabled`)
	c.on(submitButton)
	b.stepIs(4, "done")
}

// An incident that is acknowledged, contained and resolved elsewhere ticks its
// checklist on an open page.
func TestTheChecklistTicksItselfLive(t *testing.T) {
	b, d, key := onALeak(t, "/ui/incidents/1")
	b.stepIs(1, "current")
	ctx := d.asOwner(t.Context())
	if _, err := d.svc.DisableKey(ctx, admin.ContainKeyRequest{ID: key, IncidentID: 1}); err != nil {
		t.Fatal(err)
	}
	b.stepIs(3, "done")
	d.resolve(1, "confirmed")
	b.stepIs(6, "done")
	b.until("the head", `document.querySelector('[data-live-region="incident-head"]').textContent.includes('Resolved: confirmed')`)
	b.until("the timeline", `document.querySelector('[data-live-region="incident-timeline"]').textContent.includes('Resolved as confirmed')`)
	if eval[bool](b, pillShown) {
		t.Error("an update was held back with nothing in its way")
	}
}

// Rotating shows the new secret once. The incident it resolves updates the page
// behind the modal and leaves the modal alone, and the secret is gone once the
// modal closes, and after Back.
func TestARotatedSecretIsShownOnceAndGoneAfterClosingAndBack(t *testing.T) {
	b, _, _ := onALeak(t, "/ui/")
	b.visit("/ui/incidents/1")
	c := &clicks{b: b}
	c.on(offering("acknowledge"))
	b.confirming()
	c.on(submitButton)
	b.stepIs(1, "done")
	c.on(offering("rotate"))
	b.confirming()
	c.on(submitButton)
	b.until("the secret", secretShown)
	secret := eval[string](b, `document.querySelector('#modal [data-copy-source]').textContent`)
	if !secretValue.MatchString(secret) {
		t.Fatalf("the modal shows %d characters, no key", len(secret))
	}
	b.stepIs(5, "current")
	b.wait(2500 * time.Millisecond) // the live update of the resolution
	b.press(kb.Escape)
	if !eval[bool](b, secretShown) || !eval[bool](b, `document.querySelector('#modal').textContent.includes(`+quoteJS(secret)+`)`) {
		t.Fatal("the secret went before it was saved")
	}
	b.click(`[data-secret-done]`)
	b.until("the secret to go", `!document.querySelector('#modal dialog')`)
	absent := func(when string) {
		t.Helper()
		if strings.Contains(eval[string](b, everywhere), secret) {
			t.Errorf("%s the secret is still in the page, its address or its storage", when)
		}
	}
	absent("after closing")
	// Confirmations leave nothing behind in the history: Back leaves the incident.
	b.do(chromedp.Evaluate[chromedp.Void](`history.back()`))
	b.until("the page before", `location.pathname === '/ui/' && document.documentElement.dataset.link === 'live' && !!document.querySelector('[data-live-region="attention-summary"]')`)
	absent("after Back")
	b.do(chromedp.Evaluate[chromedp.Void](`history.forward()`))
	b.until("the incident again", `location.pathname === '/ui/incidents/1' && document.documentElement.dataset.link === 'live'`)
	absent("after Forward")
}

// Keyboard alone: the offered action is reached, confirmed and done.
func TestAnActionIsTakenByKeyboard(t *testing.T) {
	b, _, _ := onALeak(t, "/ui/incidents/1")
	b.settled()
	b.run(`document.querySelector(` + quoteJS(offering("acknowledge")) + `).focus()`)
	b.press(kb.Enter)
	b.confirming()
	// Tab goes on from the confirmation to its button.
	for range 8 {
		b.press(kb.Tab)
		if eval[bool](b, `document.activeElement === document.querySelector(`+quoteJS(submitButton)+`)`) {
			break
		}
	}
	b.press(kb.Enter)
	b.stepIs(1, "done")
}

// Why a change was not made is brought to the operator, who is far down the
// page at the confirmation.
func TestARefusedChangeIsBroughtIntoSight(t *testing.T) {
	b, d, _ := onALeak(t, "/ui/incidents/1")
	b.do(chromedp.EmulateViewport(1024, 600))
	c := &clicks{b: b}
	c.on(offering("disable"))
	b.confirming()
	d.resolve(1, "confirmed") // from a terminal, meanwhile
	c.on(submitButton)
	b.until("why, with the focus", `document.activeElement === document.querySelector('.pane-body .refusal') && document.activeElement.textContent.includes('already resolved')`)
	if !eval[bool](b, `(() => { const r = document.activeElement.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight })()`) {
		t.Error("the refusal is out of sight")
	}
}

// What there is to do comes into sight with the incident, at the size an
// operator on a laptop has.
func TestTheFirstStepIsInSightAsAnIncidentOpens(t *testing.T) {
	// Incident 1 of the busy install saw two things, and withholds addresses.
	b, _ := signedInPage(t, "/ui/incidents/1", aBusyInstall)
	if bottom := eval[float64](b, `document.querySelector(`+quoteJS(offering("acknowledge"))+`).getBoundingClientRect().bottom`); bottom > 768 {
		t.Errorf("the first step's button ends %.0f px down, below a 768 px window", bottom)
	}
}

// aLeakWithManyDetections is an install whose incident 1 saw several things: a
// new country, network, ASN and client, then a spike.
func aLeakWithManyDetections(d *live) {
	d.upstream("openai")
	k := d.key("support-bot", "openai", safePolicy)
	d.key("worker", "openai", safePolicy)
	for i, rule := range []string{"new_country", "new_network", "new_asn", "new_client", "rate_spike"} {
		e := newCountry("SG")
		e.Observed = rule + " seen"
		d.fire(k.Key.ID, rule, store.SeverityHigh, time.Duration(10-i)*time.Minute, e)
	}
}

// However much an incident saw, its response checklist comes before the
// evidence, so the first step's button is in sight when the page opens, from an
// alert's link, on a laptop and on a tablet.
func TestTheChecklistIsInSightForAnIncidentWithSeveralDetections(t *testing.T) {
	b, _ := signedInPage(t, "/ui/incidents/1", aLeakWithManyDetections)
	b.settled()
	for _, size := range []struct{ width, height int64 }{{1280, 800}, {768, 1024}} {
		b.do(chromedp.EmulateViewport(size.width, size.height))
		got := eval[string](b, `(() => {
			const r = document.querySelector(`+quoteJS(offering("acknowledge"))+`).getBoundingClientRect();
			return r.top >= 0 && r.bottom <= innerHeight ? '' : 'top ' + Math.round(r.top) + ', bottom ' + Math.round(r.bottom) + ' of ' + innerHeight
		})()`)
		if got != "" {
			t.Errorf("at %d x %d the first step's button is out of sight: %s", size.width, size.height, got)
		}
	}
	// The evidence follows the checklist, under a heading of its own.
	if !eval[bool](b, `(() => {
		const steps = document.querySelector('[data-live-region="incident-steps"]'), seen = document.querySelector('[data-live-region="incident-evidence"]');
		return !!(steps.compareDocumentPosition(seen) & Node.DOCUMENT_POSITION_FOLLOWING)
	})()`) {
		t.Error("the evidence comes before the checklist")
	}
}

// asSoonAs has the page act the moment it shows what selector finds, before it
// does anything else: no click and no live update can come sooner, and either
// may come that soon.
func (b *browser) asSoonAs(selector, act string) {
	b.t.Helper()
	b.run(`const seen = new MutationObserver(() => {
		const shown = document.querySelector(` + quoteJS(selector) + `);
		if (!shown) return;
		seen.disconnect();
		` + act + `;
	});
	seen.observe(document.body, { childList: true, subtree: true })`)
}

// A step offered by an answer just swapped in opens in place at the first click,
// however quick. Followed as a plain link instead, it would load a new page,
// which holds back the confirming click for a second.
func TestAnOfferAnswersAClickAsSoonAsItIsShown(t *testing.T) {
	b, _, _ := onALeak(t, "/ui/incidents/1")
	c := &clicks{b: b}
	c.on(offering("acknowledge"))
	b.confirming()
	b.run(`window.sameDocument = true`)
	b.asSoonAs(`.checklist > li.step-done ~ li a[href="/ui/incidents/1/disable"]`, `shown.click()`)
	c.on(submitButton)
	b.confirming()
	if !eval[bool](b, `window.sameDocument === true`) {
		t.Error("the click loaded a new page")
	}
	b.click(submitButton)
	b.stepIs(3, "done")
}

// A confirmation's button works as soon as it is shown. A rotation's sends
// nothing by itself, so an unanswered click would make no secret and say nothing.
func TestAConfirmationsButtonWorksAsSoonAsItIsShown(t *testing.T) {
	b, _, _ := onALeak(t, "/ui/incidents/1")
	b.settled()
	b.asSoonAs(submitButton, `shown.click()`)
	b.click(offering("rotate"))
	b.until("the secret", secretShown)
}

// A live update that arrives as a confirmation is shown leaves it open, such as
// one read before the confirmation was asked for, which does not hold it.
func TestALiveUpdateAsAConfirmationIsShownLeavesItOpen(t *testing.T) {
	b, _, _ := onALeak(t, "/ui/incidents/1")
	b.settled()
	b.asSoonAs(submitButton, `window.kman.apply({ op: 'region', target: 'incident-steps', html: '<p>As it stood before.</p>', revision: 'before' })`)
	b.click(offering("disable"))
	b.confirming()
	b.click(submitButton)
	b.stepIs(3, "done")
}
