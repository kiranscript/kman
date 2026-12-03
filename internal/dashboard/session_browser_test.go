package dashboard

import (
	"bytes"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"io"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
	"github.com/chromedp/chromedp/kb"

	"github.com/kiranscript/kman/internal/cli"
	"github.com/kiranscript/kman/internal/store"
	"github.com/kiranscript/kman/internal/token"
)

// visit opens a row of the list, as an operator's click does.
func (b *browser) visit(path string) {
	b.t.Helper()
	b.click(`a.row[href="` + path + `"]`)
	b.until(path, `location.pathname === `+quoteJS(path)+` && document.querySelector('#pane [data-command]')?.dataset.command.endsWith(`+quoteJS(path)+`)`)
}

func TestAnEndedSessionKeepsWhatWasTyped(t *testing.T) {
	b := openBrowser(t)
	d, _ := onSample(b, "/ui/")
	b.visit("/ui/incidents/1")
	const typed = "the new runner is 128.199.40.17"
	b.do(chromedp.SendKeys(chromedp.ID("note"), typed))
	b.run(`window.marker = 'never reloaded'`)

	// The operator signs out in another tab, which has the same cookie.
	other := b.tab()
	other.open(d, "/ui/")
	other.settled()
	other.click(`form[action="/ui/logout"] button`)
	other.do(chromedp.WaitVisible(chromedp.CSS("details")))

	b.do(chromedp.Evaluate[chromedp.Void](`0`))
	if _, err := chromedp.Call(b.ctx, target.ActivateTarget, target.ActivateTargetParams{TargetID: chromedp.FromContext(b.ctx).Target.TargetID}); err != nil {
		t.Fatal(err)
	}
	b.until("the ended session", `document.querySelector('#link-notice [data-notice="ended"]')`)
	command := b.text(`#link-notice [data-copy-source]`)
	if command != "kman dashboard --next /ui/incidents/1" {
		t.Fatalf("the page says to run %q", command)
	}
	asked := b.requests()
	kept := func() {
		t.Helper()
		if got := eval[string](b, `[window.marker, location.pathname, document.getElementById('note').value].join('|')`); got != "never reloaded|/ui/incidents/1|"+typed {
			t.Errorf("the page, its address and what was typed: %q", got)
		}
	}
	kept()
	// Nothing the operator does sends anything.
	b.settled()
	b.click(`a.row[href="/ui/incidents/2"]`)
	b.until("a word about it", `document.querySelector('[data-toast="blocked"]')`)
	b.click(`.rail-item[data-section="keys"]`)
	b.click(`form[action="/ui/logout"] button`)
	b.wait(200 * time.Millisecond)
	kept()
	if sent := asked(); len(sent) != 0 {
		t.Errorf("an ended page sent %v", sent)
	}

	// Signing in with the command the page prints returns to where it was.
	words := strings.Fields(command)
	var out bytes.Buffer
	env := map[string]string{"KMAN_ADMIN_URL": "http://" + d.addr, "KMAN_ADMIN_TOKEN": d.owner}
	code := cli.Run(t.Context(), append(words[1:], "--print-link", "--config-dir", t.TempDir()),
		cli.Env{Stdout: &out, Stderr: io.Discard, Getenv: func(name string) string { return env[name] }})
	if code != cli.ExitOK {
		t.Fatalf("%s: exit %d", command, code)
	}
	link, _, _ := strings.Cut(out.String(), "\n")
	again := b.tab()
	again.do(chromedp.Navigate(link), chromedp.Click(chromedp.CSS("button[type=submit]")))
	again.liveUpdates()
	if got := eval[string](again, `location.pathname`); got != "/ui/incidents/1" {
		t.Errorf("signing in again led to %s", got)
	}
}

// A session that ends between two checks of a stream is first heard of from a
// request's answer.
func TestAnAnswerOfAnEndedSessionIsShownOverThePage(t *testing.T) {
	b := openBrowser(t)
	onSample(b, "/ui/incidents/1")
	b.do(chromedp.SendKeys(chromedp.ID("note"), "kept"))
	b.run(`window.marker = true; const a = document.querySelector('a.row'); a.setAttribute('hx-get', '/ui/sample/ended'); htmx.process(a)`)
	b.click("a.row")
	b.until("the ended session", `document.querySelector('#link-notice [data-notice="ended"]')`)
	if !eval[bool](b, `window.marker && document.getElementById('note').value === 'kept' && !document.querySelector('.loading')`) {
		t.Error("the page navigated, lost what was typed or stayed loading")
	}
}

