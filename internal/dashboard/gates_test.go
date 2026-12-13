package dashboard

import (
	"context"
	"crypto/sha256"
	"fmt"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

func shellForGate(t *testing.T) *Server {
	t.Helper()
	o, err := ParseOrigin("http://kman.localhost:8081", false)
	if err != nil {
		t.Fatal(err)
	}
	now := func() time.Time { return time.Unix(0, 0) }
	return New(o, admin.New(admin.Options{Now: now}), Options{})
}

// signInRoutes and publicRoutes are every route that needs no session (ADR
// 0016): the sign-in pages, which also take a POST, the static files and the
// aliveness route. A page's ticket adds to neither.
var (
	signInRoutes = []string{"/ui/login", "/ui/login/"}
	publicRoutes = []string{"/ui/login", "/ui/login/", "/ui/static/", "/ui/alive"}
)

// TestDashboardRouteTable walks every route the dashboard serves, the sections'
// included, so that a new one needs no entry here to be checked.
func TestDashboardRouteTable(t *testing.T) {
	db := newGateInstall(t)
	s := New(db.origin, db.svc, Options{})
	h := s.Wrap(http.NotFoundHandler())
	// reader serves every GET and HEAD to a live session, and fails the test if
	// one signs anybody in or out. Any command would also write to the audit log.
	reader := New(db.origin, readsOnly{db.svc, t}, Options{}).Wrap(http.NotFoundHandler())
	before := db.audited(t)
	seen := map[string]bool{}
	for _, rt := range s.routes {
		t.Run(rt.path+"-"+strings.Join(rt.methods, "-"), func(t *testing.T) {
			key := fmt.Sprint(rt.prefix, rt.path, rt.methods)
			if seen[key] {
				t.Errorf("registered twice")
			}
			seen[key] = true
			// A change is taken by POST alone, and only a POST changes anything.
			// The sign-in pages show a form at the address that takes it.
			allowed := [][]string{{"GET", "HEAD"}, {"GET"}, {"POST"}}
			if slices.Contains(signInRoutes, rt.path) {
				allowed = [][]string{{"GET", "HEAD", "POST"}}
			}
			if !slices.ContainsFunc(allowed, func(m []string) bool { return slices.Equal(m, rt.methods) }) {
				t.Errorf("unexpected methods %v", rt.methods)
			}
			if rt.public != slices.Contains(publicRoutes, rt.path) {
				t.Errorf("unexpected session exemption: %v", rt.public)
			}
			path := rt.path
			switch {
			case rt.path == "/ui/static/":
				path = s.static + "dashboard.css"
			case rt.prefix:
				path += "missing"
			}
			for _, method := range []string{"GET", "HEAD"} {
				probe(reader, httptest.NewRequest(method, "http://kman.localhost:8081"+path, nil))
			}
			for _, method := range rt.methods {
				for _, p := range []struct {
					host, site, verb string
					status           int
				}{
					{"foreign.example", "", method, 421},
					{"kman.localhost:8081", "", "DELETE", 405},
					{"kman.localhost:8081", "same-site", method, 403},
					// An unrecognized value passes the same-site check but fails CrossOriginProtection.
					{"kman.localhost:8081", "unexpected", "POST", 403},
					{"kman.localhost:8081", "", method, 0},
				} {
					r := httptest.NewRequest(p.verb, "http://"+p.host+path, nil)
					r.Header.Set("Sec-Fetch-Site", p.site)
					w := probe(h, r)
					checkSecurityHeaders(t, w.Header())
					if p.status != 0 {
						if w.Code != p.status {
							t.Errorf("%s %s: status %d, want %d", p.verb, path, w.Code, p.status)
						}
					} else if rt.public == (w.Header().Get("Kman-Session") == "ended") || (!rt.public && w.Code != 401) {
						t.Errorf("%s %s: public %v, status %d, Kman-Session=%q", method, path, rt.public, w.Code, w.Header().Get("Kman-Session"))
					}
				}
			}
		})
	}
	for _, path := range append(slices.Clone(publicRoutes), "/ui/session", "/ui/stream", "/ui/logout", "/ui/") {
		if !slices.ContainsFunc(s.routes, func(rt route) bool { return rt.path == path }) {
			t.Errorf("no route %s", path)
		}
	}
	if after := db.audited(t); after != before {
		t.Errorf("reading changed something: %d audit entries, then %d", before, after)
	}
}

// probe serves a request, leaving at the first flush: a live stream would
// otherwise never finish.
func probe(h http.Handler, r *http.Request) *httptest.ResponseRecorder {
	ctx, leave := context.WithCancel(r.Context())
	defer leave()
	w := httptest.NewRecorder()
	h.ServeHTTP(leaving{w, leave}, r.WithContext(ctx))
	return w
}

type leaving struct {
	*httptest.ResponseRecorder
	leave context.CancelFunc
}

func (l leaving) Flush() {
	l.ResponseRecorder.Flush()
	l.leave()
}

type gateInstall struct {
	origin Origin
	svc    *admin.Service
	secret string // the admin token "owner"
}

func newGateInstall(t *testing.T) gateInstall {
	t.Helper()
	o, err := ParseOrigin("http://kman.localhost:8081", false)
	if err != nil {
		t.Fatal(err)
	}
	now := func() time.Time { return time.Date(2026, 11, 30, 0, 0, 0, 0, time.UTC) }
	db, err := store.Open(t.Context(), store.Options{Dir: t.TempDir(), Now: now()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	svc := admin.New(admin.Options{Store: db, Now: now, Prices: freshPrices(now)})
	token, err := svc.CreateAdminToken(admin.WithCaller(t.Context(), admin.Caller{Actor: "system:test"}), admin.CreateAdminTokenRequest{Name: "owner"})
	if err != nil {
		t.Fatal(err)
	}
	return gateInstall{origin: o, svc: svc, secret: token.Secret}
}

func (g gateInstall) audited(t *testing.T) int {
	t.Helper()
	page, err := g.svc.Audit(admin.WithCaller(t.Context(), admin.Caller{Actor: "owner"}), admin.AuditQuery{})
	if err != nil {
		t.Fatal(err)
	}
	return len(page.Entries)
}

// readsOnly is the real service with a session and a link that are always live,
// so that every read reaches its handler.
type readsOnly struct {
	*admin.Service
	t *testing.T
}

func (readsOnly) CheckDashboardLoginLink(string) bool { return true }
func (readsOnly) CheckDashboardSession(context.Context, []string, string) (admin.DashboardSession, error) {
	return admin.DashboardSession{Caller: admin.Caller{Actor: "owner"}}, nil
}
func (a readsOnly) PeekDashboardSession(ctx context.Context, cookies []string, ip string) (admin.DashboardSession, error) {
	return a.CheckDashboardSession(ctx, cookies, ip)
}
func (a readsOnly) SignInWithDashboardLink(context.Context, string, []string, string) (string, error) {
	a.t.Error("read request tried to spend a login link")
	return "", nil
}
func (a readsOnly) SignInWithAdminToken(context.Context, string, []string, string) (string, error) {
	a.t.Error("read request tried to sign in with an admin token")
	return "", nil
}
func (a readsOnly) SignOutDashboard(context.Context, admin.DashboardSession) error {
	a.t.Error("read request tried to end a session")
	return nil
}

func TestDashboardSecurityHeaders(t *testing.T) {
	s := shellForGate(t)
	for _, tc := range []struct{ host, path, site string }{
		{"kman.localhost:8081", "/ui/login", ""},
		{"kman.localhost:8081", "/ui/login/bad", ""},
		{"kman.localhost:8081", "/ui/deep", "cross-site"},
		{"127.0.0.1:8081", "/ui/", ""},
		{"foreign.example", "/ui/login", ""},
		{"kman.localhost:8081", s.static + "htmx.min.js", ""},
	} {
		r := httptest.NewRequest("GET", "http://"+tc.host+tc.path, nil)
		r.Header.Set("Sec-Fetch-Site", tc.site)
		r.Header.Set("Sec-Fetch-Mode", "navigate")
		r.Header.Set("Sec-Fetch-Dest", "document")
		w := httptest.NewRecorder()
		s.Wrap(http.NotFoundHandler()).ServeHTTP(w, r)
		checkSecurityHeaders(t, w.Header())
		if strings.HasPrefix(w.Header().Get("Content-Type"), "text/html") {
			for _, setting := range []string{"allowEval&#34;:false", "allowScriptTags&#34;:false", "selfRequestsOnly&#34;:true", "includeIndicatorStyles&#34;:false", "historyCacheSize&#34;:0", "refreshOnHistoryMiss&#34;:true", "defaultSettleDelay&#34;:0"} {
				if !strings.Contains(w.Body.String(), setting) {
					t.Errorf("%s: missing htmx setting %s", tc.path, setting)
				}
			}
		}
	}
}

func checkSecurityHeaders(t *testing.T, h http.Header) {
	t.Helper()
	for name, want := range map[string]string{
		"Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; worker-src 'none'; base-uri 'none'; frame-ancestors 'none'",
		"X-Frame-Options":         "DENY", "X-Content-Type-Options": "nosniff",
		"Referrer-Policy": "same-origin", "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Resource-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp",
		"Permissions-Policy": "camera=(), geolocation=(), microphone=(), payment=(), usb=()",
		"Cache-Control":      "no-store",
	} {
		if got := h.Get(name); got != want {
			t.Errorf("%s = %q, want %q", name, got, want)
		}
	}
	for name := range h {
		if strings.HasPrefix(name, "Access-Control-") || name == "Strict-Transport-Security" {
			t.Errorf("unexpected response header %q", name)
		}
	}
}

// allowedCommands is every admin method the dashboard may call, and
// changingCommands those among them that change something, besides signing in
// and out. A page's ticket appends what its section names to both from its own
// gates_<section>_test.go, in an init function; two sections may name one
// command.
var allowedCommands = []string{
	"CheckDashboardLoginLink", "CheckDashboardSession", "PeekDashboardSession",
	"SignInWithAdminToken", "SignInWithDashboardLink", "SignOutDashboard",
	"WatchChanges",
}

var changingCommands []string

func TestDashboardCallsOnlyTheCommandsItIsAllowed(t *testing.T) {
	admin := reflect.TypeFor[dashboardAdmin]()
	var got []string
	for i := range admin.NumMethod() {
		got = append(got, admin.Method(i).Name)
	}
	want := slices.Compact(slices.Sorted(slices.Values(allowedCommands)))
	if !slices.Equal(got, want) {
		t.Errorf("dashboard can call %v, want %v", got, want)
	}
}

var dashboardUnsafe = map[string]*regexp.Regexp{
	"broad admin access": regexp.MustCompile(`\badmin\s*\.\s*(?:API|New|Service)\b`),
	"raw HTML":           regexp.MustCompile(`\btempl\s*\.\s*Raw\b`),
	"inline style":       regexp.MustCompile(`(?i)\bstyle\s*=|<style\b`),
	"inline handler":     regexp.MustCompile(`(?i)\s(?:data-)?hx-on\b|\son[a-z]+\s*=`),
	"unsafe CSP":         regexp.MustCompile(`unsafe-[a-z-]+`),
	"polling":            regexp.MustCompile(`(?i)hx-trigger\s*=\s*["'][^"']*\bevery\b|\bsetInterval\s*\(`),
	// A page asks for nothing by itself but the two checks it makes before it
	// trusts the server again (static/live.js), and never because of an event.
	"script request": regexp.MustCompile(`\bfetch\s*\(|\bXMLHttpRequest\b|\bsendBeacon\b|\bhtmx\s*\.\s*(?:ajax|trigger)\b|\bnew\s+(?:Image|Worker|SharedWorker|WebSocket)\b|\bimport\(`),
	"event stream":   regexp.MustCompile(`\bnew\s+EventSource\b|\bsse-(?:connect|swap)\b`),
}

// live.js alone opens the stream, and asks for exactly these.
var liveRequests = regexp.MustCompile(`\bfetch\(\s*(?:ALIVE\b|SESSION\b)`)
var liveConstants = regexp.MustCompile(`const ALIVE = '/ui/alive';\s*const SESSION = '/ui/session';`)
var liveStream = regexp.MustCompile(`\bnew EventSource\(\s*STREAM\b`)
var scriptOpening = regexp.MustCompile(`(?i)<script\b[^>]*>`)
var scriptBlock = regexp.MustCompile(`(?is)<script\b[^>]*>(.*?)</script\s*>`)
var templateImport = regexp.MustCompile(`(?m)(?:^|\bimport[ \t]+)[ \t]*(?:(\w+|\.)[ \t]+)?"github.com/a-h/templ"`)
var scriptSource = regexp.MustCompile(`(?i)\ssrc\s*=`)
var safeURL = regexp.MustCompile(`\btempl\s*\.\s*SafeURL\b`)
var constantURL = regexp.MustCompile("\\btempl\\s*\\.\\s*SafeURL\\s*\\(\\s*(?:\"[^\"\\n]*\"|`[^`]*`)\\s*\\)")

func TestDashboardLint(t *testing.T) {
	err := filepath.WalkDir(".", func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		name := filepath.ToSlash(path)
		if entry.IsDir() && (name == "testdata" || name == "spadist") {
			return fs.SkipDir // test data and compiled Vite SPA bundle are outside legacy htmx lint
		}
		if entry.IsDir() || !slices.Contains([]string{".go", ".templ", ".js"}, filepath.Ext(name)) ||
			strings.HasSuffix(name, "_test.go") || strings.HasSuffix(name, "_templ.go") ||
			name == "static/htmx.min.js" {
			return nil
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		src := string(raw)
		if name == "static/live.js" {
			if !liveConstants.MatchString(src) {
				t.Error("static/live.js must name the two addresses it asks for")
			}
			src = liveStream.ReplaceAllString(liveRequests.ReplaceAllString(src, "checked("), "opened(")
		}
		for _, problem := range lintDashboardSource(src) {
			t.Errorf("%s: %s", name, problem)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func lintDashboardSource(src string) []string {
	var problems []string
	for _, imp := range templateImport.FindAllStringSubmatch(src, -1) {
		if imp[1] == "." {
			problems = append(problems, "dot import of templ")
		} else if imp[1] != "" && imp[1] != "templ" {
			selector := regexp.MustCompile(`\b` + regexp.QuoteMeta(imp[1]) + `[ \t]*\.`)
			src = selector.ReplaceAllString(src, "templ.")
		}
	}
	for message, rule := range dashboardUnsafe {
		if match := rule.FindString(src); match != "" {
			problems = append(problems, message+" ("+match+")")
		}
	}
	for _, tag := range scriptOpening.FindAllString(src, -1) {
		if !scriptSource.MatchString(tag) {
			problems = append(problems, "script without a source")
		}
	}
	for _, block := range scriptBlock.FindAllStringSubmatch(src, -1) {
		if strings.TrimSpace(block[1]) != "" {
			problems = append(problems, "inline script content")
		}
	}
	if safeURL.MatchString(constantURL.ReplaceAllString(src, "")) {
		problems = append(problems, "SafeURL needs a constant")
	}
	return problems
}

func TestDashboardLintDetectsScriptBodiesAndAliasedTempl(t *testing.T) {
	for _, input := range []string{
		`<script src="shell.js">launch()</script>`,
		"import view \"github.com/a-h/templ\"\nview.Raw(value)",
		"import view \"github.com/a-h/templ\"\nview.SafeURL(value)",
		"fetch('/ui/keys')", "new EventSource('/ui/stream')", "htmx.ajax('GET', path)", "<div sse-connect=\"/ui/stream\">",
	} {
		if len(lintDashboardSource(input)) == 0 {
			t.Errorf("lint allowed %q", input)
		}
	}
}

func TestVendoredHtmxChecksums(t *testing.T) {
	for name, want := range map[string]string{
		"htmx.min.js": "d6fdc75f204e6bdefa99b69bf1e6d4ac69b8a364f77929f45c13476b4000f717", // htmx 2.0.11
	} {
		raw, err := assets.ReadFile("static/" + name)
		if err != nil {
			t.Fatal(err)
		}
		if got := fmt.Sprintf("%x", sha256.Sum256(raw)); got != want {
			t.Errorf("%s SHA-256 = %s, want %s", name, got, want)
		}
	}
}

// freshPrices is a price table made now, which every install has.
func freshPrices(now func() time.Time) func() admin.PriceTable {
	return func() admin.PriceTable {
		return admin.PriceTable{GeneratedAt: now(), StaleAfter: 60 * 24 * time.Hour}
	}
}
