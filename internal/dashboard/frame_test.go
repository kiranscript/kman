package dashboard_test

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// fragment is a signed-in request as htmx makes it, for the element it swaps.
func (in *install) fragment(cookie *http.Cookie, path, target string) *httptest.ResponseRecorder {
	return in.request("GET", testOrigin+path, "", map[string]string{"Cookie": cookie.String(), "HX-Request": "true", "HX-Target": target})
}

var rail = []struct{ title, path string }{
	{"Needs attention", "/ui/"}, {"Keys", "/ui/keys"}, {"Upstreams", "/ui/upstreams"}, {"Live feed", "/ui/feed"}, {"Audit log", "/ui/audit"},
}

// Every page has an address that loads it whole, and the part htmx swaps from
// the same address.
func TestEveryPaneHasAURLThatReloads(t *testing.T) {
	in := newInstall(t, testOrigin)
	c := in.signIn(t, in.owner)
	// An incident's page needs an incident, a key's a key and an upstream's an
	// upstream: TestAnIncidentsPageReloadsWhole, TestAKeysPageReloadsWhole and
	// TestAnUpstreamsPageShowsItsCredentialAndTheKeysThatUseIt.
	paths := []string{"/ui", "/ui/keys/new", "/ui/upstreams/new"}
	for _, item := range rail {
		paths = append(paths, item.path)
	}
	for _, path := range paths {
		whole := in.browse(c, path)
		body := whole.Body.String()
		if whole.Code != 200 || !strings.Contains(body, `<main id="pane"`) || !strings.Contains(body, `aria-label="Sections"`) || strings.Count(body, "<h1") != 1 {
			t.Errorf("%s: %d, not a whole page", path, whole.Code)
		}
		for _, item := range rail {
			if !strings.Contains(body, `href="`+item.path+`" hx-get="`+item.path+`" hx-target="#workspace" hx-push-url="true"`) {
				t.Errorf("%s: no rail item for %s", path, item.title)
			}
		}
		if got := strings.Count(body, `aria-current="page"`); got != 1 {
			t.Errorf("%s: %d current rail items", path, got)
		}
		pane := in.fragment(c, path, "pane").Body.String()
		if !strings.HasPrefix(pane, "<title>") || strings.Contains(pane, "<main") || strings.Contains(pane, "kman-page") || !strings.Contains(pane, "<h1") {
			t.Errorf("%s: pane fragment %q", path, pane)
		}
		workspace := in.fragment(c, path, "workspace").Body.String()
		// The feed and the audit log take the full width: no list is beside them.
		wide := path == "/ui/feed" || path == "/ui/audit"
		if !strings.Contains(workspace, `<main id="pane"`) || strings.Contains(workspace, `class="list"`) == wide || strings.Contains(workspace, `class="rail"`) ||
			strings.Contains(workspace, "kman-page") {
			t.Errorf("%s: workspace fragment %q", path, workspace)
		}
	}
	w := in.browse(c, "/ui/nothing")
	if w.Code != 404 || w.Header().Get("Kman-Fragment") != "error" || !strings.Contains(w.Body.String(), "Page not found") ||
		!strings.Contains(w.Body.String(), `class="rail"`) {
		t.Errorf("a missing page: %d", w.Code)
	}
}
