package dashboard

import (
	"strings"
	"testing"

	"github.com/chromedp/cdproto/input"
	"github.com/chromedp/cdproto/network"
	"github.com/chromedp/chromedp"
	"github.com/chromedp/chromedp/kb"
)

// requests records what the tab asks for from now on.
func (b *browser) requests() func() []string {
	b.t.Helper()
	var seen []string
	if err := chromedp.Listen(b.ctx, func(event any) {
		if e, ok := event.(*network.EventRequestWillBeSent); ok {
			b.mu.Lock()
			defer b.mu.Unlock()
			seen = append(seen, e.Request.Method+" "+e.Request.URL)
		}
	}); err != nil {
		b.t.Fatal(err)
	}
	if _, err := chromedp.Call(b.ctx, network.Enable, network.EnableParams{}); err != nil {
		b.t.Fatal(err)
	}
	return func() []string {
		b.mu.Lock()
		defer b.mu.Unlock()
		return append([]string(nil), seen...)
	}
}

// place is where an element is on the screen.
func (b *browser) place(selector string) string {
	b.t.Helper()
	return eval[string](b, `JSON.stringify(document.querySelector(`+quoteJS(selector)+`).getBoundingClientRect())`)
}

// A live update never steals the focus, never moves the row under the pointer,
// never re-renders a form being typed in and never shifts the layout, and the
// page fetches nothing because one arrived.
func TestALiveUpdateKeepsFocusScrollAndTyping(t *testing.T) {
	b := openBrowser(t)
	d, f := onSample(b, "/ui/incidents/1")
	const typed = "half a sentence"
	b.do(chromedp.SendKeys(chromedp.ID("note"), typed))
	const row = `#row-attention-8 a`
	b.run(`const frame = document.querySelector('[data-list-scroll]'); frame.scrollTop = 300; document.querySelector('` + row + `').focus({preventScroll: true})`)
	focused := b.place(row)
	scrolled := eval[int](b, `document.querySelector('[data-list-scroll]').scrollTop`)
	heading := b.place(`#pane h1`)
	asked := b.requests()

	// A new row at the top waits behind the pill; the row in focus changes where
	// it is; and the count changes.
	if err := f.change(t.Context(), func(rows []listRow) []listRow {
		rows[7].Title = "voice-agent, renamed to something much longer than it was"
		return append([]listRow{incidentRow(20, "just-opened")}, rows...)
	}); err != nil {
		t.Fatal(err)
	}
	b.until("the pill", `document.querySelector('[data-new-pill]:not([hidden])')?.textContent.trim() === '1 new'`)
	b.until("the row to change", `document.querySelector('`+row+` .row-title').textContent.includes('renamed')`)
	b.until("the count", `document.querySelector('.app [data-count="attention"]').textContent.trim() === '13'`)
	if eval[bool](b, `!!document.querySelector('#row-attention-20')`) {
		t.Error("a row above the ones shown was inserted at once")
	}
	if !eval[bool](b, `document.activeElement === document.querySelector('`+row+`')`) {
		t.Error("the update stole the focus")
	}
	if now := b.place(row); now != focused {
		t.Errorf("the row in focus moved: %s, then %s", focused, now)
	}
	if now := eval[int](b, `document.querySelector('[data-list-scroll]').scrollTop`); now != scrolled {
		t.Errorf("the list scrolled from %d to %d", scrolled, now)
	}
	if now := b.place(`#pane h1`); now != heading {
		t.Errorf("the pane shifted: %s, then %s", heading, now)
	}
	if got := eval[string](b, `document.getElementById('note').value`); got != typed {
		t.Errorf("the typed text is now %q", got)
	}

	// A part of the pane that holds what was typed is not rendered again; one
	// that holds nothing typed is.
	note, err := regionUpdate(t.Context(), "incident-note", words("replaced"))
	if err != nil {
		t.Fatal(err)
	}
	timeline, err := regionUpdate(t.Context(), "incident-timeline", words("Quiet for an hour."))
	if err != nil {
		t.Fatal(err)
	}
	f.push(note, timeline)
	b.until("the timeline", `document.querySelector('[data-live-region="incident-timeline"]').textContent.includes('Quiet')`)
	b.until("the held update", `document.querySelector('[data-pane-changed]:not([hidden])')`)
	if got := eval[string](b, `document.getElementById('note')?.value ?? 'gone'`); got != typed {
		t.Errorf("a form being typed in was rendered again: %q", got)
	}
	// Asking for the change still leaves the typing alone.
	b.click(`[data-pane-changed]`)
	if got := eval[string](b, `document.getElementById('note')?.value ?? 'gone'`); got != typed {
		t.Errorf("showing the change lost the typing: %q", got)
	}

	// A row the server no longer lists stays until the operator asks.
	if err := f.change(t.Context(), func(rows []listRow) []listRow { return append(rows[:4:4], rows[5:]...) }); err != nil {
		t.Fatal(err)
	}
	b.until("the row to be marked", `document.querySelector('#row-attention-4.is-gone')`)

	// Asking shows the list as it is, with the new row marked, and keeps the row
	// in focus.
	b.run(`document.querySelector('` + row + `').focus({preventScroll: true})`)
	b.press(".")
	b.until("the new row", `document.querySelector('#row-attention-20 a.is-new')`)
	b.until("the list as it is", `!document.querySelector('#row-attention-4') && document.querySelector('[data-new-pill]').hidden`)
	if !eval[bool](b, `document.activeElement === document.querySelector('`+row+`')`) {
		t.Error("showing the new rows lost the row in focus")
	}

	for _, request := range asked() {
		if !strings.Contains(request, "/ui/static/") {
			t.Errorf("the page asked for %s after a live update", request)
		}
	}
	if d.streamsOpen() != 1 {
		t.Errorf("%d streams open, want 1", d.streamsOpen())
	}
	if f.changes.Load() != 0 {
		t.Error("an update changed something")
	}
}

