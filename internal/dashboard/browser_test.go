package dashboard

// The browser gate: these tests drive a headless Chromium against a dashboard
// served in this process. They run where KMAN_E2E_BROWSER names the browser.

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	cdpbrowser "github.com/chromedp/cdproto/browser"
	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/cdproto/network"
	"github.com/chromedp/cdproto/page"
	cdpruntime "github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/chromedp"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/adminapi"
	"github.com/kiranscript/kman/internal/store"
)

// live is a dashboard served on a port of this machine, over the real admin
// service and store.
type live struct {
	world
	t     *testing.T
	svc   *admin.Service
	owner string
	addr  string
	url   string // the dashboard's origin
	log   *lockedLog

	setup []func(*Server)
	// wrap, when set, stands between the browser and the dashboard.
	wrap func(http.Handler) http.Handler

	mu       sync.Mutex
	ui       *Server
	server   *http.Server
	listener net.Listener
}

func serveDashboard(t *testing.T, setup ...func(*Server)) *live {
	t.Helper()
	return serveInstall(t, nil, setup...)
}

// serveInstall is serveDashboard with the admin service as tune leaves it.
func serveInstall(t *testing.T, tune func(*admin.Options), setup ...func(*Server)) *live {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	_, port, _ := net.SplitHostPort(listener.Addr().String())
	d := &live{t: t, addr: listener.Addr().String(), url: "http://kman.localhost:" + port, log: &lockedLog{}, setup: setup}
	db, err := store.Open(t.Context(), store.Options{Dir: t.TempDir(), Now: time.Now()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	d.db = db
	// An install with GeoIP databases, which tune may take away.
	options := admin.Options{Store: db, Now: time.Now, DashboardOrigin: func() (string, string) { return d.url, port },
		GeoIP: func() admin.GeoIP { return admin.GeoIP{Country: true, ASN: true} }}
	if tune != nil {
		tune(&options)
	}
	d.furnish(options)
	token, err := d.svc.CreateAdminToken(d.asOwner(t.Context()), admin.CreateAdminTokenRequest{Name: "owner"})
	if err != nil {
		t.Fatal(err)
	}
	d.owner = token.Secret
	d.newRun()
	d.serve(listener)
	t.Cleanup(d.stop)
	return d
}

func (d *live) asOwner(ctx context.Context) context.Context {
	return admin.WithCaller(ctx, admin.Caller{Actor: "owner"})
}

// newRun is what a restart of kman makes: a new server over the same install.
func (d *live) newRun() {
	origin, err := ParseOrigin(d.url, false)
	if err != nil {
		d.t.Fatal(err)
	}
	ui := New(origin, d.svc, Options{Log: slog.New(slog.NewTextHandler(d.log, nil)), Now: time.Now})
	for _, set := range d.setup {
		set(ui)
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	d.ui = ui
}

func (d *live) dashboard() *Server {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.ui
}

func (d *live) serve(listener net.Listener) {
	var h http.Handler = d.dashboard().Wrap(adminapi.Handler(d.svc, slog.New(slog.NewTextHandler(io.Discard, nil))))
	if d.wrap != nil {
		h = d.wrap(h)
	}
	d.serveAs(listener, h)
}

func (d *live) serveAs(listener net.Listener, h http.Handler) {
	server := &http.Server{Handler: h}
	d.mu.Lock()
	d.server, d.listener = server, listener
	d.mu.Unlock()
	go server.Serve(listener)
}

// stop ends whatever serves the port, and its connections with it.
func (d *live) stop() {
	d.mu.Lock()
	server, listener := d.server, d.listener
	d.mu.Unlock()
	server.Close()
	// Close frees only a listener Serve has taken up, and Serve may not have
	// run yet. The port must be free for what listens on it next.
	listener.Close()
}

func (d *live) listen() net.Listener {
	d.t.Helper()
	listener, err := net.Listen("tcp", d.addr)
	if err != nil {
		d.t.Fatal(err)
	}
	return listener
}

// resume serves the same run again.
func (d *live) resume() { d.serve(d.listen()) }

// restart stops the server and starts a new run.
func (d *live) restart() {
	d.stop()
	d.newRun()
	d.resume()
}

// streamsOpen counts the live streams the dashboard holds.
func (d *live) streamsOpen() int {
	ui := d.dashboard()
	ui.streams.mu.Lock()
	defer ui.streams.mu.Unlock()
	return len(ui.streams.open)
}

// browser is one tab of a headless browser.
type browser struct {
	t   *testing.T
	ctx context.Context

	mu       sync.Mutex
	problems []string
	logged   []string // what the page's console was told
	restores int      // pages the browser has brought back from its cache
}

// openBrowser starts a browser, or skips the test where the browser gate does
// not run. Whatever the test does in it, it fails the test if the page throws or
// its content security policy refuses something.
func openBrowser(t *testing.T) *browser {
	t.Helper()
	binary := browserBinary(t)
	requireBrowserShard(t)
	ctx, err := startBrowser(t, binary)
	if err != nil {
		t.Fatal(err)
	}
	return watchBrowser(t, ctx)
}

// browserCases shares Chrome's process across a page-state walk. Each state
// gets a fresh browser context with its own cookies, cache and storage.
func browserCases(t *testing.T) func(*testing.T) *browser {
	t.Helper()
	binary := browserBinary(t)
	shared := sync.OnceValues(func() (context.Context, error) { return startBrowser(t, binary) })
	return func(t *testing.T) *browser {
		t.Helper()
		requireBrowserShard(t)
		t.Parallel()
		parent, err := shared()
		if err != nil {
			t.Fatal(err)
		}
		ctx, closeTab := chromedp.NewContext(parent, chromedp.WithNewBrowserContext())
		t.Cleanup(closeTab)
		return watchBrowser(t, ctx)
	}
}

func browserBinary(t *testing.T) string {
	t.Helper()
	if runtime.GOOS != "linux" || os.Getenv("KMAN_E2E_BROWSER") == "" {
		t.Skip("set KMAN_E2E_BROWSER to the Chromium executable to run the Linux browser gate")
	}
	binary, err := exec.LookPath(os.Getenv("KMAN_E2E_BROWSER"))
	if err != nil {
		t.Fatal(err)
	}
	return binary
}

func requireBrowserShard(t *testing.T) {
	t.Helper()
	switch mine, err := inShard(os.Getenv(shardEnv), t.Name()); {
	case err != nil:
		t.Fatal(err)
	case !mine:
		t.Skip("another shard of the browser gate runs this test (" + shardEnv + ")")
	}
}

func startBrowser(t *testing.T, binary string) (context.Context, error) {
	t.Helper()
	options := append(chromedp.DefaultExecAllocatorOptions[:], chromedp.ExecPath(binary),
		chromedp.Flag("no-proxy-server", true), chromedp.WindowSize(1440, 900))
	allocator, release := chromedp.NewExecAllocator(t.Context(), options...)
	t.Cleanup(release)
	first, closeBrowser := chromedp.NewContext(allocator)
	t.Cleanup(closeBrowser)
	return first, chromedp.Do(first)
}

func watchBrowser(t *testing.T, tab context.Context) *browser {
	t.Helper()
	ctx, cancel := context.WithTimeout(tab, 4*time.Minute)
	t.Cleanup(cancel)
	return watch(t, ctx)
}

// focusEmulation has the tab be shown and focused whatever the browser would
// say, or leaves it to the browser.
func (b *browser) focusEmulation(enabled bool) {
	b.t.Helper()
	if _, err := chromedp.Call(b.ctx, emulation.SetFocusEmulationEnabled, emulation.SetFocusEmulationEnabledParams{Enabled: enabled}); err != nil {
		b.t.Fatal(err)
	}
}

// show restores or minimizes the tab's window, which a headless browser takes
// as showing and hiding its pages. The tab must have a window of its own.
func (b *browser) show(shown bool) {
	b.t.Helper()
	window, err := chromedp.Call(b.ctx, cdpbrowser.GetWindowForTarget, cdpbrowser.GetWindowForTargetParams{TargetID: chromedp.FromContext(b.ctx).Target.TargetID})
	if err != nil {
		b.t.Fatal(err)
	}
	state := cdpbrowser.WindowStateMinimized
	if shown {
		state = cdpbrowser.WindowStateNormal
	}
	if _, err := chromedp.Call(b.ctx, cdpbrowser.SetWindowBounds, cdpbrowser.SetWindowBoundsParams{WindowID: window.WindowID, Bounds: &cdpbrowser.Bounds{WindowState: state}}); err != nil {
		b.t.Fatal(err)
	}
	want := "hidden"
	if shown {
		want = "visible"
	}
	b.until("the tab to be "+want, `document.visibilityState === `+quoteJS(want))
}

// tab opens another tab of the same browser.
func (b *browser) tab() *browser {
	b.t.Helper()
	ctx, cancel := chromedp.NewContext(b.ctx)
	b.t.Cleanup(cancel)
	return watch(b.t, ctx)
}

const reportViolations = `document.addEventListener('securitypolicyviolation', (e) => console.error('CSPVIOLATION ' + e.violatedDirective + ' ' + e.blockedURI));`

func watch(t *testing.T, ctx context.Context) *browser {
	t.Helper()
	b := &browser{t: t, ctx: ctx}
	if err := chromedp.Listen(ctx, func(event any) {
		var problem string
		switch e := event.(type) {
		case *cdpruntime.EventExceptionThrown:
			problem = "uncaught: " + e.ExceptionDetails.Text
			if x := e.ExceptionDetails.Exception; x != nil {
				problem += " " + x.Description
			}
		case *page.EventFrameNavigated:
			if e.Type == page.NavigationTypeBackForwardCacheRestore {
				b.mu.Lock()
				b.restores++
				b.mu.Unlock()
			}
		case *cdpruntime.EventConsoleAPICalled:
			for _, arg := range e.Args {
				line := string(arg.Value)
				if strings.Contains(line, "CSPVIOLATION") {
					problem = line
				}
				b.mu.Lock()
				b.logged = append(b.logged, line)
				b.mu.Unlock()
			}
		}
		if problem != "" {
			b.mu.Lock()
			defer b.mu.Unlock()
			b.problems = append(b.problems, problem)
		}
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := chromedp.Call(ctx, page.AddScriptToEvaluateOnNewDocument, page.AddScriptToEvaluateOnNewDocumentParams{Source: reportViolations}); err != nil {
		t.Fatal(err)
	}
	// A headless tab has the focus only once it is clicked, which the page would
	// take as regaining it. A tab here has it from the start, as a tab the
	// operator is looking at does.
	if _, err := chromedp.Call(ctx, emulation.SetFocusEmulationEnabled, emulation.SetFocusEmulationEnabledParams{Enabled: true}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		b.mu.Lock()
		defer b.mu.Unlock()
		for _, p := range b.problems {
			t.Error(p)
		}
	})
	return b
}

func (b *browser) do(actions ...chromedp.Action[chromedp.Void]) {
	b.t.Helper()
	ctx, cancel := context.WithTimeout(b.ctx, 30*time.Second)
	defer cancel()
	if err := chromedp.Do(ctx, actions...); err != nil {
		b.t.Fatal(err)
	}
}

func eval[T any](b *browser, script string) T {
	b.t.Helper()
	ctx, cancel := context.WithTimeout(b.ctx, 30*time.Second)
	defer cancel()
	v, err := chromedp.Run(ctx, chromedp.Evaluate[T](script, func(p *cdpruntime.EvaluateParams) { p.AwaitPromise = new(true) }))
	if err != nil {
		b.t.Fatalf("%s: %v", script, err)
	}
	return v
}

// run evaluates a script for what it does.
func (b *browser) run(script string) {
	b.t.Helper()
	eval[bool](b, "(() => { "+script+"; return true })()")
}

// until waits for a condition on the page to hold.
func (b *browser) until(what, condition string) {
	b.t.Helper()
	b.untilWithin(15*time.Second, what, condition)
}

// untilWithin is until with its own patience.
func (b *browser) untilWithin(patience time.Duration, what, condition string) {
	b.t.Helper()
	ctx, cancel := context.WithTimeout(b.ctx, patience)
	defer cancel()
	// A page that is loading has no document yet to ask: ask again.
	for {
		ok, err := chromedp.Run(ctx, chromedp.Evaluate[bool]("!!document.body && !!("+condition+")"))
		if err == nil && ok {
			return
		}
		if sleepErr := chromedp.Do(ctx, chromedp.Sleep(25*time.Millisecond)); sleepErr != nil {
			html, _ := chromedp.Run(b.ctx, chromedp.Evaluate[string]("location.href + ' ' + document.documentElement.outerHTML.slice(0, 6000)"))
			// What the page told the operator is at its end.
			told, _ := chromedp.Run(b.ctx, chromedp.Evaluate[string](`JSON.stringify({
				link: document.documentElement.dataset.link,
				notice: document.querySelector('#link-notice')?.textContent.trim().slice(0, 120),
				toasts: document.querySelector('#toasts')?.textContent.trim(),
				confirmation: !!document.querySelector('.pane-body [data-confirm]'),
				focus: document.activeElement?.outerHTML.slice(0, 100),
			})`))
			b.t.Fatalf("waiting for %s (%s): %v\n%s\nthe page told the operator: %s", what, condition, err, html, told)
		}
	}
}

// wait lets real time pass in the browser.
func (b *browser) wait(d time.Duration) {
	b.t.Helper()
	b.do(chromedp.Sleep(d))
}

func (b *browser) settled() {
	b.t.Helper()
	b.until("the page to settle", `document.documentElement.hasAttribute('data-settled')`)
}

func (b *browser) liveUpdates() {
	b.t.Helper()
	b.until("live updates", `document.documentElement.dataset.link === 'live'`)
}

// signIn gives the browser a session of the dashboard's, as a sign-in does.
func (b *browser) signIn(d *live) {
	b.t.Helper()
	session, err := d.svc.SignInWithAdminToken(b.t.Context(), d.owner, nil, "127.0.0.1")
	if err != nil {
		b.t.Fatal(err)
	}
	origin := d.dashboard().origin
	if _, err := chromedp.Call(b.ctx, network.SetCookie, network.SetCookieParams{
		Name: origin.cookieName(), Value: session, URL: d.url, Path: "/", HTTPOnly: new(true), SameSite: network.CookieSameSiteStrict,
	}); err != nil {
		b.t.Fatal(err)
	}
}

// open shows a signed-in page and waits until it is live.
func (b *browser) open(d *live, path string) {
	b.t.Helper()
	b.do(chromedp.Navigate(d.url + path))
	b.liveUpdates()
}

func (b *browser) click(selector string) {
	b.t.Helper()
	b.do(chromedp.Click(chromedp.CSS(selector)))
}

func (b *browser) press(keys ...string) {
	b.t.Helper()
	for _, k := range keys {
		b.do(chromedp.KeyEvent(k))
	}
}

func (b *browser) text(selector string) string {
	b.t.Helper()
	return eval[string](b, `document.querySelector(`+quoteJS(selector)+`)?.textContent.replace(/\s+/g, ' ').trim() ?? ''`)
}

func quoteJS(s string) string {
	b, err := json.Marshal(s)
	if err != nil {
		panic(err)
	}
	return string(b)
}
