package dashboard

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
)

func testOriginForSPA(t *testing.T) Origin {
	t.Helper()
	o, err := ParseOrigin("http://kman.localhost:8081", false)
	if err != nil {
		t.Fatal(err)
	}
	return o
}

func TestSPAServedByDefaultWithNoLegacyToggle(t *testing.T) {
	srv := New(testOriginForSPA(t), nil, Options{})
	h := srv.Wrap(http.NotFoundHandler())
	for _, path := range []string{"/ui/", "/ui/login", "/ui/setup/tok_abc"} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", "http://kman.localhost:8081"+path, nil))
		if w.Code != http.StatusOK && w.Code != http.StatusServiceUnavailable {
			t.Fatalf("GET %s = %d, want 200 or 503", path, w.Code)
		}
		if strings.Contains(w.Body.String(), "htmx-config") {
			t.Fatalf("GET %s unexpectedly served legacy templ page", path)
		}
		if got := w.Header().Get("Content-Security-Policy"); got != csp {
			t.Errorf("GET %s CSP = %q, want %q", path, got, csp)
		}
		if isSPAAuthPath(path) && w.Header().Get("Clear-Site-Data") != `"cache", "storage"` {
			t.Errorf("GET %s Clear-Site-Data = %q", path, w.Header().Get("Clear-Site-Data"))
		}
	}
}

func TestSPAPlaceholderWhenDistMissing(t *testing.T) {
	srv := New(testOriginForSPA(t), nil, Options{
		spaFS: fstest.MapFS{".keep": {Data: nil}},
	})
	h := srv.Wrap(http.NotFoundHandler())
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("GET", "http://kman.localhost:8081/ui/", nil))
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("unbuilt SPA GET /ui/ = %d, want 503", w.Code)
	}
	if got := w.Header().Get("Content-Security-Policy"); got != csp {
		t.Errorf("CSP = %q, want %q", got, csp)
	}
	if got := w.Header().Get("Cache-Control"); got != "no-store" {
		t.Errorf("Cache-Control = %q, want no-store", got)
	}
	if !strings.Contains(w.Body.String(), "not built") {
		t.Errorf("expected placeholder HTML, got:\n%s", w.Body.String())
	}
	if wDot := httptest.NewRecorder(); func() int {
		h.ServeHTTP(wDot, httptest.NewRequest("GET", "http://kman.localhost:8081/ui/.keep", nil))
		return wDot.Code
	}() != http.StatusNotFound {
		t.Errorf("GET /ui/.keep should return 404")
	}
}

