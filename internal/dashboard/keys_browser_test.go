package dashboard

import (
	"strings"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
	"github.com/chromedp/chromedp/kb"

	"github.com/kiranscript/kman/internal/store"
)

// shownKeys are the names of the keys the list shows, in order.
const shownKeys = `[...document.querySelectorAll('[data-live-list="keys"] > li')].filter((li) => li.getClientRects().length).map((li) => li.querySelector('.row-title').textContent.trim()).join()`

func (b *browser) shows(want string) {
	b.t.Helper()
	b.until("the keys "+want, shownKeys+` === `+quoteJS(want))
}

// choose sets a control as an operator does.
func (b *browser) choose(selector, value string) {
	b.t.Helper()
	b.run(`const f = document.querySelector(` + quoteJS(selector) + `); if (f.type === 'checkbox') f.checked = ` + quoteJS(value) + ` === 'on'; else f.value = ` + quoteJS(value) +
		`; f.dispatchEvent(new Event('input', {bubbles: true})); f.dispatchEvent(new Event('change', {bubbles: true}))`)
}

func TestTheKeyListIsFilteredAndSearchedInPlace(t *testing.T) {
	var web string
	b, d := signedInPage(t, "/ui/keys", func(d *live) {
		d.upstream("openai")
		web = d.key("web", "openai", safePolicy).Key.ID
		d.key("notebook", "openai", `{}`)
		d.key("batch", "openai", safePolicy)
		off := d.key("web-old", "openai", safePolicy).Key.ID
		if _, err := d.svc.DisableKey(d.asOwner(t.Context()), containRequest(off)); err != nil {
			t.Fatal(err)
		}
	})
	b.shows("notebook,batch,web,web-old")
	b.do(chromedp.SendKeys(chromedp.CSS(`[data-filter-search]`), "WEB"))
	b.shows("web,web-old")
	b.until("the count", `document.querySelector('[data-filter-count]').textContent === '2 of 4 keys'`)
	b.choose(`[data-filter-state]`, "disabled")
	b.shows("web-old")

	// What is filtered stays so while a key is opened and while keys change.
	b.click(`a.row[href$="/` + eval[string](b, `document.querySelector('[data-live-list="keys"] > li:not([data-filtered])').dataset.row`) + `"]`)
	b.until("the key", `location.pathname.startsWith('/ui/keys/') && !!document.querySelector('[data-live-region="key-head"]')`)
	b.liveUpdates()
	off := d.key("web-two", "openai", safePolicy).Key.ID
	b.until("the new row to be known", `!!document.querySelector('[data-new-pill="keys"]:not([hidden])') || !!document.querySelector('[data-row="`+off+`"]')`)
	b.wait(1500 * time.Millisecond)
	b.shows("web-old")
	b.choose(`[data-filter-state]`, "")
	b.choose(`[data-filter-search]`, "")
	b.choose(`[data-filter-risk]`, "on")
	b.until("only what is at risk", `!`+shownKeys+`.includes('batch') && `+shownKeys+`.includes('notebook')`)

	// Nothing matching says so, and offers the way back.
	b.choose(`[data-filter-search]`, "zzz")
	b.shows("")
	b.until("why", `document.querySelector('[data-filter-none]').getClientRects().length > 0 && document.querySelector('[data-filter-none]').textContent.includes('No key matches')`)
	b.click(`[data-filter-clear]`)
	b.until("every key", shownKeys+`.split(',').length >= 4 && !document.querySelector('[data-filter-none]').getClientRects().length`)

	// The keyboard moves through the rows that are shown.
	b.choose(`[data-filter-search]`, "web")
	b.run(`document.querySelector('a.row[href="/ui/keys/` + web + `"]').focus()`)
	b.press("j")
	b.until("the next row shown", `document.activeElement.querySelector('.row-title')?.textContent.trim().startsWith('web-')`)
	b.press("k")
	b.until("back", `document.activeElement.querySelector('.row-title')?.textContent.trim() === 'web'`)

	// Coming to the section again starts with every key.
	b.click(`.rail-item[data-section="upstreams"]`)
	b.until("upstreams", `location.pathname === '/ui/upstreams'`)
	b.click(`.rail-item[data-section="keys"]`)
	b.until("the filters to be clear", `document.querySelector('[data-filter-search]')?.value === ''`)
}