// recorder is whatever answers the dashboard's port, and what was sent to it.
type recorder struct {
	mu   sync.Mutex
	seen []*http.Request
}

func (r *recorder) record(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		r.mu.Lock()
		r.seen = append(r.seen, req.Clone(req.Context()))
		r.mu.Unlock()
		next.ServeHTTP(w, req)
	})
}

// check fails the test on anything but the question that carries no cookie.
func (r *recorder) check(t *testing.T) {
	t.Helper()
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.seen) == 0 {
		t.Error("the page asked it nothing, so nothing is proved")
	}
	for _, req := range r.seen {
		if req.Header.Get("Cookie") != "" || req.URL.Path != alivePath {
			t.Errorf("sent to a server that proved nothing: %s %s with cookie %v", req.Method, req.URL.Path, req.Header.Get("Cookie") != "")
		}
	}
}

func TestAPageResumesOnlyWithTheSameServer(t *testing.T) {
	// prepare shows a page with something to go Back to.
	prepare := func(t *testing.T) (*browser, *live) {
		b := openBrowser(t)
		d, _ := onSample(b, "/ui/")
		b.visit("/ui/incidents/1")
		b.do(chromedp.SendKeys(chromedp.ID("note"), "kept"))
		b.run(`window.marker = true`)
		b.settled()
		return b, d
	}
	// quiet tries everything an operator could, and expects the page unchanged.
	quiet := func(t *testing.T, b *browser) {
		t.Helper()
		pane := eval[string](b, `document.getElementById('workspace').textContent`)
		b.click(`a.row[href="/ui/incidents/2"]`)
		b.click(`.rail-item[data-section="keys"]`)
		b.click(`.step-current button`)
		b.click(`form[action="/ui/logout"] button`)
		b.run(`document.querySelector('#workspace a.row').focus()`)
		b.press("j", kb.Enter, "g", "a")
		b.run(`history.back()`)
		b.wait(2500 * time.Millisecond) // past a retry
		if !eval[bool](b, `window.marker === true && document.getElementById('note').value === 'kept'`) {
			t.Error("the page reloaded, or lost what was typed")
		}
		if now := eval[string](b, `document.getElementById('workspace').textContent`); now != pane {
			t.Error("something was swapped into the page")
		}
	}

	t.Run("the same run", func(t *testing.T) {
		b, d := prepare(t)
		d.stop()
		b.until("the loss", `document.querySelector('[data-notice="unreachable"]')`)
		quiet2 := b.requests()
		b.click(`a.row[href="/ui/incidents/2"]`)
		b.until("a word about it", `document.querySelector('[data-toast="blocked"]')`)
		for _, request := range quiet2() {
			if !strings.Contains(request, alivePath) {
				t.Errorf("sent while the server was gone: %s", request)
			}
		}
		d.resume()
		b.liveUpdates()
		b.until("the news", `document.querySelector('[data-toast="resumed"]') && !document.querySelector('#link-notice .notice')`)
		if !eval[bool](b, `window.marker === true && document.getElementById('note').value === 'kept'`) {
			t.Error("resuming reloaded the page or lost what was typed")
		}
		b.visit("/ui/incidents/2")
	})

	t.Run("a restarted kman", func(t *testing.T) {
		b, d := prepare(t)
		var sent recorder
		d.stop()
		d.wrap = sent.record
		d.newRun()
		d.resume()
		b.until("the restart", `document.querySelector('[data-notice="restarted"]')`)
		if got := b.text(`#link-notice [data-copy-source]`); got != "kman dashboard --next /ui/incidents/1" {
			t.Errorf("the page says to run %q", got)
		}
		quiet(t, b)
		sent.check(t)
	})

	t.Run("something else holding another page's key", func(t *testing.T) {
		b, d := prepare(t)
		// A thief with a session learns the key of a page they load, and never of
		// the operator's.
		_, thiefs := d.loadPage(t)
		var sent recorder
		d.stop()
		d.serveAs(d.listen(), sent.record(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == alivePath {
				io.WriteString(w, base64.RawURLEncoding.EncodeToString(sum(thiefs, r.URL.Query().Get("nonce"))))
				return
			}
			w.Header().Set("Content-Type", "text/html")
			io.WriteString(w, `<p id="stolen">`)
		})))
		b.until("the stranger", `document.querySelector('[data-notice="restarted"]')`)
		quiet(t, b)
		sent.check(t)
	})
}