// The rail, the list and the pane are worked by keyboard alone, with a focus
// that can be seen, and the shortcut sheet opens and closes.
func TestDashboardWorksByKeyboard(t *testing.T) {
	b := openBrowser(t)
	onSample(b, "/ui/")
	focus := func() string {
		return eval[string](b, `(() => { const e = document.activeElement; return e.tagName + ' ' + (e.getAttribute('href') ?? e.id ?? '') })()`)
	}
	seen := func() {
		t.Helper()
		if !eval[bool](b, `(() => { const e = document.activeElement; return e.matches(':focus-visible') && getComputedStyle(e).outlineStyle !== 'none' })()`) {
			t.Errorf("no visible focus on %s", focus())
		}
	}
	expect := func(want string) {
		t.Helper()
		b.until("focus on "+want, `(() => { const e = document.activeElement; return (e.tagName + ' ' + (e.getAttribute('href') ?? e.id ?? '')) === `+quoteJS(want)+` })()`)
		seen()
	}
	b.press(kb.Tab)
	expect("A #pane") // the way past the rail
	b.press(kb.Enter)
	expect("MAIN pane")
	if got := eval[string](b, `location.href.slice(location.origin.length)`); got != "/ui/" {
		t.Errorf("skipping to the content changed the address to %s", got)
	}
	b.run(`document.querySelector('.skip').focus()`)
	b.press(kb.Tab)
	expect("A /ui/")
	b.press(kb.Tab)
	expect("A /ui/keys")
	b.press(kb.Enter)
	expect("A /ui/keys/k1") // a section opens with its first row in focus
	b.until("the keys", `location.pathname === '/ui/keys' && document.title === 'Keys · kman' && document.querySelector('.rail-item[aria-current]').getAttribute('href') === '/ui/keys'`)
	b.press("j")
	expect("A /ui/keys/k2")
	b.press(kb.ArrowDown)
	expect("A /ui/keys/k3")
	b.press("k")
	expect("A /ui/keys/k2")
	b.press(kb.ArrowUp)
	expect("A /ui/keys/k1")
	b.press(kb.Enter)
	expect("MAIN pane")
	b.until("the key", `location.pathname === '/ui/keys/k1' && document.querySelector('a.row[aria-current]')?.getAttribute('href') === '/ui/keys/k1'`)
	b.press(kb.Tab)
	b.until("a control of the pane", `document.getElementById('pane').contains(document.activeElement)`)
	seen()

	// g and a letter jumps between sections.
	b.press("g", "n")
	b.until("Needs attention", `location.pathname === '/ui/' && document.activeElement.matches('#workspace a.row')`)
	b.press("g", "a")
	b.until("the audit log", `location.pathname === '/ui/audit' && document.activeElement.id === 'pane'`)
	b.press("g", "n")
	b.until("Needs attention", `location.pathname === '/ui/' && document.activeElement.matches('#workspace a.row')`)
	b.press("j")
	before := focus()

	b.press("?")
	b.until("the sheet", `document.querySelector('#shortcuts').matches(':popover-open')`)
	b.until("focus in the sheet", `document.getElementById('shortcuts').contains(document.activeElement)`)
	b.press(kb.Escape)
	b.until("the sheet to close", `!document.querySelector('#shortcuts').matches(':popover-open')`)
	expect(before)

	// Single-key shortcuts can be turned off, and the setting is kept.
	b.press("?")
	b.do(chromedp.Focus(chromedp.CSS(`#shortcuts [data-shortcuts-on]`)))
	b.press(" ", kb.Escape)
	b.run(`document.querySelector('#workspace a.row').focus()`)
	before = focus()
	b.press("j", "?", "g", "a")
	if focus() != before || eval[bool](b, `document.querySelector('#shortcuts').matches(':popover-open') || location.pathname !== '/ui/'`) {
		t.Error("a single-key shortcut worked while they are off")
	}
	b.press(kb.ArrowDown) // the arrows are not single characters
	if focus() == before {
		t.Error("the arrows stopped working")
	}
	b.do(chromedp.Reload())
	b.liveUpdates()
	if eval[bool](b, `document.querySelector('#shortcuts [data-shortcuts-on]').checked`) {
		t.Error("the setting was forgotten")
	}

	// Back loads the page before from the server.
	b.run(`document.querySelector('#workspace a.row').focus()`)
	b.press(kb.Enter)
	b.until("the incident", `location.pathname === '/ui/incidents/1' && document.querySelector('#pane h1').textContent.includes('ci-deploy')`)
	b.run(`window.marker = true`)
	b.do(chromedp.Evaluate[chromedp.Void](`history.back()`))
	b.until("the page before", `location.pathname === '/ui/' && !window.marker && document.querySelector('#pane h1')?.textContent.includes('Today')`)
}

