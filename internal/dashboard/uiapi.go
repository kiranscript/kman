package dashboard

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

const (
	maxUIAPIBody           = 1 << 20
	rememberedMaxAge       = int((30 * 24 * time.Hour) / time.Second)
	uiAPIStreamsPerSession = 4
	uiAPIStreamsInAll      = 64
)

var stepUpOperations = map[string]bool{
	"createAdminToken": true,
	"rotateAdminToken": true,
	"revokeAdminToken": true,
	"updateUpstream":   true,
	"syncUpstream":     true,
	"removeUpstream":   true,
	"updateCredential": true,
	"removeCredential": true,
	"createBackup":     true,
	"pruneData":        true,
}

// RequiresStepUp reports whether an Admin API operationId requires an active
// 5-minute step-up password elevation when called through /ui/api/v1/*.
func RequiresStepUp(operationID string) bool {
	return stepUpOperations[operationID]
}

type browserSessionCtxKey struct{}

// BrowserSessionFromContext extracts the authenticated persistent browser session
// placed in ctx by WrapUIAPI.
func BrowserSessionFromContext(ctx context.Context) (admin.BrowserSession, bool) {
	s, ok := ctx.Value(browserSessionCtxKey{}).(admin.BrowserSession)
	return s, ok && s.ID != ""
}

type mountedUIAPI struct {
	prefix  string
	handler http.Handler
}

// MountUIAPI registers a sub-router under prefix (for example "/ui/api/v1" or
// "/ui/api/system") protected by WrapUIAPI (host allowlist, security headers,
// CSRF checks, and cookie-session authentication).
func (s *Server) MountUIAPI(prefix string, h http.Handler) {
	prefix = strings.TrimRight(prefix, "/")
	if prefix == "" || !strings.HasPrefix(prefix, "/ui/api") {
		panic("dashboard: UI API mount prefix must start with /ui/api")
	}
	wrapped := s.WrapUIAPI(h)
	s.uiAPIMu.Lock()
	defer s.uiAPIMu.Unlock()
	for i := range s.uiAPIs {
		if s.uiAPIs[i].prefix == prefix {
			s.uiAPIs[i].handler = wrapped
			return
		}
	}
	s.uiAPIs = append(s.uiAPIs, mountedUIAPI{prefix: prefix, handler: wrapped})
	// Match longest prefix first.
	slices.SortFunc(s.uiAPIs, func(a, b mountedUIAPI) int {
		return len(b.prefix) - len(a.prefix)
	})
}

// WrapUIAPI wraps handler with security headers, host allowlist enforcement,
// CSRF verification, and persistent cookie-session authentication.
func (s *Server) WrapUIAPI(handler http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !s.checkUIAPIGuards(w, r) {
			return
		}
		session, ok := s.authenticateBrowserSession(w, r)
		if !ok {
			return
		}
		ctx := context.WithValue(r.Context(), browserSessionCtxKey{}, session)
		ctx = admin.WithCaller(ctx, session.Caller)
		handler.ServeHTTP(w, r.WithContext(ctx))
	})
}

// RequireStepUp enforces an active 5-minute step-up elevation on an already
// authenticated UI API request, returning 403 step_up_required otherwise.
func (s *Server) RequireStepUp(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		session, ok := BrowserSessionFromContext(r.Context())
		if !ok {
			if !s.checkUIAPIGuards(w, r) {
				return
			}
			session, ok = s.authenticateBrowserSession(w, r)
			if !ok {
				return
			}
			ctx := context.WithValue(r.Context(), browserSessionCtxKey{}, session)
			r = r.WithContext(admin.WithCaller(ctx, session.Caller))
		}
		if !s.isSessionElevated(session) {
			writeUIAPIError(w, http.StatusForbidden, "step_up_required", "step-up password confirmation is required for this action")
			return
		}
		next.ServeHTTP(w, r)
	})
}