// A key's page follows the key: its first request, what is done to it from a
// terminal, and the incident that opens.
func TestAKeysPageFollowsTheKeyLive(t *testing.T) {
	var id string
	b, d := signedInPage(t, "/ui/keys", func(d *live) {
		d.upstream("openai")
		id = d.key("web", "openai", safePolicy).Key.ID
	})
	b.click(`a.row[href="/ui/keys/` + id + `"]`)
	b.until("the wait", `document.querySelector('.pane').textContent.includes('Waiting for its first request')`)
	b.liveUpdates()
	b.run(`document.activeElement.blur()`)
	d.seen(id, "DE", "openai-python/1", time.Second)
	b.until("the place", `document.querySelector('[data-live-region="key-used"]').textContent.includes('openai-python/1')`)
	b.until("the caller", `document.querySelector('[data-live-region="key-callers"]').textContent.includes('openai-python/1')`)
	b.until("the head", `document.querySelector('[data-live-region="key-head"]').textContent.includes('last seen')`)
	d.fire(id, "new_country", store.SeverityHigh, 0, newCountry("FR"))
	b.until("the incident", `document.querySelector('[data-live-region="key-incident"]').textContent.includes('Open incident 1')`)
	b.until("the row to mark it", `!!document.querySelector('[data-row="`+id+`"] .badge-severity')`)
	if _, err := d.svc.DisableKey(d.asOwner(t.Context()), containRequest(id)); err != nil {
		t.Fatal(err)
	}
	b.until("it to be disabled", `document.querySelector('[data-live-region="key-head"]').textContent.includes('Disabled.')`)
	b.until("enabling to be offered", `!!document.querySelector('.pane-body a[href="/ui/keys/`+id+`/enable"]')`)
}

// Every action of a key's head is confirmed in place. An open confirmation
// keeps what was typed while the key changes, and the new secret is shown once.
func TestAKeysActionsFromItsHead(t *testing.T) {
	var id string
	b, d := signedInPage(t, "/ui/keys", func(d *live) {
		d.upstream("openai")
		id = d.key("web", "openai", safePolicy).Key.ID
	})
	b.visit("/ui/keys/" + id)
	c := &clicks{b: b}
	action := func(name string) string { return `.key-page .actions a[href="/ui/keys/` + id + "/" + name + `"]` }
	c.on(action("disable"))
	b.confirming()
	c.on(submitButton)
	b.until("disabled", `document.querySelector('[data-live-region="key-head"]').textContent.includes('Disabled.')`)
	b.until("the key's own address", `location.pathname === '/ui/keys/`+id+`'`)
	c.on(action("enable"))
	b.confirming()
	c.on(submitButton)
	b.until("active", `!!document.querySelector(`+quoteJS(action("disable"))+`)`)

	c.on(action("rotate"))
	b.confirming()
	c.on(submitButton)
	b.until("the secret", secretShown)
	secret := eval[string](b, `document.querySelector('#modal [data-copy-source]').textContent`)
	if !secretValue.MatchString(secret) {
		t.Fatal("the modal shows no key")
	}
	b.press(kb.Escape)
	if !eval[bool](b, secretShown) {
		t.Fatal("the secret went before it was saved")
	}
	b.click(`[data-secret-done]`)
	b.until("the secret to go", `!document.querySelector('#modal dialog')`)
	if strings.Contains(eval[string](b, everywhere), secret) {
		t.Error("the secret is still in the page")
	}
	b.until("the history", `document.querySelector('[data-live-region="key-rotations"]').textContent.includes('Stopped working at once')`)

	c.on(action("revoke"))
	b.confirming()
	b.do(chromedp.SendKeys(chromedp.CSS(`[data-confirm-name]`), "we"))
	d.seen(id, "DE", "curl/8", 0)
	b.until("the page to change around it", `document.querySelector('[data-live-region="key-used"]').textContent.includes('curl/8')`)
	b.wait(1500 * time.Millisecond)
	if got := eval[string](b, `document.querySelector('[data-confirm-name]')?.value ?? 'gone'`); got != "we" {
		t.Fatalf("what was typed is now %q", got)
	}
	b.do(chromedp.SendKeys(chromedp.CSS(`[data-confirm-name]`), "b"))
	b.until("revoking to be offered", `!document.querySelector(`+quoteJS(submitButton)+`).disabled`)
	c.on(submitButton)
	b.until("revoked", `document.querySelector('[data-live-region="key-head"]').textContent.includes('refused for good') && !document.querySelector('.key-page .actions a')`)
}

