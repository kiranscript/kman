package dashboard

import (
	"context"
	"crypto/rand"
	"embed"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"github.com/kiranscript/kman/internal/admin"
)

//go:embed static
var assets embed.FS

const csp = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; worker-src 'none'; base-uri 'none'; frame-ancestors 'none'"

var headers = map[string]string{
	"Content-Security-Policy":      csp,
	"X-Frame-Options":              "DENY",
	"X-Content-Type-Options":       "nosniff",
	"Referrer-Policy":              "same-origin",
	"Cross-Origin-Opener-Policy":   "same-origin",
	"Cross-Origin-Resource-Policy": "same-origin",
	"Permissions-Policy":           "camera=(), geolocation=(), microphone=(), payment=(), usb=()",
	"Cache-Control":                "no-store",
}

// dashboardAuth is the shell's entire access to the admin service.
type dashboardAuth interface {
	CheckDashboardLoginLink(string) bool
	SignInWithDashboardLink(context.Context, string, []string, string) (string, error)
	SignInWithAdminToken(context.Context, string, []string, string) (string, error)
	CheckDashboardSession(context.Context, []string, string) (admin.DashboardSession, error)
	SignOutDashboard(context.Context, admin.DashboardSession) error
}

// Server serves the dashboard on its one origin.
type Server struct {
	origin      Origin
	auth        dashboardAuth
	log         *slog.Logger
	static      string
	crossOrigin *http.CrossOriginProtection
	clientIP    func(*http.Request) string
	failures    pasteFailures
}

// Options supplies the logger and connection address policy.
type Options struct {
	Log *slog.Logger
	// ClientIP resolves the browser address. By default, only the peer is used.
	ClientIP func(*http.Request) string
}

// New makes a dashboard with an asset path unique to this run.
func New(origin Origin, auth dashboardAuth, opts Options) *Server {
	if opts.Log == nil {
		opts.Log = slog.New(slog.DiscardHandler)
	}
	if opts.ClientIP == nil {
		opts.ClientIP = func(r *http.Request) string {
			host, _, _ := net.SplitHostPort(r.RemoteAddr)
			return host
		}
	}
	return &Server{
		origin: origin, auth: auth, log: opts.Log, static: "/ui/static/" + rand.Text() + "/",
		crossOrigin: http.NewCrossOriginProtection(), clientIP: opts.ClientIP,
		failures: pasteFailures{log: opts.Log},
	}
}

// Close logs the refused pastes that are still uncounted. Call it once the
// listeners have stopped.
func (s *Server) Close() { s.failures.flush() }