// loadPage signs in without the browser and returns the id and key a page gets.
func (d *live) loadPage(t *testing.T) (string, []byte) {
	t.Helper()
	session, err := d.svc.SignInWithAdminToken(t.Context(), d.owner, nil, "127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	r, err := http.NewRequestWithContext(t.Context(), "GET", "http://"+d.addr+"/ui/", nil)
	if err != nil {
		t.Fatal(err)
	}
	r.Host = strings.TrimPrefix(d.url, "http://")
	r.AddCookie(&http.Cookie{Name: d.dashboard().origin.cookieName(), Value: session})
	response, err := http.DefaultClient.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	_, after, found := strings.Cut(string(body), `<meta name="kman-page" content="`)
	id, after, _ := strings.Cut(after, `" data-key="`)
	encoded, _, _ := strings.Cut(after, `"`)
	key, err := base64.RawURLEncoding.DecodeString(encoded)
	if !found || err != nil {
		t.Fatalf("no page key: %v", err)
	}
	return id, key
}

func TestStreamsAreCappedAndHiddenTabsHoldNone(t *testing.T) {
	first := openBrowser(t)
	f := newSample()
	// The numbers are TestTheStreamsAreCapped's; here one is enough to see
	// what a page does at the limit.
	d := serveDashboard(t, f.install, func(s *Server) { s.streams.perSession = 1 })
	first.signIn(d)
	first.open(d, "/ui/")
	// Emulating the focus keeps a tab shown, so here the browser decides.
	first.focusEmulation(false)
	streams := func(want int) {
		t.Helper()
		for range 400 {
			if d.streamsOpen() == want {
				return
			}
			first.wait(25 * time.Millisecond)
		}
		t.Fatalf("%d streams open, want %d", d.streamsOpen(), want)
	}
	streams(1)

	// A hidden tab holds no stream, and opens one again, after both checks, when
	// it is shown.
	asked := first.requests()
	first.show(false)
	streams(0)
	// The tab icon is the browser's own fetch of the <link rel="icon">, which it
	// may make late, under load, after the page is up. No script of the page
	// fetches it; the page's own requests are what is held to none.
	pageRequests := func() []string {
		return slices.DeleteFunc(asked(), func(r string) bool { return strings.HasSuffix(r, "/icon.svg") })
	}
	if len(pageRequests()) != 0 {
		t.Errorf("a hidden tab asked for %v", pageRequests())
	}
	first.show(true)
	first.liveUpdates()
	streams(1)
	reopened := func(sent string) {
		t.Helper()
		proof, session, stream := strings.Index(sent, alivePath), strings.Index(sent, sessionPath), strings.Index(sent, streamPath)
		if proof < 0 || session < proof || stream < session {
			t.Errorf("want the proof, the session check, then the stream:\n%s", sent)
		}
	}
	reopened(strings.Join(asked(), "\n"))

	// A second tab shown at once is over the limit, and says so.
	second := first.window()
	second.focusEmulation(false)
	second.do(chromedp.Navigate(d.url + "/ui/"))
	second.until("live updates to be off", `document.documentElement.dataset.link === 'off' && document.querySelector('[data-notice="off"]')`)
	streams(1)
	// It still works, each request preceded by a fresh proof.
	sent := second.requests()
	second.visit("/ui/incidents/3")
	log := strings.Join(sent(), "\n")
	if proof, session, pane := strings.Index(log, alivePath), strings.Index(log, sessionPath), strings.Index(log, "/ui/incidents/3"); proof < 0 || session < proof || pane < session {
		t.Errorf("want the proof, the session check, then the request:\n%s", log)
	}
	// It waits longer each time before it tries again.
	attempts := second.requests()
	second.wait(5 * time.Second)
	if tried := strings.Count(strings.Join(attempts(), "\n"), streamPath); tried > 3 {
		t.Errorf("%d tries in 5 s: the page does not wait longer each time", tried)
	}
	// When the first is hidden, the place is free and the second takes it.
	first.show(false)
	second.liveUpdates()
	second.until("the news", `document.querySelector('[data-toast="resumed"]')`)
	streams(1)
}

// window opens a window of its own, so that it is shown beside the others.
func (b *browser) window() *browser {
	b.t.Helper()
	ctx, cancel := chromedp.NewContext(b.ctx, chromedp.WithNewWindow(true))
	b.t.Cleanup(cancel)
	return watch(b.t, ctx)
}

// cacheable takes away no-store, so that the browser keeps a page for Back as
// Chrome may even with it.
func cacheable(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != streamPath {
			w = &keeping{ResponseWriter: w}
		}
		next.ServeHTTP(w, r)
	})
}

