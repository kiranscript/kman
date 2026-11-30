package dashboard

import (
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

type pageKind string

const (
	pageHome    pageKind = "home"
	pagePaste   pageKind = "paste"
	pageLink    pageKind = "link"
	pageExpired pageKind = "expired"
	pageOrigin  pageKind = "origin"
	pageReload  pageKind = "reload"
	pageMissing pageKind = "missing"
)

type pageData struct {
	kind                 pageKind
	assets, next, origin string
	wrongToken           bool
}

func (p pageData) command() string {
	if p.next != "" && p.next != "/ui/" {
		return "kman dashboard --next " + p.next
	}
	return "kman dashboard"
}

func (s *Server) page(w http.ResponseWriter, r *http.Request, status int, p pageData) {
	p.assets = s.static
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(status)
	if r.Method != http.MethodHead {
		if err := layout(p).Render(r.Context(), w); err != nil {
			s.log.Debug("dashboard page response interrupted", "page", p.kind)
		}
	}
}

func (s *Server) home(w http.ResponseWriter, r *http.Request, _ admin.DashboardSession) {
	s.page(w, r, http.StatusOK, pageData{kind: pageHome})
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
		s.failedPaste()
		s.page(w, r, http.StatusUnauthorized, pageData{kind: pagePaste, next: next, wrongToken: true})
		return
	}
	if err == nil {
		s.log.Info("dashboard request", "route", "/ui/login")
	}
	s.finishSignIn(w, session, next, "/ui/login", err)
}

func (s *Server) link(w http.ResponseWriter, r *http.Request, _ admin.DashboardSession) {
	secret := strings.TrimPrefix(r.URL.Path, "/ui/login/")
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
	s.finishSignIn(w, session, returnPath(form.Get("next")), "/ui/login/", err)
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
	w.Header().Set("Location", "/ui/login")
	w.WriteHeader(http.StatusSeeOther)
}

func (s *Server) failedPaste() {
	s.failures.Lock()
	defer s.failures.Unlock()
	s.failures.count++
	now := s.now()
	if s.failures.last.IsZero() || now.Sub(s.failures.last) >= time.Minute {
		s.log.Warn("dashboard sign-in refused", "route", "/ui/login", "failed_attempts", s.failures.count)
		s.failures.last, s.failures.count = now, 0
	}
}
