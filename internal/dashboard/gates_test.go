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
)

func shellForGate(t *testing.T) *Server {
	t.Helper()
	o, err := ParseOrigin("http://kman.localhost:8081", false)
	if err != nil {
		t.Fatal(err)
	}
	now := func() time.Time { return time.Unix(0, 0) }
	return New(o, admin.New(admin.Options{Now: now}), Options{Now: now})
}

func TestDashboardRouteTable(t *testing.T) {
	s := shellForGate(t)
	h := s.Wrap(http.NotFoundHandler())
	expected := map[string][]string{
		"/ui/login": {"GET", "HEAD", "POST"}, "/ui/login/": {"GET", "HEAD", "POST"},
		"/ui/static/": {"GET", "HEAD"}, "/ui/logout": {"POST"},
		"/ui": {"GET", "HEAD"}, "/ui/": {"GET", "HEAD"},
	}
	exceptions := map[string]bool{"/ui/login": true, "/ui/login/": true, "/ui/static/": true}
	readOnly := New(s.origin, readsOnly{t}, Options{Now: s.now}).Wrap(http.NotFoundHandler())
	for _, rt := range routes {
		t.Run(rt.path+"-"+strings.Join(rt.methods, "-"), func(t *testing.T) {
			if !slices.Equal(rt.methods, expected[rt.path]) {
				t.Errorf("unexpected methods %v", rt.methods)
			}
			if rt.public != exceptions[rt.path] {
				t.Errorf("unexpected session exemption: %v", rt.public)
			}
			path := rt.path
			switch rt.path {
			case "/ui/login/":
				path += "unknown"
			case "/ui/static/":
				path = s.static + "dashboard.css"
			case "/ui/":
				if rt.prefix {
					path += "missing"
				}
			}
			for _, method := range []string{"GET", "HEAD"} {
				readOnly.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(method, "http://kman.localhost:8081"+path, nil))
			}
			for _, method := range rt.methods {
				for _, probe := range []struct {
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
					r := httptest.NewRequest(probe.verb, "http://"+probe.host+path, nil)
					r.Header.Set("Sec-Fetch-Site", probe.site)
					w := httptest.NewRecorder()
					h.ServeHTTP(w, r)
					checkSecurityHeaders(t, w.Header())
					if probe.status != 0 {
						if w.Code != probe.status {
							t.Errorf("%s %s: status %d, want %d", probe.verb, path, w.Code, probe.status)
						}
					} else if rt.public == (w.Header().Get("Kman-Session") == "ended") || (!rt.public && w.Code != 401) {
						t.Errorf("%s %s: public %v, status %d, Kman-Session=%q", method, path, rt.public, w.Code, w.Header().Get("Kman-Session"))
					}
				}
			}
		})
	}
}

// readsOnly permits a live session and link so every GET and HEAD reaches
// its handler. Any attempt to change state fails the route-table gate.
type readsOnly struct{ t *testing.T }

func (readsOnly) CheckDashboardLoginLink(string) bool { return true }
func (readsOnly) CheckDashboardSession(context.Context, []string, string) (admin.DashboardSession, error) {
	return admin.DashboardSession{}, nil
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
			for _, setting := range []string{"allowEval&#34;:false", "allowScriptTags&#34;:false", "selfRequestsOnly&#34;:true", "includeIndicatorStyles&#34;:false", "historyCacheSize&#34;:0", "refreshOnHistoryMiss&#34;:true"} {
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
		"Referrer-Policy": "same-origin", "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Resource-Policy": "same-origin",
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

func TestDashboardCallsOnlyTheCommandsItIsAllowed(t *testing.T) {
	auth := reflect.TypeFor[dashboardAuth]()
	want := []string{"CheckDashboardLoginLink", "CheckDashboardSession", "SignInWithAdminToken", "SignInWithDashboardLink", "SignOutDashboard"}
	var got []string
	for i := range auth.NumMethod() {
		got = append(got, auth.Method(i).Name)
	}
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
	// The shell has no live-event handlers or network fetches. A later page
	// adding either must retain the rule against fetching on a live event.
	"script fetch": regexp.MustCompile(`\bfetch\s*\(`),
}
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
		if entry.IsDir() || !slices.Contains([]string{".go", ".templ", ".js"}, filepath.Ext(name)) ||
			strings.HasSuffix(name, "_test.go") || strings.HasSuffix(name, "_templ.go") ||
			name == "static/htmx.min.js" || name == "static/htmx-sse.js" {
			return nil
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		for _, problem := range lintDashboardSource(string(raw)) {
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
	} {
		if len(lintDashboardSource(input)) == 0 {
			t.Errorf("lint allowed %q", input)
		}
	}
}

func TestVendoredHtmxChecksums(t *testing.T) {
	for name, want := range map[string]string{
		"htmx.min.js": "d6fdc75f204e6bdefa99b69bf1e6d4ac69b8a364f77929f45c13476b4000f717", // htmx 2.0.11
		"htmx-sse.js": "3b5992a541619babefc4c169505af474df5c3039da51e59b96ccf9241ecd61d2", // SSE 2.2.4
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