type keeping struct{ http.ResponseWriter }

func (k *keeping) WriteHeader(status int) {
	k.Header().Del("Cache-Control")
	k.ResponseWriter.WriteHeader(status)
}

func (k *keeping) Write(b []byte) (int, error) {
	k.Header().Del("Cache-Control")
	return k.ResponseWriter.Write(b)
}

// remember has a page that is brought back from the back/forward cache say, as
// it appears, whether it still holds what must be gone. It listens after the
// page's own script does.
func (b *browser) remember(what string) {
	b.t.Helper()
	b.run(`addEventListener('pageshow', (e) => { if (e.persisted) console.log('restored holding=' + (` + everywhere + `).includes(` + quoteJS(what) + `)) })`)
}

// restoredFromCache says that the browser has brought a page back from its
// cache.
func (b *browser) restoredFromCache() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.restores > 0
}

// restored is what such a page said, and "" if none was brought back.
func (b *browser) restored() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, line := range b.logged {
		if _, said, found := strings.Cut(strings.Trim(line, `"`), "restored "); found {
			return said
		}
	}
	return ""
}

const everywhere = `document.documentElement.outerHTML + JSON.stringify(localStorage) + JSON.stringify(sessionStorage) + location.href + JSON.stringify(history.state) + [...document.querySelectorAll('input, textarea')].map((f) => f.value).join()`

func TestDashboardBackShowsNoSecret(t *testing.T) {
	for _, cached := range []bool{false, true} {
		t.Run("kept for Back "+strconv.FormatBool(cached), func(t *testing.T) {
			// Whether the browser keeps a page for Back is its own choice, which
			// it makes otherwise under load: it takes a page left in a hurry from
			// no one. The page must be shown not to hold the secret when it does,
			// so it is tried again when it does not.
			for attempt := 1; ; attempt++ {
				if kept := backShowsNoSecret(t, cached); !cached || kept {
					return
				}
				if attempt == 3 {
					t.Fatal("the browser kept no page for Back in 3 tries, so a page brought back with a secret is not ruled out")
				}
				t.Log("the browser did not keep the page for Back; trying again")
			}
		})
	}
}

