package dashboard

import (
	"net/http"
	"net/url"
	"strings"

	"github.com/kiranscript/kman/internal/admin"
)

type pageKind string

const (
	pagePaste   pageKind = "paste"
	pageLink    pageKind = "link"
	pageExpired pageKind = "expired"
	pageOrigin  pageKind = "origin"
	pageReload  pageKind = "reload"
)

type pageData struct {
	kind                 pageKind
	assets, next, origin string
	// pasteAction is where the paste form sends the admin token: an address on
	// the configured origin, whatever address the page came from.
	pasteAction string
	wrongToken  bool
}

// scripts are the page's own. The origin page loads nothing at all: it is
// served on a host that is not the dashboard's.
func (p pageData) scripts() []string {
	if p.kind == pageReload {
		return []string{"reload.js"}
	}
	return nil
}

func (s *Server) page(w http.ResponseWriter, r *http.Request, status int, p pageData) {
	if p.kind != pageOrigin {
		p.assets = s.static
	}
	p.pasteAction = s.origin.String() + loginPath
	s.render(w, r, status, layout(p))
}

func (s *Server) paste(w http.ResponseWriter, r *http.Request, _ admin.DashboardSession) {
	if r.Method != http.MethodPost {
		s.page(w, r, http.StatusOK, pageData{kind: pagePaste, next: returnPath(r.URL.Query().Get("next"))})
		return
	}
	form, ok := readForm(w, r)
	if !ok {
		return
	}
	next := returnPath(form.Get("next"))
	session, err := s.auth.SignInWithAdminToken(r.Context(), form.Get("token"), s.cookies(r), s.clientIP(r))
	if unauthorized(err) {
		s.failures.add()
		s.page(w, r, http.StatusUnauthorized, pageData{kind: pagePaste, next: next, wrongToken: true})
		return
	}
	if err == nil {
		s.log.Info("dashboard request", "route", loginPath)
	}
	s.finishSignIn(w, session, next, loginPath, err)
}

func (s *Server) link(w http.ResponseWriter, r *http.Request, _ admin.DashboardSession) {
	secret := strings.TrimPrefix(r.URL.Path, linkPath)
	if r.Method != http.MethodPost {
		if s.auth.CheckDashboardLoginLink(secret) {
			s.page(w, r, http.StatusOK, pageData{kind: pageLink, next: returnPath(r.URL.Query().Get("next"))})
		} else {
			s.page(w, r, http.StatusUnauthorized, pageData{kind: pageExpired})
		}
		return
	}
	form, ok := readForm(w, r)
	if !ok {
		return
	}
	session, err := s.auth.SignInWithDashboardLink(r.Context(), secret, s.cookies(r), s.clientIP(r))
	if unauthorized(err) {
		s.page(w, r, http.StatusUnauthorized, pageData{kind: pageExpired})
		return
	}
	s.finishSignIn(w, session, returnPath(form.Get("next")), linkPath, err)
}

func readForm(w http.ResponseWriter, r *http.Request) (url.Values, bool) {
	// The form carries next in its body. An invalid query on the link must
	// not prevent the browser from posting the form's safe return path.
	formRequest := *r
	formURL := *r.URL
	formURL.RawQuery = ""
	formRequest.URL = &formURL
	formRequest.Body = http.MaxBytesReader(w, r.Body, 4<<10)
	if err := formRequest.ParseForm(); err != nil {
		http.Error(w, "Invalid sign-in form", http.StatusBadRequest)
		return nil, false
	}
	return formRequest.PostForm, true
}

func (s *Server) finishSignIn(w http.ResponseWriter, session, next, route string, err error) {
	if err != nil {
		s.internalError(w, route)
		return
	}
	s.cookie(w, session, 0)
	// A response body would echo the return path. The browser only needs Location.
	w.Header().Set("Location", next)
	w.WriteHeader(http.StatusSeeOther)
}

func (s *Server) logout(w http.ResponseWriter, r *http.Request, session admin.DashboardSession) {
	if err := s.auth.SignOutDashboard(r.Context(), session); err != nil {
		s.internalError(w, "/ui/logout")
		return
	}
	s.cookie(w, "", -1)
	w.Header().Set("Location", loginPath)
	w.WriteHeader(http.StatusSeeOther)
}
