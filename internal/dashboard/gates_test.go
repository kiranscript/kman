package dashboard

import (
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
	db, err := store.Open(t.Context(), store.Options{Dir: t.TempDir(), Now: now()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return New(o, admin.New(admin.Options{Store: db, Now: now}), Options{Now: now})
}

func TestDashboardSecurityHeaders(t *testing.T) {
	s := shellForGate(t)
	h := s.Wrap(http.NotFoundHandler())
	for _, tc := range []struct{ host, path, site string }{
		{"kman.localhost:8081", "/ui/", ""},
		{"kman.localhost:8081", "/ui/login", ""},
		{"kman.localhost:8081", "/ui/setup/tok_test", ""},
		{"kman.localhost:8081", "/ui/deep", "cross-site"},
		{"127.0.0.1:8081", "/ui/", ""},
		{"foreign.example", "/ui/login", ""},
		{"kman.localhost:8081", "/ui/api/auth/status", ""},
		{"kman.localhost:8081", "/ui/api/v1/keys", ""},
		{"foreign.example", "/ui/api/auth/status", ""},
		{"kman.localhost:8081", "/sw.js", ""},
	} {
		r := httptest.NewRequest("GET", "http://"+tc.host+tc.path, nil)
		r.Header.Set("Sec-Fetch-Site", tc.site)
		r.Header.Set("Sec-Fetch-Mode", "navigate")
		r.Header.Set("Sec-Fetch-Dest", "document")
		if tc.path == "/sw.js" {
			r.Header.Set("Service-Worker", "script")
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		checkSecurityHeaders(t, w.Header())
	}
}

func checkSecurityHeaders(t *testing.T, h http.Header) {
	t.Helper()
	for name, want := range map[string]string{
		"Content-Security-Policy":      "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; worker-src 'none'; base-uri 'none'; frame-ancestors 'none'",
		"X-Frame-Options":              "DENY",
		"X-Content-Type-Options":       "nosniff",
		"Referrer-Policy":              "same-origin",
		"Cross-Origin-Opener-Policy":   "same-origin",
		"Cross-Origin-Resource-Policy": "same-origin",
		"Cross-Origin-Embedder-Policy": "require-corp",
		"Permissions-Policy":           "camera=(), geolocation=(), microphone=(), payment=(), usb=()",
		"Cache-Control":                "no-store",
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

// allowedCommands is every admin method the dashboard server may call directly.
// Additional commands for /ui/api/* are appended in gates_uiapi_test.go.
var allowedCommands = []string{
	"WatchChanges",
	"WatchEvents",
}

func TestDashboardCallsOnlyTheCommandsItIsAllowed(t *testing.T) {
	adm := reflect.TypeFor[dashboardAdmin]()
	var got []string
	for i := range adm.NumMethod() {
		got = append(got, adm.Method(i).Name)
	}
	want := slices.Compact(slices.Sorted(slices.Values(allowedCommands)))
	if !slices.Equal(got, want) {
		t.Errorf("dashboard can call %v, want %v", got, want)
	}
}

var dashboardUnsafe = map[string]*regexp.Regexp{
	"broad admin access": regexp.MustCompile(`\badmin\s*\.\s*(?:API|New|Service)\b`),
	"templ import":       regexp.MustCompile(`github\.com/a-h/templ`),
	"htmx reference":     regexp.MustCompile(`(?i)\bhtmx\b|\bHX-(?:Request|Target|Push-Url|Replace-Url)\b`),
	"chromedp import":    regexp.MustCompile(`github\.com/chromedp/`),
	"inline style":       regexp.MustCompile(`(?i)\bstyle\s*=|<style\b`),
	"inline handler":     regexp.MustCompile(`(?i)\son(?:click|load|error|submit|change|mouseover)\s*=`),
	"unsafe CSP":         regexp.MustCompile(`unsafe-[a-z-]+`),
	"inline script":      regexp.MustCompile(`(?i)<script\b`),
}

func TestDashboardLint(t *testing.T) {
	err := filepath.WalkDir(".", func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		name := filepath.ToSlash(path)
		if entry.IsDir() && (name == "testdata" || name == "spadist") {
			return fs.SkipDir
		}
		if entry.IsDir() || filepath.Ext(name) != ".go" || strings.HasSuffix(name, "_test.go") {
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
	for message, rule := range dashboardUnsafe {
		if match := rule.FindString(src); match != "" {
			problems = append(problems, message+" ("+match+")")
		}
	}
	return problems
}

func TestDashboardLintDetectsUnsafePatterns(t *testing.T) {
	for _, input := range []string{
		`import "github.com/a-h/templ"`,
		`import "github.com/chromedp/chromedp"`,
		`r.Header.Get("HX-Request")`,
		`const x = "<script>alert(1)</script>"`,
		`const x = "<style>body{}</style>"`,
		`const x = "unsafe-inline"`,
	} {
		if len(lintDashboardSource(input)) == 0 {
			t.Errorf("lint allowed %q", input)
		}
	}
}