// backShowsNoSecret is one try at it. It reports whether the browser brought
// the page back from its cache.
func backShowsNoSecret(t *testing.T, cached bool) (kept bool) {
	b := openBrowser(t)
	d := serveDashboard(t)
	// Two keys turned up somewhere new, to be rotated from their incidents.
	first := aLeak(d)
	second := d.key("batch", "openai", safePolicy).Key.ID
	d.fire(second, "new_country", store.SeverityHigh, time.Minute, newCountry("FR"))
	if cached {
		d.stop()
		d.wrap = cacheable
		d.resume()
	}
	b.signIn(d)
	rotate := func(incident, key string) (secret string) {
		t.Helper()
		b.settled()
		b.click(`.checklist a[href="/ui/incidents/` + incident + `/rotate"]`)
		b.confirming()
		b.click(submitButton)
		b.until("the secret", `document.querySelector('#modal dialog:modal [data-copy-source]')`)
		secret = eval[string](b, `document.querySelector('#modal [data-copy-source]').textContent`)
		if parsed, err := token.Parse(secret); err != nil || string(parsed.ID) != key {
			t.Fatalf("the modal shows no new secret of the key: %v", err)
		}
		return secret
	}
	var shown []string
	absent := func(when string) {
		t.Helper()
		page := eval[string](b, everywhere)
		for i, secret := range shown {
			if strings.Contains(page, secret) {
				t.Errorf("%s secret %d is still in the page, its address or its storage", when, i+1)
			}
		}
	}
	b.open(d, "/ui/incidents/1")
	shown = append(shown, rotate("1", first))
	// Esc does not close it, however often.
	b.press(kb.Escape, kb.Escape, kb.Escape)
	if !eval[bool](b, secretShown) {
		t.Fatal("Esc closed the secret")
	}
	// Nor does a click outside it.
	b.do(chromedp.MouseClickXY(5, 5))
	if !eval[bool](b, secretShown) {
		t.Fatal("a click outside closed the secret")
	}
	b.click(`[data-secret-done]`)
	b.until("the secret to go", `!document.querySelector('#modal dialog')`)
	absent("after closing")

	// Left open, it goes with the page, and so does what was typed into a
	// field for a secret.
	b.visit("/ui/incidents/2")
	const typedSecret = "sk-typed-into-a-field-0123456789abcdef"
	b.run(`const f = document.createElement('input'); f.type = 'password'; document.querySelector('.pane-body').append(f); f.value = ` + quoteJS(typedSecret))
	shown = append(shown, rotate("2", second), typedSecret)
	b.remember(shown[1])
	// back goes Back and waits for the page to have been loaded. One
	// brought back from the cache, or whose address htmx pushed, says it
	// is there and live and then loads again: only a new window, without
	// the mark, is the page that stays.
	back := func(what, condition string) {
		t.Helper()
		b.do(chromedp.Evaluate[chromedp.Void](`setTimeout(() => history.back())`))
		b.until(what, `!window.left && `+condition+` && document.documentElement.dataset.link === 'live'`)
	}
	b.run(`window.left = true; setTimeout(() => location.assign('/ui/audit'))`)
	b.until("another page", `location.pathname === '/ui/audit' && document.documentElement.dataset.link === 'live'`)
	absent("on another page")
	back("the page again", `location.pathname === '/ui/incidents/2' && document.querySelector('.pane-head')`)
	absent("after Back")
	// What the restored page said reaches the test in its own time.
	for i := 0; cached && b.restoredFromCache() && i < 100 && b.restored() == ""; i++ {
		b.wait(50 * time.Millisecond)
	}
	kept = cached && b.restoredFromCache()
	if kept {
		if got := b.restored(); got != "holding=false" {
			t.Errorf("the page brought back from the cache: %q, want it brought back without the secret", got)
		}
	}
	b.run(`window.left = true`)
	back("the page before", `location.pathname === '/ui/incidents/1'`)
	absent("after Back again")
	rotations := 0
	for _, action := range d.actions() {
		if strings.HasSuffix(action, " key.rotate") {
			rotations++
		}
	}
	if rotations != 2 {
		t.Errorf("%d rotations, want 2: Back must not repeat one", rotations)
	}
	return kept
}

func TestBackAfterSignOutShowsNoData(t *testing.T) {
	// Whether the browser keeps a page for Back is its own choice, which it
	// makes otherwise under load (see TestDashboardBackShowsNoSecret). The page
	// must be shown to be loaded again when it does keep it, so the test is tried
	// again when it does not.
	for attempt := 1; ; attempt++ {
		if backAfterSignOutShowsNoData(t) {
			return
		}
		if attempt == 3 {
			t.Fatal("the browser kept no page for Back in 3 tries, so a page brought back with data is not ruled out")
		}
		t.Log("the browser did not keep the page for Back; trying again")
	}
}

// backAfterSignOutShowsNoData is one try at it. It reports whether the browser
// brought the page back from its cache.
func backAfterSignOutShowsNoData(t *testing.T) (kept bool) {
	b := openBrowser(t)
	d := serveDashboard(t, newSample().install)
	d.stop()
	d.wrap = cacheable
	d.resume()
	b.signIn(d)
	b.open(d, "/ui/incidents/1")
	const data = "128.199.40.17"
	b.until("the data", `document.body.textContent.includes(`+quoteJS(data)+`)`)
	b.remember(data)
	b.settled()
	b.click(`form[action="/ui/logout"] button`)
	b.do(chromedp.WaitVisible(chromedp.CSS("details")))
	b.do(chromedp.Evaluate[chromedp.Void](`history.back()`))
	b.until("the sign-in page", `location.pathname === '/ui/incidents/1' && document.querySelector('details')`)
	if strings.Contains(eval[string](b, everywhere), data) {
		t.Error("Back after signing out shows data")
	}
	// A page brought back, with what it held, loads again.
	return b.restored() != ""
}