// A key is created from the list by keyboard and mouse: the form is not drawn
// again while it is typed in, the secret is shown once, and the new key's page
// follows.
func TestAKeyIsCreatedFromTheList(t *testing.T) {
	b, d := signedInPage(t, "/ui/keys", func(d *live) { d.upstream("openai") })
	b.click(`.list-head a[href="/ui/keys/new"]`)
	// The pane takes the focus once it has arrived, so typing waits for that.
	b.until("the form", `location.pathname === '/ui/keys/new' && !!document.querySelector('.key-form') && document.activeElement.id === 'pane'`)
	b.liveUpdates()
	b.do(chromedp.SendKeys(chromedp.CSS(`#new-key-name`), "My App"))
	d.key("other", "openai", safePolicy) // a live change, meanwhile
	b.wait(2500 * time.Millisecond)
	if got := eval[string](b, `document.querySelector('#new-key-name').value + (document.activeElement.id)`); got != "My Appnew-key-name" {
		t.Fatalf("the form was drawn again: %q", got)
	}
	b.settled()
	b.press(kb.Enter)
	b.until("what is wrong, next to the field", `document.querySelector('#new-key-name-error')?.textContent.includes('1 to 63') && !document.querySelector('.htmx-settling')`)
	b.wait(300 * time.Millisecond)
	if got := eval[string](b, `document.activeElement.id`); got != "new-key-name" {
		t.Errorf("the focus is on %q, not on the field to correct", got)
	}
	b.run(`const f = document.querySelector('#new-key-name'); f.value = ''; f.focus()`)
	b.do(chromedp.SendKeys(chromedp.CSS(`#new-key-name`), "my-app"))
	b.settled()
	b.press(kb.Enter)
	b.confirming()
	b.until("the command", `document.querySelector('.pane-body [data-confirm] code[data-copy-source]').textContent === 'kman key create my-app --upstream openai --policy \'{"daily_cap_micro":5000000}\''`)
	// Changing something goes back to the form as it was filled.
	b.settled()
	b.click(`.pane-body [data-confirm] button[name="change"]`)
	b.until("the form again, arrived", `document.querySelector('#new-key-name')?.value === 'my-app' && !document.querySelector('.pane-body [data-confirm]') &&
		document.activeElement.id === 'pane' && !document.querySelector('.htmx-request, .htmx-swapping, .htmx-settling')`)
	b.until("at the form's address", `location.pathname === '/ui/keys/new'`)
	b.settled()
	b.click(`.key-form button[type="submit"]`)
	b.confirming()
	b.settled()
	b.click(submitButton)
	b.until("the secret", secretShown)
	secret := eval[string](b, `document.querySelector('#modal [data-copy-source]').textContent`)
	lines := eval[string](b, `document.querySelector('#modal .app-lines [data-copy-source]').textContent`)
	if !secretValue.MatchString(secret) || lines != "export OPENAI_API_KEY="+secret+"\nexport OPENAI_BASE_URL=http://127.0.0.1:8080/v1" {
		t.Fatalf("the modal gives %q for a key of %d characters", strings.ReplaceAll(lines, secret, "<secret>"), len(secret))
	}
	b.click(`[data-secret-done]`)
	b.until("the secret to go", `!document.querySelector('#modal dialog')`)
	b.until("the new key's page", `location.pathname !== '/ui/keys/new' && document.querySelector('.pane h1').textContent.includes('my-app') && document.querySelector('.pane').textContent.includes('Waiting for its first request')`)
	b.until("its row", `[...document.querySelectorAll('[data-live-list="keys"] .row-title')].some((e) => e.textContent.trim() === 'my-app') || !!document.querySelector('[data-new-pill="keys"]:not([hidden])')`)
	if strings.Contains(eval[string](b, everywhere), secret) {
		t.Error("the secret is still in the page")
	}
	b.do(chromedp.Evaluate[chromedp.Void](`history.back()`))
	b.until("the key list again", `location.pathname === '/ui/keys' && document.documentElement.dataset.link === 'live' && !!document.querySelector('[data-live-region="keys-summary"]')`)
	if strings.Contains(eval[string](b, everywhere), secret) {
		t.Error("Back brought the secret back")
	}
}