// Wrap intercepts worker updates on the entire listener and serves /ui without
// a ServeMux path redirect, so a malformed login path never ends up in Location.
func (s *Server) Wrap(other http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.EqualFold(r.Header.Get("Service-Worker"), "script") {
			setHeaders(w)
			s.log.Info("dashboard request", "route", "service-worker")
			w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
			w.Header().Set("Service-Worker-Allowed", "/")
			io.WriteString(w, "self.addEventListener('install', () => self.skipWaiting());\nself.addEventListener('activate', event => event.waitUntil(self.registration.unregister()));\n")
			return
		}
		if r.URL.Path == "/ui" || strings.HasPrefix(r.URL.Path, "/ui/") {
			s.serve(w, r)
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

const (
	loginPath = "/ui/login"  // the paste form
	linkPath  = "/ui/login/" // followed by a login link's token
)

type route struct {
	path   string
	prefix bool
	public bool // needs no session
	signIn bool // clears what the browser cached for the origin
	// logsPost marks a route whose handler logs its own POSTs.
	logsPost bool
	methods  []string
	handle   func(*Server, http.ResponseWriter, *http.Request, admin.DashboardSession)
}

// Each entry passes through the same checks. The final entry covers unknown
// paths so future deep links can still return to the sign-in page.
var routes = []route{
	{path: loginPath, public: true, signIn: true, logsPost: true, methods: []string{"GET", "HEAD", "POST"}, handle: (*Server).paste},
	{path: linkPath, prefix: true, public: true, signIn: true, methods: []string{"GET", "HEAD", "POST"}, handle: (*Server).link},
	{path: "/ui/static/", prefix: true, public: true, methods: []string{"GET", "HEAD"}, handle: (*Server).asset},
	{path: "/ui/logout", methods: []string{"POST"}, handle: (*Server).logout},
	{path: "/ui", methods: []string{"GET", "HEAD"}, handle: (*Server).home},
	{path: "/ui/", methods: []string{"GET", "HEAD"}, handle: (*Server).home},
	{path: "/ui/", prefix: true, methods: []string{"GET", "HEAD"}, handle: (*Server).missing},
}

func match(path string) route {
	for _, rt := range routes {
		if path == rt.path || (rt.prefix && strings.HasPrefix(path, rt.path)) {
			return rt
		}
	}
	panic("dashboard path has no route")
}

func (s *Server) serve(w http.ResponseWriter, r *http.Request) {
	setHeaders(w)
	rt := match(r.URL.Path)
	if !rt.logsPost || r.Method != http.MethodPost {
		s.log.Info("dashboard request", "route", rt.path)
	}
	if !s.origin.matches(r.Host) {
		host, _ := hostPort(r.Host, s.origin.Scheme)
		if !loopbackHost(host) {
			http.Error(w, "Misdirected Request", http.StatusMisdirectedRequest)
		} else if r.Method != http.MethodGet {
			methodNotAllowed(w, []string{"GET"})
		} else {
			s.page(w, r, http.StatusOK, pageData{kind: pageOrigin, origin: s.origin.String() + "/ui/"})
		}
		return
	}
	if rt.signIn {
		clearSite(w)
	}
	if r.Method != "GET" && r.Method != "HEAD" && r.Method != "POST" {
		methodNotAllowed(w, rt.methods)
		return
	}
	site := r.Header.Get("Sec-Fetch-Site")
	navigation := topLevel(r)
	if (site == "same-site" || site == "cross-site") && !((r.Method == "GET" || r.Method == "HEAD") && navigation) {
		http.Error(w, "Cross-origin request refused", http.StatusForbidden)
		return
	}
	if s.crossOrigin.Check(r) != nil || !s.postMatchesOrigin(r) {
		http.Error(w, "Cross-origin request refused", http.StatusForbidden)
		return
	}
	var session admin.DashboardSession
	if !rt.public {
		var err error
		session, err = s.auth.CheckDashboardSession(r.Context(), s.cookies(r), s.clientIP(r))
		if err != nil {
			if !unauthorized(err) {
				s.internalError(w, rt.path)
				return
			}
			if r.Method == "GET" && navigation {
				if site != "" && site != "same-origin" {
					s.page(w, r, http.StatusOK, pageData{kind: pageReload})
				} else {
					clearSite(w)
					s.page(w, r, http.StatusOK, pageData{kind: pagePaste, next: returnPath(r.URL.Path)})
				}
				return
			}
			w.Header().Set("Kman-Session", "ended")
			http.Error(w, "Session ended", http.StatusUnauthorized)
			return
		}
		r = r.WithContext(admin.WithCaller(r.Context(), session.Caller))
	}
	if !slices.Contains(rt.methods, r.Method) {
		methodNotAllowed(w, rt.methods)
		return
	}
	rt.handle(s, w, r, session)
}

func (s *Server) postMatchesOrigin(r *http.Request) bool {
	if r.Method != http.MethodPost {
		return true
	}
	if origin := r.Header.Get("Origin"); origin != "" {
		return s.origin.matchesOrigin(origin)
	}
	return s.origin.Scheme == "http" || r.TLS != nil
}

func topLevel(r *http.Request) bool {
	mode, dest := r.Header.Get("Sec-Fetch-Mode"), r.Header.Get("Sec-Fetch-Dest")
	return (mode == "navigate" && dest == "document") ||
		(mode == "" && dest == "" && r.Header.Get("Sec-Fetch-Site") == "" &&
			strings.Contains(r.Header.Get("Accept"), "text/html") && r.Header.Get("HX-Request") == "")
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
	http.SetCookie(w, &http.Cookie{Name: s.origin.cookieName(), Value: value, Path: "/",
		Secure: s.origin.Scheme == "https", HttpOnly: true, SameSite: http.SameSiteStrictMode, MaxAge: maxAge})
}

func returnPath(next string) string {
	if admin.ValidDashboardPath(next) {
		return next
	}
	return "/ui/"
}

func unauthorized(err error) bool {
	var ae *admin.Error
	return errors.As(err, &ae) && ae.Code == admin.CodeUnauthorized
}

func (s *Server) internalError(w http.ResponseWriter, route string) {
	s.log.Error("dashboard request failed", "route", route)
	http.Error(w, "Dashboard request failed", http.StatusInternalServerError)
}

func (s *Server) asset(w http.ResponseWriter, r *http.Request, _ admin.DashboardSession) {
	name, ok := strings.CutPrefix(r.URL.Path, s.static)
	if !ok || !slices.Contains([]string{"dashboard.css", "htmx.min.js", "htmx-sse.js", "reload.js"}, name) {
		http.NotFound(w, r)
		return
	}
	data, err := assets.ReadFile("static/" + name)
	if err != nil {
		s.internalError(w, "/ui/static/")
		return
	}
	if strings.HasSuffix(name, ".css") {
		w.Header().Set("Content-Type", "text/css; charset=utf-8")
	} else {
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
	}
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	if r.Method != http.MethodHead {
		w.Write(data)
	}
}

func (s *Server) missing(w http.ResponseWriter, r *http.Request, _ admin.DashboardSession) {
	s.page(w, r, http.StatusNotFound, pageData{kind: pageMissing})
}