func TestAChangeWaitsForThePageToSettle(t *testing.T) {
	b := openBrowser(t)
	d, f := onSample(b, "/ui/")
	const button = `.step-current button`
	press := `document.querySelector('` + button + `')`
	made := func(want int64) {
		t.Helper()
		for range 200 {
			if f.changes.Load() == want {
				break
			}
			b.wait(25 * time.Millisecond)
		}
		b.wait(150 * time.Millisecond)
		if got := f.changes.Load(); got != want {
			t.Fatalf("%d changes, want %d", got, want)
		}
		b.until("the answer", `!document.querySelector('.htmx-request, .htmx-swapping, .htmx-settling')`)
	}
	held := func() {
		t.Helper()
		b.until("the page to say why", `document.querySelector('[data-toast="settle"]')`)
		b.run(`document.querySelector('[data-toast="settle"]').remove()`)
	}

	// As the page appears, neither a click, a key, a form sent by script, nor a
	// sign-out does anything. Opening a pane changes nothing and is not held.
	b.do(chromedp.Navigate(d.url+"/ui/incidents/1"), chromedp.WaitVisible(chromedp.CSS(button)))
	b.run(press + `.click()`)
	held()
	b.run(press + `.focus()`)
	b.press(kb.Enter)
	held()
	b.run(press + `.form.requestSubmit()`)
	held()
	b.run(`document.querySelector('form[action="/ui/logout"] button').click()`)
	held()
	b.run(`const s = document.createElement('select'); s.id = 'chosen'; s.setAttribute('hx-post', '/ui/sample/change'); s.setAttribute('hx-target', '#pane'); document.querySelector('#pane .pane-body').prepend(s); htmx.process(s); s.dispatchEvent(new Event('change', {bubbles: true}))`)
	held()
	made(0)
	b.visit("/ui/incidents/2")

	// A second later all of them work, a touch among them, and nothing else is
	// asked of the input.
	b.do(chromedp.Reload())
	b.liveUpdates()
	b.settled()
	b.run(press + `.focus()`)
	b.press(kb.Enter)
	made(1)
	b.run(press + `.focus()`)
	b.press(" ")
	made(2)
	b.run(press + `.click()`)
	made(3)
	if _, err := chromedp.Call(b.ctx, emulation.SetTouchEmulationEnabled, emulation.SetTouchEmulationEnabledParams{Enabled: true}); err != nil {
		t.Fatal(err)
	}
	b.run(press + `.scrollIntoView({block: 'center'})`)
	at := eval[[]float64](b, `(() => { const r = `+press+`.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2] })()`)
	b.do(chromedp.TapXY(at[0], at[1]))
	made(4)

	// Regaining the focus starts the wait again, as when a window that was over
	// this one goes.
	b.run(`window.dispatchEvent(new FocusEvent('focus')); ` + press + `.click()`)
	held()
	made(4)
	b.settled()
	b.run(press + `.click()`)
	made(5)
}

// The browser acts on the opener and embedder policies together: a page, static
// files and live updates included, is cross-origin isolated.
func TestAPageIsCrossOriginIsolated(t *testing.T) {
	b := openBrowser(t)
	d := serveDashboard(t)
	b.signIn(d)
	b.open(d, "/ui/")
	if !eval[bool](b, `crossOriginIsolated`) {
		t.Error("the page is not cross-origin isolated")
	}
}

