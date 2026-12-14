package dashboard

import (
	"context"
	"crypto/rand"
	"embed"
	"errors"
	"io"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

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
	"Cross-Origin-Embedder-Policy": "require-corp",
	"Permissions-Policy":           "camera=(), geolocation=(), microphone=(), payment=(), usb=()",
	"Cache-Control":                "no-store",
}

// dashboardAuth is the shell's access to the admin service: signing in and out
// and checking a session.
type dashboardAuth interface {
	CheckDashboardLoginLink(string) bool
	SignInWithDashboardLink(context.Context, string, []string, string) (string, error)
	SignInWithAdminToken(context.Context, string, []string, string) (string, error)
	CheckDashboardSession(context.Context, []string, string) (admin.DashboardSession, error)
	PeekDashboardSession(context.Context, []string, string) (admin.DashboardSession, error)
	SignOutDashboard(context.Context, admin.DashboardSession) error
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

// dashboardAdmin is the dashboard's entire access to the admin service: a fixed
// list of commands, which a test holds it to. Each section names the commands
// its pages need in an interface of its own, in its own file.
type dashboardAdmin interface {
	dashboardAuth
	browserAuthAdmin
	watchAdmin
	attentionAdmin
	keysAdmin
	upstreamsAdmin
	feedAdmin
	auditAdmin
}

// Server serves the dashboard on its one origin.
type Server struct {
	origin      Origin
	auth        dashboardAdmin
	log         *slog.Logger
	now         func() time.Time
	static      string
	crossOrigin *http.CrossOriginProtection
	clientIP    func(*http.Request) string
	failures    pasteFailures
	// runKey is made at each start. Each signed-in page gets a key derived
	// from it, with which the aliveness route proves it is the same run.
	runKey     [32]byte
	streams    streams
	apiStreams apiStreams
	uiAPIMu    sync.RWMutex
	uiAPIs     []mountedUIAPI
	uiAPIMux   *http.ServeMux
	// refusals are those of unpriced models, which Needs attention shows.
	refusals refusals
	sections []section
	routes   []route
	demo     *Demo
	// riskOf says why a key is at risk. It is admin.KeyRisks; a test makes it fail.
	riskOf func(admin.Key, bool, time.Time) ([]admin.KeyRisk, error)
	// demoOpened says the operator of the demo has opened an incident.
	demoOpened atomic.Bool
	reactSPA   bool
	spaFS      fs.FS
}

// Options supplies the logger, the clock and the connection address policy.
type Options struct {
	Log *slog.Logger
	// Now is the time pages count relative times from.
	Now func() time.Time
	// ClientIP resolves the browser address. By default, only the peer is used.
	ClientIP func(*http.Request) string
	// Demo is set by kman demo, and only by it.
	Demo *Demo
	// ReactSPA switches /ui/* from the legacy templ dashboard to the embedded React SPA.
	ReactSPA bool
	spaFS    fs.FS
}

// New makes a dashboard with an asset path and a page-proof key unique to this
// run.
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
		origin: origin, auth: auth, log: opts.Log, now: opts.Now, static: "/ui/static/" + rand.Text() + "/",
		crossOrigin: http.NewCrossOriginProtection(), clientIP: opts.ClientIP,
		failures: pasteFailures{log: opts.Log}, demo: opts.Demo,
		reactSPA: opts.ReactSPA, spaFS: spaFS,
		streams: streams{perSession: streamsPerSession, inAll: streamsInAll}, apiStreams: apiStreams{perSession: uiAPIStreamsPerSession, inAll: uiAPIStreamsInAll}, riskOf: admin.KeyRisks,
	}
	rand.Read(s.runKey[:])
	s.uiAPIMux = s.newUIAPIMux()
	s.routes = shellRoutes()
	// The rail shows the sections in this order.
	s.register(s.attentionSection())
	s.register(s.keysSection())
	s.register(s.upstreamsSection())
	s.register(s.feedSection())
	s.register(s.auditSection())
	return s
}

