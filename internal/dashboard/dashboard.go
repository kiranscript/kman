package dashboard

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

const csp = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; worker-src 'none'; base-uri 'none'; frame-ancestors 'none'"

var headers = map[string]string{
	"Content-Security-Policy":      csp,
	"X-Frame-Options":              "DENY",
	"X-Content-Type-Options":       "nosniff",
	"Referrer-Policy":              "same-origin",
	"Cross-Origin-Opener-Policy":   "same-origin",
	"Cross-Origin-Resource-Policy": "same-origin",
	"Cross-Origin-Embedder-Policy": "require-corp",
	"Permissions-Policy":           "camera=(), geolocation=(), microphone=(), payment=(), usb=()",
	"Cache-Control":                "no-store",
}

// browserAuthAdmin is the persistent browser-auth surface used by /ui/api/*.
type browserAuthAdmin interface {
	AuthStatus(context.Context) (admin.AuthStatus, error)
	CheckSetupToken(context.Context, string) (admin.SetupToken, error)
	CompleteSetup(context.Context, string, string, string, string) (admin.CreatedBrowserSession, error)
	LoginWithPassword(context.Context, string, bool, string, string) (admin.CreatedBrowserSession, error)
	CreateDemoSession(context.Context, string, string) (admin.CreatedBrowserSession, error)
	CheckBrowserSession(context.Context, []string, string) (admin.BrowserSession, error)
	PeekBrowserSession(context.Context, []string, string) (admin.BrowserSession, error)
	LogoutBrowserSession(context.Context, admin.BrowserSession) error
	ListBrowserSessions(context.Context, string) (admin.BrowserSessionList, error)
	RevokeBrowserSession(context.Context, string) (admin.BrowserSession, error)
	RevokeAllBrowserSessions(context.Context) (int, error)
	StepUpWithPassword(context.Context, admin.BrowserSession, string) (admin.BrowserSession, error)
	ChangeOperatorPassword(context.Context, admin.BrowserSession, string, string) error
}

// streamAdmin is the watch surface used by /ui/api/stream.
type streamAdmin interface {
	WatchChanges(context.Context) (<-chan struct{}, error)
	WatchEvents(context.Context, admin.EventStreamQuery) (admin.EventStream, error)
}

// dashboardAdmin is the dashboard's entire direct access to the admin service:
// a fixed list of methods, enforced by gates_test.go.
type dashboardAdmin interface {
	browserAuthAdmin
	streamAdmin
}

// Server serves the embedded React SPA dashboard and /ui/api/* on its one origin.
type Server struct {
	origin      Origin
	auth        dashboardAdmin
	log         *slog.Logger
	now         func() time.Time
	crossOrigin *http.CrossOriginProtection
	clientIP    func(*http.Request) string
	apiStreams  apiStreams
	uiAPIMu     sync.RWMutex
	uiAPIs      []mountedUIAPI
	uiAPIMux    *http.ServeMux
	demo        *Demo
	spaFS       fs.FS
}

// Options supplies the logger, the clock and the connection address policy.
type Options struct {
	Log *slog.Logger
	// Now is the current time used for step-up expiry checks.
	Now func() time.Time
	// ClientIP resolves the browser address. By default, only the peer is used.
	ClientIP func(*http.Request) string
	// Demo is set by kman demo, and only by it.
	Demo  *Demo
	spaFS fs.FS
}

// New makes a dashboard server serving the embedded React SPA and /ui/api/*.
func New(origin Origin, auth dashboardAdmin, opts Options) *Server {
	if opts.Log == nil {
		opts.Log = slog.New(slog.DiscardHandler)
	}
	if opts.Now == nil {
		opts.Now = func() time.Time { return time.Time{} }
	}
	if opts.ClientIP == nil {
		opts.ClientIP = func(r *http.Request) string {
			host, _, _ := net.SplitHostPort(r.RemoteAddr)
			return host
		}
	}
	spaFS := opts.spaFS
	if spaFS == nil {
		if sub, err := fs.Sub(spaDist, "spadist"); err == nil {
			spaFS = sub
		}
	}
	s := &Server{
		origin:      origin,
		auth:        auth,
		log:         opts.Log,
		now:         opts.Now,
		crossOrigin: http.NewCrossOriginProtection(),
		clientIP:    opts.ClientIP,
		demo:        opts.Demo,
		spaFS:       spaFS,
		apiStreams:  apiStreams{perSession: uiAPIStreamsPerSession, inAll: uiAPIStreamsInAll},
	}
	s.uiAPIMux = s.newUIAPIMux()
	return s
}

// StopStreams ends every active /ui/api/stream connection and refuses new ones.
// kman serve calls it before shutting down listeners so streams close promptly.
func (s *Server) StopStreams() {
	s.apiStreams.stopAll()
}

// Close ends active streams. Call it once the listeners have stopped.
func (s *Server) Close() {
	s.StopStreams()
}

// Wrap intercepts worker updates on the entire listener and serves /ui/* and /ui/api/*.
func (s *Server) Wrap(other http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.EqualFold(r.Header.Get("Service-Worker"), "script") {
			setHeaders(w)
			s.log.Info("dashboard request", "route", "service-worker")
			w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
			w.Header().Set("Service-Worker-Allowed", "/")
			_, _ = io.WriteString(w, "self.addEventListener('install', () => self.skipWaiting());\nself.addEventListener('activate', event => event.waitUntil(self.registration.unregister()));\n")
			return
		}
		if r.URL.Path == "/ui/api" || strings.HasPrefix(r.URL.Path, "/ui/api/") {
			s.serveUIAPI(w, r)
			return
		}
		if r.URL.Path == "/ui" || strings.HasPrefix(r.URL.Path, "/ui/") {
			s.serveSPA(w, r)
			return
		}
		other.ServeHTTP(w, r)
	})
}

func setHeaders(w http.ResponseWriter) {
	for k, v := range headers {
		w.Header().Set(k, v)
	}
}

var reads = []string{"GET", "HEAD"}

func topLevel(r *http.Request) bool {
	mode, dest := r.Header.Get("Sec-Fetch-Mode"), r.Header.Get("Sec-Fetch-Dest")
	return (mode == "navigate" && dest == "document") ||
		(mode == "" && dest == "" && r.Header.Get("Sec-Fetch-Site") == "" &&
			strings.Contains(r.Header.Get("Accept"), "text/html"))
}

func methodNotAllowed(w http.ResponseWriter, methods []string) {
	w.Header().Set("Allow", strings.Join(methods, ", "))
	http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
}

func clearSite(w http.ResponseWriter) {
	w.Header().Set("Clear-Site-Data", `"cache", "storage"`)
}

// cookies returns every value sent under the session cookie's name. The admin
// service bounds how many it tries.
func (s *Server) cookies(r *http.Request) []string {
	var values []string
	for _, c := range r.CookiesNamed(s.origin.cookieName()) {
		values = append(values, c.Value)
	}
	return values
}

func (s *Server) cookie(w http.ResponseWriter, value string, maxAge int) {
	http.SetCookie(w, &http.Cookie{
		Name:     s.origin.cookieName(),
		Value:    value,
		Path:     "/",
		Secure:   s.origin.Scheme == "https",
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
		MaxAge:   maxAge,
	})
}

func unauthorized(err error) bool {
	var ae *admin.Error
	return errors.As(err, &ae) && ae.Code == admin.CodeUnauthorized
}

func (s *Server) internalError(w http.ResponseWriter, route string) {
	s.log.Error("dashboard request failed", "route", route)
	http.Error(w, "Dashboard request failed", http.StatusInternalServerError)
}