// AuthorizeUIAPIRoute authenticates and authorizes a shared Admin API route by
// operationID. If WrapUIAPI has already authenticated the request on r.Context(),
// the existing session is reused without re-querying the store.
func (s *Server) AuthorizeUIAPIRoute(w http.ResponseWriter, r *http.Request, operationID string) (context.Context, bool) {
	session, ok := BrowserSessionFromContext(r.Context())
	if !ok {
		if !s.checkUIAPIGuards(w, r) {
			return nil, false
		}
		session, ok = s.authenticateBrowserSession(w, r)
		if !ok {
			return nil, false
		}
	}
	if RequiresStepUp(operationID) && !s.isSessionElevated(session) {
		writeUIAPIError(w, http.StatusForbidden, "step_up_required", "step-up password confirmation is required for this action")
		return nil, false
	}
	ctx := context.WithValue(r.Context(), browserSessionCtxKey{}, session)
	ctx = admin.WithCaller(ctx, session.Caller)
	return ctx, true
}

func (s *Server) isSessionElevated(session admin.BrowserSession) bool {
	now := s.now()
	if now.IsZero() {
		now = session.LastUsedAt
	}
	return session.IsElevated(now)
}

func (s *Server) newUIAPIMux() *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /ui/api/auth/status", s.handleUIAuthStatus)
	mux.HandleFunc("GET /ui/api/auth/setup/{token}", s.handleUISetupCheck)
	mux.HandleFunc("POST /ui/api/auth/setup/{token}", s.handleUISetupComplete)
	mux.HandleFunc("POST /ui/api/auth/login", s.handleUILogin)
	mux.HandleFunc("POST /ui/api/auth/demo", s.handleUIDemoLogin)
	mux.Handle("POST /ui/api/auth/logout", s.withUIAuth(s.handleUILogout))
	mux.Handle("GET /ui/api/auth/sessions", s.withUIAuth(s.handleUISessionsList))
	mux.Handle("DELETE /ui/api/auth/sessions/{id}", s.withUIAuth(s.handleUISessionRevoke))
	mux.Handle("POST /ui/api/auth/sessions/revoke-all", s.withUIAuth(s.handleUISessionsRevokeAll))
	mux.Handle("POST /ui/api/auth/step-up", s.withUIAuth(s.handleUIStepUp))
	mux.Handle("POST /ui/api/auth/password", s.withUIAuth(func(w http.ResponseWriter, r *http.Request, session admin.BrowserSession) {
		s.RequireStepUp(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			s.handleUIPasswordChange(w, r, session)
		})).ServeHTTP(w, r)
	}))
	mux.HandleFunc("GET /ui/api/stream", s.handleUIStream)
	mux.HandleFunc("/ui/api/", s.handleUIAPINotFound)
	return mux
}

func (s *Server) withUIAuth(fn func(http.ResponseWriter, *http.Request, admin.BrowserSession)) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		session, ok := s.authenticateBrowserSession(w, r)
		if !ok {
			return
		}
		ctx := context.WithValue(r.Context(), browserSessionCtxKey{}, session)
		ctx = admin.WithCaller(ctx, session.Caller)
		fn(w, r.WithContext(ctx), session)
	})
}

func (s *Server) serveUIAPI(w http.ResponseWriter, r *http.Request) {
	if !s.checkUIAPIGuards(w, r) {
		return
	}
	if mounted := s.matchMountedUIAPI(r.URL.Path); mounted != nil {
		mounted.ServeHTTP(w, r)
		return
	}
	s.uiAPIMux.ServeHTTP(w, r)
}

func (s *Server) matchMountedUIAPI(path string) http.Handler {
	s.uiAPIMu.RLock()
	defer s.uiAPIMu.RUnlock()
	for _, m := range s.uiAPIs {
		if path == m.prefix || strings.HasPrefix(path, m.prefix+"/") {
			return m.handler
		}
	}
	return nil
}

func (s *Server) handleUIAPINotFound(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.authenticateBrowserSession(w, r); !ok {
		return
	}
	writeUIAPIError(w, http.StatusNotFound, string(admin.CodeNotFound), "no such UI API route: "+r.Method+" "+r.URL.Path)
}