// A worker another server of this port left behind, which passes pages through,
// is gone once a page loads.
func TestAPageUnregistersWorkers(t *testing.T) {
	b := openBrowser(t)
	d := serveDashboard(t)
	b.signIn(d)
	d.stop()
	d.serveAs(d.listen(), http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/worker.js" {
			w.Header().Set("Content-Type", "text/javascript")
			io.WriteString(w, `self.addEventListener('install', () => self.skipWaiting());`)
			return
		}
		w.Header().Set("Content-Type", "text/html")
		io.WriteString(w, "<title>previous server</title>")
	}))
	b.do(chromedp.Navigate(d.url + "/previous"))
	registered := eval[int](b, `navigator.serviceWorker.register('/worker.js').then(() => navigator.serviceWorker.ready).then(() => navigator.serviceWorker.getRegistrations()).then((r) => r.length)`)
	if registered != 1 {
		t.Fatalf("%d workers registered, want 1", registered)
	}
	d.stop()
	// kman answers a worker's update check with a script that unregisters it,
	// which is not what is tested here: the check goes unanswered.
	d.wrap = func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Service-Worker") != "" {
				http.NotFound(w, r)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
	d.resume()
	b.open(d, "/ui/")
	b.until("the worker to go", `navigator.serviceWorker.getRegistrations !== undefined`)
	left := -1
	for range 200 {
		if left = eval[int](b, `navigator.serviceWorker.getRegistrations().then((r) => r.length)`); left == 0 {
			break
		}
		b.wait(25 * time.Millisecond)
	}
	if left != 0 {
		t.Errorf("%d workers are still registered", left)
	}
}

// The page's own HMAC, which proves a server, is HMAC-SHA-256.
func TestTheScriptsHMACMatchesGo(t *testing.T) {
	b := openBrowser(t)
	onSample(b, "/ui/")
	key := make([]byte, 32)
	rand.Read(key)
	for _, length := range []int{0, 1, 32, 55, 56, 63, 64, 65, 119, 120, 1000} {
		message := make([]byte, length)
		rand.Read(message)
		m := hmac.New(sha256.New, key)
		m.Write(message)
		got := eval[string](b, `[...kman.hmac(`+bytesJS(key)+`, `+bytesJS(message)+`)].map((v) => v.toString(16).padStart(2, '0')).join('')`)
		if want := hex.EncodeToString(m.Sum(nil)); got != want {
			t.Errorf("a message of %d bytes: %s, want %s", length, got, want)
		}
	}
}

func bytesJS(b []byte) string {
	return `Uint8Array.from(atob('` + base64.StdEncoding.EncodeToString(b) + `'), (c) => c.charCodeAt(0))`
}

// The page keeps relative times current in the words the server wrote them in.
func TestTheScriptCountsTimeAsTheServerDoes(t *testing.T) {
	b := openBrowser(t)
	onSample(b, "/ui/")
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	for _, ago := range []time.Duration{0, 44 * time.Second, 45 * time.Second, 119 * time.Second, 59 * time.Minute, time.Hour, 47 * time.Hour,
		48 * time.Hour, 59 * 24 * time.Hour, 60 * 24 * time.Hour, 90 * 24 * time.Hour, 400 * 24 * time.Hour, -time.Minute, -26 * time.Hour, -23 * 24 * time.Hour, -90 * 24 * time.Hour} {
		then := now.Add(-ago)
		got := eval[string](b, `kman.relative(`+strconv.FormatInt(now.UnixMilli(), 10)+`, `+strconv.FormatInt(then.UnixMilli(), 10)+`)`)
		if want := relative(now, then); got != want {
			t.Errorf("%s before now: the page says %q and the server %q", ago, got, want)
		}
	}
}

func TestDashboardHonoursReducedMotion(t *testing.T) {
	for _, reduced := range []string{"no-preference", "reduce"} {
		t.Run(reduced, func(t *testing.T) {
			b := openBrowser(t)
			if _, err := chromedp.Call(b.ctx, emulation.SetEmulatedMedia, emulation.SetEmulatedMediaParams{
				Features: []*emulation.MediaFeature{{Name: "prefers-reduced-motion", Value: reduced}}}); err != nil {
				t.Fatal(err)
			}
			_, f := onSample(b, "/ui/")
			if err := f.change(t.Context(), func(rows []listRow) []listRow { return append(rows, incidentRow(30, "appended")) }); err != nil {
				t.Fatal(err)
			}
			b.until("the new row", `document.querySelector('#row-attention-30 .is-new')`)
			b.run(`document.querySelector('#pane').append(document.getElementById('skeleton-pane').content.cloneNode(true))`)
			moving := eval[int](b, `document.getAnimations().length`)
			if (moving > 0) != (reduced == "no-preference") {
				t.Errorf("%d animations with prefers-reduced-motion: %s", moving, reduced)
			}
		})
	}
}
