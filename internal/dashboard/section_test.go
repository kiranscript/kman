package dashboard

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
)

// A section's change shares the path of the pane it changes: the method picks
// between them. A plain form is answered by sending the browser back to the
// pane, so that reloading does not make the change again.
func TestAChangeUnderAPanesPathReachesItsAction(t *testing.T) {
	g := newGateInstall(t)
	s := New(g.origin, g.svc, Options{})
	made := 0
	s.routes, s.sections = shellRoutes(), nil
	s.register(section{id: "keys", title: "Keys", path: "/ui/keys",
		pages: []pageRoute{{path: "/ui/keys/", prefix: true, render: func(*http.Request) (view, error) {
			return view{title: "A key", pane: words("the pane")}, nil
		}}},
		routes: []route{{path: "/ui/keys/", prefix: true, methods: []string{"POST"}, handle: func(s *Server, w http.ResponseWriter, r *http.Request, _ admin.DashboardSession) {
			made++
			s.respond(w, r, "keys", view{title: "A key", path: "/ui/keys/k1", pane: words("changed")})
		}}},
	})
	h := s.Wrap(http.NotFoundHandler())
	session, err := g.svc.SignInWithAdminToken(t.Context(), g.secret, nil, "192.0.2.1")
	if err != nil {
		t.Fatal(err)
	}
	request := func(method, path string, headers ...string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "http://kman.localhost:8081"+path, nil)
		r.AddCookie(&http.Cookie{Name: g.origin.cookieName(), Value: session})
		for i := 0; i < len(headers); i += 2 {
			r.Header.Set(headers[i], headers[i+1])
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	if w := request("GET", "/ui/keys/k1/rotate"); w.Code != 200 || !strings.Contains(w.Body.String(), "the pane") || made != 0 {
		t.Errorf("GET: %d, %d changes", w.Code, made)
	}
	if w := request("POST", "/ui/keys/k1/rotate", "HX-Request", "true", "HX-Target", "pane"); w.Code != 200 || !strings.Contains(w.Body.String(), "changed") || made != 1 {
		t.Errorf("POST from the page: %d %s, %d changes", w.Code, w.Body, made)
	}
	if w := request("POST", "/ui/keys/k1/rotate"); w.Code != 303 || w.Header().Get("Location") != "/ui/keys/k1" || made != 2 {
		t.Errorf("POST of a plain form: %d to %q, %d changes", w.Code, w.Header().Get("Location"), made)
	}
	if w := request("POST", "/ui/audit"); w.Code != 405 {
		t.Errorf("POST where nothing takes one: %d", w.Code)
	}
}