func (s *Server) checkUIAPIGuards(w http.ResponseWriter, r *http.Request) bool {
	setHeaders(w)
	if !s.origin.matches(r.Host) {
		writeUIAPIError(w, http.StatusMisdirectedRequest, "misdirected", "request host does not match dashboard origin")
		return false
	}
	site := r.Header.Get("Sec-Fetch-Site")
	if site != "" && site != "same-origin" && site != "none" {
		writeUIAPIError(w, http.StatusForbidden, "forbidden", "cross-origin request refused")
		return false
	}
	if s.crossOrigin.Check(r) != nil {
		writeUIAPIError(w, http.StatusForbidden, "forbidden", "cross-origin request refused")
		return false
	}
	if origin := r.Header.Get("Origin"); origin != "" {
		if !s.origin.matchesOrigin(origin) {
			writeUIAPIError(w, http.StatusForbidden, "forbidden", "cross-origin request refused")
			return false
		}
	} else if r.Method != http.MethodGet && r.Method != http.MethodHead && r.Method != http.MethodOptions {
		if s.origin.Scheme != "http" && r.TLS == nil {
			writeUIAPIError(w, http.StatusForbidden, "forbidden", "cross-origin request refused")
			return false
		}
	}
	return true
}

func (s *Server) authenticateBrowserSession(w http.ResponseWriter, r *http.Request) (admin.BrowserSession, bool) {
	if s.auth == nil {
		writeUIAPIError(w, http.StatusServiceUnavailable, "unavailable", "dashboard service is unavailable")
		return admin.BrowserSession{}, false
	}
	session, err := s.auth.CheckBrowserSession(r.Context(), s.cookies(r), s.clientIP(r))
	if err != nil {
		if unauthorized(err) {
			w.Header().Set("Kman-Session", "ended")
			writeUIAPIError(w, http.StatusUnauthorized, string(admin.CodeUnauthorized), err.Error())
			return admin.BrowserSession{}, false
		}
		s.log.Error("ui api session check failed", "path", r.URL.Path, "err", err)
		writeUIAPIError(w, http.StatusInternalServerError, "internal", "internal error")
		return admin.BrowserSession{}, false
	}
	return session, true
}

type uiAuthStatusResponse struct {
	NeedsSetup    bool                  `json:"needs_setup"`
	Authenticated bool                  `json:"authenticated"`
	Demo          bool                  `json:"demo,omitempty"`
	Session       *admin.BrowserSession `json:"session,omitempty"`
}

func (s *Server) handleUIAuthStatus(w http.ResponseWriter, r *http.Request) {
	if s.auth == nil {
		writeUIAPIError(w, http.StatusServiceUnavailable, "unavailable", "dashboard service is unavailable")
		return
	}
	status, err := s.auth.AuthStatus(r.Context())
	if err != nil {
		s.writeUIAdminError(w, r.URL.Path, err)
		return
	}
	resp := uiAuthStatusResponse{NeedsSetup: status.NeedsSetup, Demo: s.demo != nil}
	if !status.NeedsSetup || s.demo != nil {
		session, err := s.auth.PeekBrowserSession(r.Context(), s.cookies(r), s.clientIP(r))
		if err == nil {
			session.Current = true
			resp.Authenticated = true
			resp.Session = &session
		} else if !unauthorized(err) {
			s.writeUIAdminError(w, r.URL.Path, err)
			return
		}
	}
	writeUIJSON(w, http.StatusOK, resp)
}

func (s *Server) handleUISetupCheck(w http.ResponseWriter, r *http.Request) {
	if s.auth == nil {
		writeUIAPIError(w, http.StatusServiceUnavailable, "unavailable", "dashboard service is unavailable")
		return
	}
	tok, err := s.auth.CheckSetupToken(r.Context(), r.PathValue("token"))
	if err != nil {
		s.writeUIAdminError(w, r.URL.Path, err)
		return
	}
	writeUIJSON(w, http.StatusOK, tok)
}

type completeSetupRequest struct {
	Password string `json:"password"`
}

func (s *Server) handleUISetupComplete(w http.ResponseWriter, r *http.Request) {
	if s.auth == nil {
		writeUIAPIError(w, http.StatusServiceUnavailable, "unavailable", "dashboard service is unavailable")
		return
	}
	clearSite(w)
	var req completeSetupRequest
	if !decodeUIJSON(w, r, &req) {
		return
	}
	created, err := s.auth.CompleteSetup(r.Context(), r.PathValue("token"), req.Password, r.UserAgent(), s.clientIP(r))
	if err != nil {
		s.writeUIAdminError(w, r.URL.Path, err)
		return
	}
	s.cookie(w, created.Token, 0)
	created.Session.Current = true
	writeUIJSON(w, http.StatusOK, created)
}