// Close ends the live streams and logs the refused pastes that are still
// uncounted. Call it once the listeners have stopped.
func (s *Server) Close() {
	s.StopStreams()
	s.failures.flush()
}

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
		if r.URL.Path == "/ui/api" || strings.HasPrefix(r.URL.Path, "/ui/api/") {
			s.serveUIAPI(w, r)
			return
		}
		if r.URL.Path == "/ui" || strings.HasPrefix(r.URL.Path, "/ui/") {
			if s.reactSPA {
				s.serveSPA(w, r)
				return
			}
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
	loginPath   = "/ui/login"  // the paste form
	linkPath    = "/ui/login/" // followed by a login link's token
	staticPath  = "/ui/static/"
	logoutPath  = "/ui/logout"
	alivePath   = "/ui/alive"   // proves the server is the run that made a page
	sessionPath = "/ui/session" // says whether the session is live
	streamPath  = "/ui/stream"  // a page's live updates
)

type route struct {
	path   string
	prefix bool
	public bool // needs no session
	signIn bool // clears what the browser cached for the origin
	// quiet marks a request a page makes by itself, which does not renew the
	// session.
	quiet bool
	// logsPost marks a route whose handler logs its own POSTs.
	logsPost bool
	methods  []string
	handle   func(*Server, http.ResponseWriter, *http.Request, admin.DashboardSession)
}

var reads = []string{"GET", "HEAD"}

// shellRoutes are the routes that belong to no section. Every route, a
// section's included, passes through the same checks. The last of these covers
// unknown paths, so future deep links can still return to the sign-in page.
func shellRoutes() []route {
	return []route{
		{path: loginPath, public: true, signIn: true, logsPost: true, methods: []string{"GET", "HEAD", "POST"}, handle: (*Server).paste},
		{path: linkPath, prefix: true, public: true, signIn: true, methods: []string{"GET", "HEAD", "POST"}, handle: (*Server).link},
		{path: staticPath, prefix: true, public: true, methods: reads, handle: (*Server).asset},
		{path: alivePath, public: true, methods: reads, handle: (*Server).alive},
		{path: logoutPath, methods: []string{"POST"}, handle: (*Server).logout},
		{path: sessionPath, quiet: true, methods: reads, handle: (*Server).sessionCheck},
		{path: streamPath, quiet: true, methods: []string{"GET"}, handle: (*Server).stream},
		{path: "/ui/", prefix: true, methods: reads, handle: (*Server).missing},
	}
}

// match is the route of a request. Among the routes of its path, one that takes
// its method is chosen first, so that a change may share a pane's path; then one
// that names the path exactly; then the one with the longest prefix of it. The
// order of registration is no matter.
func (s *Server) match(method, path string) route {
	var best route
	bestRank := -1
	for _, rt := range s.routes {
		if path != rt.path && !(rt.prefix && strings.HasPrefix(path, rt.path)) {
			continue
		}
		rank := 2 * len(rt.path)
		if !rt.prefix {
			rank = 1 << 20
		}
		if slices.Contains(rt.methods, method) {
			rank += 1 << 21
		}
		if rank > bestRank {
			best, bestRank = rt, rank
		}
	}
	if bestRank < 0 {
		panic("dashboard path has no route")
	}
	return best
}

func (s *Server) serve(w http.ResponseWriter, r *http.Request) {
	setHeaders(w)
	r = r.WithContext(withDemo(withClock(r.Context(), s.now), s.demo))
	rt := s.match(r.Method, r.URL.Path)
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
	// Only a request that passed the checks clears what the browser holds: a
	// page of another site could otherwise make it do so with an image.
	if rt.signIn {
		clearSite(w)
	}
	var session admin.DashboardSession
	if !rt.public {
		var err error
		check := s.auth.CheckDashboardSession
		if rt.quiet {
			check = s.auth.PeekDashboardSession
		}
		session, err = check(r.Context(), s.cookies(r), s.clientIP(r))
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
	contentType := staticFiles[name]
	if !ok || contentType == "" {
		http.NotFound(w, r)
		return
	}
	data, err := staticFile(name)
	if err != nil {
		s.internalError(w, staticPath)
		return
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	if r.Method != http.MethodHead {
		w.Write(data)
	}
}