// A row opened, and a name typed, as the pointer and the keyboard do them.
func TestDashboardControls(t *testing.T) {
	b := openBrowser(t)
	_, f := onSample(b, "/ui/keys/k1")
	b.settled()
	submit := `.confirm button[type=submit]`
	if !eval[bool](b, `document.querySelector('`+submit+`').disabled`) {
		t.Error("a typed-name confirm is offered before the name is typed")
	}
	b.do(chromedp.SendKeys(chromedp.CSS(`[data-confirm-name]`), "ci-deplo"))
	if !eval[bool](b, `document.querySelector('`+submit+`').disabled`) {
		t.Error("offered for part of the name")
	}
	b.do(chromedp.SendKeys(chromedp.CSS(`[data-confirm-name]`), "y"))
	b.until("the action", `!document.querySelector('`+submit+`').disabled`)
	b.click(submit)
	b.until("the change", `document.querySelector('#toasts [data-toast-close]')`)
	if f.changes.Load() != 1 {
		t.Errorf("%d changes, want 1", f.changes.Load())
	}
	b.click(`#toasts [data-toast-close]`)
	b.until("the toast to go", `!document.querySelector('#toasts .toast')`)

	// Copy says it has copied.
	b.click(`.confirm [data-copy]`)
	b.until("the copy", `document.querySelector('.confirm [data-copy-label]').textContent === 'Copied'`)
}

// A press on a row is finished by the release, and a live update that comes
// between them leaves the row as it is, so that the click is not lost: the
// browser sends no click for a press on something that has gone. What the
// update said is shown once the button is up.
func TestAListUpdateBetweenPressAndReleaseKeepsTheClick(t *testing.T) {
	b, _, _ := onALeak(t, "/ui/")
	b.settled()
	const row = `#row-attention-incident-1 a`
	b.until("the row", `!!document.querySelector(`+quoteJS(row)+`)`)
	centre := eval[[]float64](b, `(() => { const r = document.querySelector(`+quoteJS(row)+`).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2] })()`)
	mouse := func(kind input.DispatchMouseEventType) {
		t.Helper()
		if _, err := chromedp.Call(b.ctx, input.DispatchMouseEvent, input.DispatchMouseEventParams{
			Type: kind, X: centre[0], Y: centre[1], Button: input.MouseButtonLeft, ClickCount: 1}); err != nil {
			t.Fatal(err)
		}
	}
	// The page the click opens brings the server's own list, which undoes the
	// rename, so what is shown meanwhile is noted.
	b.run(`new MutationObserver(() => {
		if (document.querySelector(` + quoteJS(row+" .row-title") + `)?.textContent.includes('renamed-meanwhile')) window.renamed = true;
	}).observe(document.body, { childList: true, subtree: true, characterData: true })`)
	mouse(input.DispatchMouseEventTypeMousePressed)
	// The server's list as the stream sends it, with the key renamed.
	b.run(`window.kman.apply({ op: 'list', target: 'attention', rows: [...document.querySelectorAll('[data-live-list="attention"] > li')].map((li) => {
		const row = li.cloneNode(true);
		row.querySelectorAll('.row-title').forEach((title) => { title.textContent = 'renamed-meanwhile' });
		return { id: li.dataset.row, html: row.outerHTML };
	}) })`)
	mouse(input.DispatchMouseEventTypeMouseReleased)
	b.until("the incident", `location.pathname === '/ui/incidents/1'`)
	b.until("what the update said", `window.renamed === true`)
}