func TestSPARoutingAssetsSecurityHeadersAndClearSiteData(t *testing.T) {
	fakeFS := fstest.MapFS{
		".keep":            {Data: nil},
		"index.html":       {Data: []byte("<!doctype html><html><body><div id=\"root\"></div></body></html>")},
		"icon.svg":         {Data: []byte("<svg></svg>")},
		"assets/app-a1.js": {Data: []byte("console.log('kman');")},
		"assets/app-a1.css": {
			Data: []byte("body{margin:0}"),
		},
	}
	srv := New(testOriginForSPA(t), nil, Options{
		spaFS: fakeFS,
	})
	h := srv.Wrap(http.NotFoundHandler())

	// 1. Root & deep client routes fall back to index.html with strict CSP + no-store.
	for _, path := range []string{"/ui", "/ui/", "/ui/keys/key_123", "/ui/incidents/42"} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", "http://kman.localhost:8081"+path, nil))
		if w.Code != http.StatusOK {
			t.Fatalf("GET %s = %d, want 200", path, w.Code)
		}
		if ct := w.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/html") {
			t.Errorf("GET %s Content-Type = %q", path, ct)
		}
		if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
			t.Errorf("GET %s Cache-Control = %q, want no-store", path, cc)
		}
		if got := w.Header().Get("Content-Security-Policy"); got != csp {
			t.Errorf("GET %s CSP = %q", path, got)
		}
		if !strings.Contains(w.Body.String(), `<div id="root">`) {
			t.Errorf("GET %s did not return index.html", path)
		}
	}

	// 2. Auth pages set Clear-Site-Data when passing same-origin checks.
	for _, path := range []string{"/ui/login", "/ui/setup/tok_abc"} {
		w := httptest.NewRecorder()
		r := httptest.NewRequest("GET", "http://kman.localhost:8081"+path, nil)
		r.Header.Set("Sec-Fetch-Site", "same-origin")
		h.ServeHTTP(w, r)
		if w.Code != http.StatusOK {
			t.Fatalf("GET %s = %d", path, w.Code)
		}
		if csd := w.Header().Get("Clear-Site-Data"); csd != `"cache", "storage"` {
			t.Errorf("GET %s Clear-Site-Data = %q, want cache/storage", path, csd)
		}
	}

	// 3. Cross-site subresource request to /ui/login is refused 403 with NO Clear-Site-Data.
	wRefused := httptest.NewRecorder()
	rRefused := httptest.NewRequest("GET", "http://kman.localhost:8081/ui/login", nil)
	rRefused.Header.Set("Sec-Fetch-Site", "cross-site")
	rRefused.Header.Set("Sec-Fetch-Dest", "image")
	rRefused.Header.Set("Sec-Fetch-Mode", "no-cors")
	h.ServeHTTP(wRefused, rRefused)
	if wRefused.Code != http.StatusForbidden {
		t.Errorf("cross-site image /ui/login = %d, want 403", wRefused.Code)
	}
	if wRefused.Header().Get("Clear-Site-Data") != "" {
		t.Errorf("refused request leaked Clear-Site-Data: %q", wRefused.Header().Get("Clear-Site-Data"))
	}

	// 4. Hashed Vite assets get immutable Cache-Control and proper MIME types; missing assets 404.
	wJS := httptest.NewRecorder()
	h.ServeHTTP(wJS, httptest.NewRequest("GET", "http://kman.localhost:8081/ui/assets/app-a1.js", nil))
	if wJS.Code != http.StatusOK {
		t.Fatalf("GET JS asset = %d", wJS.Code)
	}
	if !strings.Contains(wJS.Header().Get("Cache-Control"), "immutable") {
		t.Errorf("JS Cache-Control = %q, want immutable", wJS.Header().Get("Cache-Control"))
	}
	if ct := wJS.Header().Get("Content-Type"); !strings.Contains(ct, "javascript") {
		t.Errorf("JS Content-Type = %q", ct)
	}
	if wJS.Header().Get("Clear-Site-Data") != "" {
		t.Errorf("asset should not send Clear-Site-Data")
	}

	wMiss := httptest.NewRecorder()
	h.ServeHTTP(wMiss, httptest.NewRequest("GET", "http://kman.localhost:8081/ui/assets/missing.js", nil))
	if wMiss.Code != http.StatusNotFound {
		t.Errorf("missing asset = %d, want 404", wMiss.Code)
	}

	// 5. Foreign host 421, loopback alias gives canonical origin link with zero Clear-Site-Data.
	wForeign := httptest.NewRecorder()
	h.ServeHTTP(wForeign, httptest.NewRequest("GET", "http://evil.example:8081/ui/", nil))
	if wForeign.Code != http.StatusMisdirectedRequest {
		t.Errorf("foreign host = %d, want 421", wForeign.Code)
	}
	wLoop := httptest.NewRecorder()
	h.ServeHTTP(wLoop, httptest.NewRequest("GET", "http://127.0.0.1:8081/ui/login", nil))
	if wLoop.Code != http.StatusOK || !strings.Contains(wLoop.Body.String(), "http://kman.localhost:8081/ui/") {
		t.Errorf("loopback alias = %d %s", wLoop.Code, wLoop.Body.String())
	}
	if wLoop.Header().Get("Clear-Site-Data") != "" {
		t.Errorf("loopback alias leaked Clear-Site-Data")
	}

	// 6. POST to SPA path returns 405 Method Not Allowed.
	wPost := httptest.NewRecorder()
	h.ServeHTTP(wPost, httptest.NewRequest("POST", "http://kman.localhost:8081/ui/login", nil))
	if wPost.Code != http.StatusMethodNotAllowed {
		t.Errorf("POST /ui/login = %d, want 405", wPost.Code)
	}

	// 7. Service worker self-unregistration works on every path of the listener.
	for _, swPath := range []string{"/sw.js", "/ui/", "/ui/login", "/admin/v1/whoami", "/metrics", "/old.js"} {
		wSW := httptest.NewRecorder()
		rSW := httptest.NewRequest("GET", "http://kman.localhost:8081"+swPath, nil)
		rSW.Header.Set("Service-Worker", "script")
		h.ServeHTTP(wSW, rSW)
		if wSW.Code != http.StatusOK || !strings.Contains(wSW.Body.String(), "registration.unregister") ||
			!strings.Contains(wSW.Header().Get("Content-Type"), "javascript") {
			t.Errorf("service worker %s = %d %s", swPath, wSW.Code, wSW.Body.String())
		}
	}
}

func TestUIAuthStatusIncludesDemoFlag(t *testing.T) {
	srv := New(testOriginForSPA(t), nil, Options{Demo: &Demo{ConfigDir: "/tmp/demo"}})
	// Confirm uiAuthStatusResponse JSON marshaling with Demo=true.
	b, err := json.Marshal(uiAuthStatusResponse{NeedsSetup: true, Demo: srv.demo != nil})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), `"demo":true`) {
		t.Fatalf("expected demo:true in %s", b)
	}
}