type loginRequest struct {
	Password string `json:"password"`
	Remember bool   `json:"remember"`
}

func (s *Server) handleUILogin(w http.ResponseWriter, r *http.Request) {
	if s.auth == nil {
		writeUIAPIError(w, http.StatusServiceUnavailable, "unavailable", "dashboard service is unavailable")
		return
	}
	clearSite(w)
	var req loginRequest
	if !decodeUIJSON(w, r, &req) {
		return
	}
	created, err := s.auth.LoginWithPassword(r.Context(), req.Password, req.Remember, r.UserAgent(), s.clientIP(r))
	if err != nil {
		s.writeUIAdminError(w, r.URL.Path, err)
		return
	}
	maxAge := 0
	if req.Remember {
		maxAge = rememberedMaxAge
	}
	s.cookie(w, created.Token, maxAge)
	created.Session.Current = true
	writeUIJSON(w, http.StatusOK, created)
}

func (s *Server) handleUIDemoLogin(w http.ResponseWriter, r *http.Request) {
	if s.demo == nil {
		writeUIAPIError(w, http.StatusNotFound, string(admin.CodeNotFound), "demo mode is not enabled")
		return
	}
	if s.auth == nil {
		writeUIAPIError(w, http.StatusServiceUnavailable, "unavailable", "dashboard service is unavailable")
		return
	}
	clearSite(w)
	created, err := s.auth.CreateDemoSession(r.Context(), r.UserAgent(), s.clientIP(r))
	if err != nil {
		s.writeUIAdminError(w, r.URL.Path, err)
		return
	}
	s.cookie(w, created.Token, 0)
	created.Session.Current = true
	writeUIJSON(w, http.StatusOK, created)
}

func (s *Server) handleUILogout(w http.ResponseWriter, r *http.Request, session admin.BrowserSession) {
	clearSite(w)
	if err := s.auth.LogoutBrowserSession(r.Context(), session); err != nil {
		s.writeUIAdminError(w, r.URL.Path, err)
		return
	}
	s.cookie(w, "", -1)
	writeUIJSON(w, http.StatusOK, struct {
		OK bool `json:"ok"`
	}{OK: true})
}

func (s *Server) handleUISessionsList(w http.ResponseWriter, r *http.Request, session admin.BrowserSession) {
	list, err := s.auth.ListBrowserSessions(r.Context(), session.ID)
	if err != nil {
		s.writeUIAdminError(w, r.URL.Path, err)
		return
	}
	writeUIJSON(w, http.StatusOK, list)
}

func (s *Server) handleUISessionRevoke(w http.ResponseWriter, r *http.Request, session admin.BrowserSession) {
	id := r.PathValue("id")
	if id == session.ID {
		clearSite(w)
	}
	revoked, err := s.auth.RevokeBrowserSession(r.Context(), id)
	if err != nil {
		s.writeUIAdminError(w, r.URL.Path, err)
		return
	}
	if id == session.ID {
		s.cookie(w, "", -1)
	}
	writeUIJSON(w, http.StatusOK, revoked)
}

func (s *Server) handleUISessionsRevokeAll(w http.ResponseWriter, r *http.Request, _ admin.BrowserSession) {
	clearSite(w)
	count, err := s.auth.RevokeAllBrowserSessions(r.Context())
	if err != nil {
		s.writeUIAdminError(w, r.URL.Path, err)
		return
	}
	s.cookie(w, "", -1)
	writeUIJSON(w, http.StatusOK, struct {
		Revoked int `json:"revoked"`
	}{Revoked: count})
}

type stepUpRequest struct {
	Password string `json:"password"`
}

func (s *Server) handleUIStepUp(w http.ResponseWriter, r *http.Request, session admin.BrowserSession) {
	var req stepUpRequest
	if !decodeUIJSON(w, r, &req) {
		return
	}
	updated, err := s.auth.StepUpWithPassword(r.Context(), session, req.Password)
	if err != nil {
		s.writeUISessionAuthError(w, r.URL.Path, err)
		return
	}
	updated.Current = true
	writeUIJSON(w, http.StatusOK, struct {
		Session admin.BrowserSession `json:"session"`
	}{Session: updated})
}

type changePasswordRequest struct {
	CurrentPassword string `json:"current_password"`
	NewPassword     string `json:"new_password"`
}

