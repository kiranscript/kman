package dashboard

// The tables that run on, in the browser: the audit log and the feed.

import (
	"strconv"
	"testing"

	"github.com/chromedp/cdproto/input"
	"github.com/chromedp/chromedp"

	"github.com/kiranscript/kman/internal/admin"
)

const (
	firstEntry = `document.querySelector('[data-stream-rows] tr')?.textContent.replace(/\s+/g, ' ') ?? ''`
	entryCount = `document.querySelectorAll('[data-stream-rows] > tr').length`
	entryPill  = `document.querySelector('[data-stream-pill]:not([hidden])')?.textContent.trim() ?? ''`
)

// point rests the pointer on an element, and away moves it to a corner where
// there is nothing.
func (b *browser) point(selector string) {
	b.t.Helper()
	at := eval[[]float64](b, `(() => { const r = document.querySelector(`+quoteJS(selector)+`).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2] })()`)
	b.pointAt(at[0], at[1])
}

func (b *browser) pointAt(x, y float64) {
	b.t.Helper()
	if _, err := chromedp.Call(b.ctx, input.DispatchMouseEvent, input.DispatchMouseEventParams{Type: input.DispatchMouseEventTypeMouseMoved, X: x, Y: y}); err != nil {
		b.t.Fatal(err)
	}
}

// aChange makes an audit entry whose row reads the name.
func (d *live) aChange(name string) {
	d.t.Helper()
	if _, err := d.svc.CreateAdminToken(d.asOwner(d.t.Context()), admin.CreateAdminTokenRequest{Name: name}); err != nil {
		d.t.Fatal(err)
	}
}

func TestAnActionTakenInAnotherWindowAppearsInTheAuditLogLive(t *testing.T) {
	b, d, _ := onALeak(t, "/ui/audit")
	b.run(`window.marker = 'never reloaded'`)
	other := b.window()
	other.open(d, "/ui/incidents/1/disable")
	other.settled()
	other.click(submitButton)
	b.until("the entry", `(`+firstEntry+`).includes('Disabled a key') && (`+firstEntry+`).includes('owner')`)
	if got := eval[string](b, `window.marker ?? 'reloaded'`); got != "never reloaded" {
		t.Error("the page was loaded again")
	}
	if eval[bool](b, `!!document.querySelector('[data-stream-pill]:not([hidden])')`) {
		t.Error("an entry was held back with nothing in its way")
	}
}

// New entries never move the row the operator is on: while the pointer rests on
// the rows, one of them has the focus or is opened, or the operator has read
// down the page, they wait behind a button.
func TestNewEntriesWaitWhileTheOperatorIsOnTheRows(t *testing.T) {
	b, d := signedInPage(t, "/ui/audit", func(d *live) {
		for i := range 30 {
			d.aChange("old" + strconv.Itoa(i))
		}
	})
	const second = `[data-stream-rows] tr:nth-child(5)`
	held := func(name, while string) {
		t.Helper()
		before := b.place(second)
		d.aChange(name)
		b.until(name+" to be held "+while, `(`+entryPill+`) === '1 new'`)
		if eval[bool](b, `document.querySelector('[data-stream-rows]').textContent.includes(`+quoteJS(name)+`)`) {
			t.Errorf("%s was put in %s", name, while)
		}
		if now := b.place(second); now != before {
			t.Errorf("a row moved %s: %s, then %s", while, before, now)
		}
	}
	shown := func(name, when string) {
		t.Helper()
		b.until(name+" to show "+when, `(`+firstEntry+`).includes(`+quoteJS(name)+`) && !(`+entryPill+`)`)
	}

	b.point(second)
	held("under-pointer", "under the pointer")
	b.pointAt(1, 1)
	shown("under-pointer", "once the pointer left")

	b.run(`document.querySelector('` + second + ` summary').focus()`)
	held("while-focused", "while a row has the focus")
	b.run(`document.activeElement.blur()`)
	shown("while-focused", "once the focus left")

	b.run(`document.querySelector('` + second + ` details').open = true`)
	held("while-open", "while a row is open")
	b.run(`document.querySelector('` + second + ` details').open = false`)
	shown("while-open", "once it was closed")

	b.run(`document.getElementById('pane').scrollTop = 600`)
	held("read-down", "while the page is read further down")
	// The button shows them, and goes to where they are.
	b.settled()
	b.click(`[data-stream-pill]`)
	shown("read-down", "when asked for")
	b.until("the top", `document.getElementById('pane').scrollTop === 0`)
}

// A page that lost the server and finds it again shows the log as it is, with
// nothing twice.
func TestAnAuditPageThatReconnectsShowsTheLogOnce(t *testing.T) {
	b, d := signedInPage(t, "/ui/audit", func(d *live) { d.aChange("first") })
	before := eval[int](b, entryCount)
	d.stop()
	b.until("the loss", `document.documentElement.dataset.link !== 'live'`)
	b.until("the page to say it is not live", `document.querySelector('[data-stream-state]').textContent.includes('Not live')`)
	d.aChange("meanwhile")
	d.resume()
	b.liveUpdates()
	b.until("the entry made meanwhile", `(`+firstEntry+`).includes('meanwhile')`)
	if got := eval[int](b, entryCount); got != before+1 {
		t.Errorf("%d rows, want %d", got, before+1)
	}
	b.until("live again", `!document.querySelector('[data-stream-state]').textContent.includes('Not live')`)
}

// Choosing a filter moves to its address, which reloads, and the page then
// takes only what the filter picks.
func TestAFilteredAuditLogStaysLive(t *testing.T) {
	revoke := func(d *live, name string) {
		d.aChange(name)
		if _, err := d.svc.RevokeAdminToken(d.asOwner(d.t.Context()), admin.AdminTokenName{Name: name}); err != nil {
			d.t.Fatal(err)
		}
	}
	b, d := signedInPage(t, "/ui/audit", func(d *live) { revoke(d, "first") })
	b.run(`document.querySelector('#audit-action').value = 'admin_token.revoke'`)
	b.settled()
	b.click(`.filters button`)
	b.until("the filter's address", `location.pathname === '/ui/audit/action/admin_token.revoke'`)
	b.until("the one revocation", entryCount+` === 1`)
	b.liveUpdates()
	revoke(d, "second")
	b.until("the new one, alone", `(`+firstEntry+`).includes('second') && `+entryCount+` === 2`)
	if got := eval[string](b, `document.querySelector('#pane .cli [data-copy-source]').textContent`); got != "kman audit --follow --action admin_token.revoke" {
		t.Errorf("command %q", got)
	}
	// An address that nothing matches yet says so, until something does.
	b.open(d, "/ui/audit/actor/ci-bot")
	b.until("no entry", `!document.querySelector('[data-stream-empty]').hidden && `+entryCount+` === 0`)
	if _, err := d.svc.CreateAdminToken(admin.WithCaller(t.Context(), admin.Caller{Actor: "ci-bot"}), admin.CreateAdminTokenRequest{Name: "third"}); err != nil {
		t.Fatal(err)
	}
	b.until("the first of theirs", entryCount+` === 1 && document.querySelector('[data-stream-empty]').hidden`)
}