func (s *Server) handleUIPasswordChange(w http.ResponseWriter, r *http.Request, session admin.BrowserSession) {
	var req changePasswordRequest
	if !decodeUIJSON(w, r, &req) {
		return
	}
	if err := s.auth.ChangeOperatorPassword(r.Context(), session, req.CurrentPassword, req.NewPassword); err != nil {
		s.writeUISessionAuthError(w, r.URL.Path, err)
		return
	}
	writeUIJSON(w, http.StatusOK, struct {
		OK bool `json:"ok"`
	}{OK: true})
}

func (s *Server) writeUISessionAuthError(w http.ResponseWriter, route string, err error) {
	var ae *admin.Error
	if errors.As(err, &ae) && ae.Code == admin.CodeUnauthorized && strings.Contains(ae.Message, "session ended") {
		w.Header().Set("Kman-Session", "ended")
	}
	s.writeUIAdminError(w, route, err)
}

func (s *Server) writeUIAdminError(w http.ResponseWriter, route string, err error) {
	var rl *admin.RateLimitError
	if errors.As(err, &rl) {
		secs := max(1, int(math.Ceil(rl.RetryAfter.Seconds())))
		w.Header().Set("Retry-After", strconv.Itoa(secs))
		writeUIAPIError(w, http.StatusTooManyRequests, string(admin.CodeRateLimited), rl.Error())
		return
	}
	var ae *admin.Error
	if errors.As(err, &ae) {
		status := http.StatusInternalServerError
		switch ae.Code {
		case admin.CodeInvalid:
			status = http.StatusBadRequest
		case admin.CodeNotFound:
			status = http.StatusNotFound
		case admin.CodeConflict:
			status = http.StatusConflict
		case admin.CodeUnauthorized:
			status = http.StatusUnauthorized
		case admin.CodeRateLimited:
			status = http.StatusTooManyRequests
		}
		writeUIAPIError(w, status, string(ae.Code), ae.Message)
		return
	}
	s.log.Error("ui api request failed", "route", route, "err", err)
	writeUIAPIError(w, http.StatusInternalServerError, "internal", "internal error")
}

func decodeUIJSON(w http.ResponseWriter, r *http.Request, dst any) bool {
	return decodeUIJSONBody(w, r, dst, true)
}

func decodeUIJSONBody(w http.ResponseWriter, r *http.Request, dst any, required bool) bool {
	if r.Body == nil {
		if !required {
			return true
		}
		writeUIAPIError(w, http.StatusBadRequest, string(admin.CodeInvalid), "request body is required")
		return false
	}
	body, err := io.ReadAll(http.MaxBytesReader(nil, r.Body, maxUIAPIBody))
	if err != nil {
		writeUIAPIError(w, http.StatusBadRequest, string(admin.CodeInvalid), fmt.Sprintf("request body is over %d bytes", maxUIAPIBody))
		return false
	}
	if len(bytes.TrimSpace(body)) == 0 {
		if !required {
			return true
		}
		writeUIAPIError(w, http.StatusBadRequest, string(admin.CodeInvalid), "request body is required")
		return false
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		writeUIAPIError(w, http.StatusBadRequest, string(admin.CodeInvalid), "invalid request body: "+err.Error())
		return false
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		writeUIAPIError(w, http.StatusBadRequest, string(admin.CodeInvalid), "request body holds more than one JSON value")
		return false
	}
	return true
}

func writeUIAPIError(w http.ResponseWriter, status int, code, message string) {
	writeUIJSON(w, status, struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}{
		Error: struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		}{Code: code, Message: message},
	})
}

func writeUIJSON(w http.ResponseWriter, status int, v any) {
	b, err := json.Marshal(v)
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(append(b, '\n'))
}

// apiStreams tracks open /ui/api/stream connections (stubbed for Slice 3c).
type apiStreams struct {
	mu         sync.Mutex
	perSession int
	inAll      int
	stopped    bool
	open       map[*apiStreamEntry]struct{}
}

type apiStreamEntry struct {
	sessionID string
	end       context.CancelFunc
}

func (st *apiStreams) stopAll() {
	st.mu.Lock()
	defer st.mu.Unlock()
	st.stopped = true
	for entry := range st.open {
		entry.end()
	}
}
