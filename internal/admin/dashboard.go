package admin

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"io"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/kiranscript/kman/internal/store"
	"github.com/kiranscript/kman/internal/token"
)

const (
	loginLinkLifetime = time.Minute
	sessionIdle       = 12 * time.Hour
	sessionLifetime   = 7 * 24 * time.Hour
	loginLinkLimit    = 16
	sessionLimit      = 32
)

// dashboardCookieLimit bounds how many session cookies a request can try.
const dashboardCookieLimit = 8

type dashboardCredentials struct {
	mu       sync.Mutex
	links    map[token.Hash]dashboardCredential
	sessions map[token.Hash]dashboardCredential
	sequence uint64
}

type dashboardCredential struct {
	name          string
	tokenHash     token.Hash
	created, used time.Time
	sequence      uint64
	// ended is closed when a session is ended. Links have none.
	ended chan struct{}
}

// DashboardSession identifies a live session and its caller for this request.
type DashboardSession struct {
	Caller Caller
	id     token.Hash
	ended  <-chan struct{}
}

// ID names the session without holding its cookie. Two checks that selected
// one session return one ID.
func (s DashboardSession) ID() [32]byte { return s.id }

// Ended is closed when the session is ended: by sign-out, by a new sign-in
// from its browser, by its admin token's rotation or revocation, or when a
// check finds that it timed out. Timing out closes nothing by itself.
func (s DashboardSession) Ended() <-chan struct{} { return s.ended }

type adminTokenProofKey struct{}

// WithAdminTokenProof carries the hash of the token that authenticated a
// request. A command that binds something to that token, such as a login link,
// verifies the hash in its audit transaction.
func WithAdminTokenProof(ctx context.Context, secret string) context.Context {
	hash, ok := adminTokenHash(secret)
	if !ok {
		return ctx
	}
	return context.WithValue(ctx, adminTokenProofKey{}, hash)
}

func adminTokenHash(secret string) (token.Hash, bool) {
	t, err := token.Parse(secret)
	if err != nil || t.Kind != token.AdminToken {
		return token.Hash{}, false
	}
	return t.Hash, true
}

// CreateDashboardLoginLinkRequest asks for a link with an optional return path.
type CreateDashboardLoginLinkRequest struct {
	Next string `json:"next,omitempty" doc:"A return path under /ui/. An invalid path returns to /ui/."`
}

// DashboardLoginLink is returned once, with the port for an optional SSH tunnel.
type DashboardLoginLink struct {
	URL        string `json:"url" doc:"A single-use sign-in URL, valid for 60 seconds. Keep it secret."`
	ListenPort string `json:"listen_port" doc:"The dashboard listener port, for an SSH tunnel."`
}

// dashboardServed says serve has bound a dashboard to sign in to.
func (s *Service) dashboardServed() bool {
	if s.dashboardOrigin == nil {
		return false
	}
	origin, _ := s.dashboardOrigin()
	return origin != ""
}

// CreateDashboardLoginLink binds a link to the exact token used to mint it.
func (s *Service) CreateDashboardLoginLink(ctx context.Context, req CreateDashboardLoginLinkRequest) (DashboardLoginLink, error) {
	c, err := caller(ctx)
	if err != nil {
		return DashboardLoginLink{}, err
	}
	hash, ok := ctx.Value(adminTokenProofKey{}).(token.Hash)
	if !ok {
		return DashboardLoginLink{}, errUnauthorized
	}
	var origin, port string
	if s.dashboardOrigin != nil {
		origin, port = s.dashboardOrigin()
	}
	if origin == "" {
		return DashboardLoginLink{}, errorf(CodeNotFound, "the dashboard is not served")
	}
	d := &s.dashboard
	d.mu.Lock()
	defer d.mu.Unlock()
	secret, id, err := s.dashboardSecret()
	if err != nil {
		return DashboardLoginLink{}, err
	}
	binding := dashboardCredential{name: c.Actor, tokenHash: hash}
	at, err := s.auditDashboard(ctx, "dashboard.login_link", binding)
	if err != nil {
		return DashboardLoginLink{}, err
	}
	d.insert(d.links, id, binding, at, loginLinkLimit, loginLinkLifetime, loginLinkLifetime)
	link := origin + "/ui/login/" + secret
	if req.Next != "/ui/" && ValidDashboardPath(req.Next) {
		link += "?" + url.Values{"next": {req.Next}}.Encode()
	}
	return DashboardLoginLink{URL: link, ListenPort: port}, nil
}

// CheckDashboardLoginLink checks a link without consuming it. Rotations and
// revocations remove outstanding links under the same lock.
func (s *Service) CheckDashboardLoginLink(secret string) bool {
	d := &s.dashboard
	d.mu.Lock()
	defer d.mu.Unlock()
	_, _, ok := d.link(secret, s.now())
	return ok
}

func (d *dashboardCredentials) link(secret string, now time.Time) (token.Hash, dashboardCredential, bool) {
	id, ok := dashboardSecretHash(secret)
	if !ok {
		return id, dashboardCredential{}, false
	}
	l, ok := d.links[id]
	return id, l, ok && now.Sub(l.created) < loginLinkLifetime
}

// SignInWithDashboardLink spends the link and starts a new session.
func (s *Service) SignInWithDashboardLink(ctx context.Context, secret string, cookies []string, ip string) (string, error) {
	d := &s.dashboard
	d.mu.Lock()
	defer d.mu.Unlock()
	id, l, ok := d.link(secret, s.now())
	if !ok {
		return "", errUnauthorized
	}
	session, err := s.signInDashboard(ctx, d, l, cookies, ip)
	if err == nil {
		delete(d.links, id)
	}
	return session, err
}

// SignInWithAdminToken verifies the pasted token as the admin API does.
func (s *Service) SignInWithAdminToken(ctx context.Context, secret string, cookies []string, ip string) (string, error) {
	secret = strings.TrimSpace(secret)
	name, err := s.Authenticate(ctx, secret)
	if err != nil {
		return "", err
	}
	hash, ok := adminTokenHash(secret)
	if !ok {
		return "", errUnauthorized
	}
	d := &s.dashboard
	d.mu.Lock()
	defer d.mu.Unlock()
	return s.signInDashboard(ctx, d, dashboardCredential{name: name, tokenHash: hash}, cookies, ip)
}

func (s *Service) signInDashboard(ctx context.Context, d *dashboardCredentials, binding dashboardCredential, cookies []string, ip string) (string, error) {
	value, id, err := s.dashboardSecret()
	if err != nil {
		return "", err
	}
	ctx = WithCaller(ctx, Caller{Actor: binding.name, ClientIP: ip})
	at, err := s.auditDashboard(ctx, "dashboard.sign_in", binding)
	if err != nil {
		return "", err
	}
	// A browser may have duplicate names from different paths. End every
	// session it presented for this origin when replacing its cookie.
	for _, cookie := range triedCookies(cookies) {
		if old, ok := dashboardSecretHash(cookie); ok {
			d.end(old)
		}
	}
	binding.ended = make(chan struct{})
	d.insert(d.sessions, id, binding, at, sessionLimit, sessionLifetime, sessionIdle)
	return value, nil
}

// CheckDashboardSession selects the first live cookie among at most eight, for
// a request of the operator's own, which renews the session.
func (s *Service) CheckDashboardSession(ctx context.Context, cookies []string, ip string) (DashboardSession, error) {
	return s.dashboardSession(ctx, cookies, ip, true)
}

// PeekDashboardSession is CheckDashboardSession for a request a page makes by
// itself, such as its live stream: it does not renew the session, so that a tab
// left open still goes idle.
func (s *Service) PeekDashboardSession(ctx context.Context, cookies []string, ip string) (DashboardSession, error) {
	return s.dashboardSession(ctx, cookies, ip, false)
}

func (s *Service) dashboardSession(ctx context.Context, cookies []string, ip string, renew bool) (DashboardSession, error) {
	d := &s.dashboard
	d.mu.Lock()
	defer d.mu.Unlock()
	now := s.now()
	for _, cookie := range triedCookies(cookies) {
		id, valid := dashboardSecretHash(cookie)
		if !valid {
			continue
		}
		binding, ok := d.sessions[id]
		if !ok {
			continue
		}
		if expired(binding, now, sessionLifetime, sessionIdle) {
			d.end(id)
			continue
		}
		err := s.store.Do(ctx, func(tx *store.Tx) error { return liveDashboardToken(tx, binding) })
		if errors.Is(err, errUnauthorized) {
			d.end(id)
			continue
		}
		if err != nil {
			return DashboardSession{}, err
		}
		if renew {
			binding.used = now
			d.sessions[id] = binding
		}
		return DashboardSession{Caller: Caller{Actor: binding.name, ClientIP: ip}, id: id, ended: binding.ended}, nil
	}
	return DashboardSession{}, errUnauthorized
}

func triedCookies(cookies []string) []string {
	return cookies[:min(dashboardCookieLimit, len(cookies))]
}

// SignOutDashboard ends the session selected for the request.
func (s *Service) SignOutDashboard(ctx context.Context, session DashboardSession) error {
	d := &s.dashboard
	d.mu.Lock()
	defer d.mu.Unlock()
	binding, ok := d.sessions[session.id]
	if !ok {
		return nil // another request already ended it
	}
	if _, err := s.auditDashboard(WithCaller(ctx, session.Caller), "dashboard.sign_out", binding); err != nil {
		return err
	}
	d.end(session.id)
	return nil
}

// end ends one session. It is called with mu held.
func (d *dashboardCredentials) end(id token.Hash) {
	if e, ok := d.sessions[id]; ok {
		close(e.ended)
		delete(d.sessions, id)
	}
}

func (s *Service) auditDashboard(ctx context.Context, action string, binding dashboardCredential) (time.Time, error) {
	var at time.Time
	err := s.command(ctx, func(tx *store.Tx, now time.Time) ([]audit, error) {
		if err := liveDashboardToken(tx, binding); err != nil {
			return nil, err
		}
		at = now
		return []audit{{action: action, kind: "admin_token", id: binding.name}}, nil
	})
	return at, err
}

func liveDashboardToken(tx *store.Tx, binding dashboardCredential) error {
	t, err := tx.AdminTokenByName(binding.name)
	if errors.Is(err, store.ErrNotFound) {
		return errUnauthorized
	}
	if err != nil {
		return err
	}
	if !t.RevokedAt.IsZero() || !binding.tokenHash.Equal(token.Hash(t.Hash)) {
		return errUnauthorized
	}
	return nil
}

func (s *Service) dashboardSecret() (string, token.Hash, error) {
	var raw [32]byte
	if _, err := io.ReadFull(s.rand, raw[:]); err != nil {
		return "", token.Hash{}, err
	}
	return base64.RawURLEncoding.EncodeToString(raw[:]), sha256.Sum256(raw[:]), nil
}

func dashboardSecretHash(value string) (token.Hash, bool) {
	if len(value) != 43 || strings.ContainsAny(value, "\r\n") {
		return token.Hash{}, false
	}
	var raw [32]byte
	n, err := base64.RawURLEncoding.Strict().Decode(raw[:], []byte(value))
	if err != nil || n != len(raw) {
		return token.Hash{}, false
	}
	return sha256.Sum256(raw[:]), true
}

func expired(e dashboardCredential, now time.Time, lifetime, idle time.Duration) bool {
	return now.Sub(e.created) >= lifetime || now.Sub(e.used) >= idle
}

func (d *dashboardCredentials) insert(entries map[token.Hash]dashboardCredential, id token.Hash, binding dashboardCredential, now time.Time, limit int, lifetime, idle time.Duration) {
	drop := func(id token.Hash) {
		if e := entries[id]; e.ended != nil {
			close(e.ended)
		}
		delete(entries, id)
	}
	var oldest token.Hash
	var oldestSequence uint64
	count := 0
	for hash, e := range entries {
		if expired(e, now, lifetime, idle) {
			drop(hash)
		} else if e.name == binding.name {
			count++
			if oldestSequence == 0 || e.sequence < oldestSequence {
				oldest, oldestSequence = hash, e.sequence
			}
		}
	}
	if count >= limit {
		drop(oldest)
	}
	d.sequence++
	binding.created, binding.used, binding.sequence = now, now, d.sequence
	entries[id] = binding
}

func (d *dashboardCredentials) endForToken(name string) {
	for id, e := range d.sessions {
		if e.name == name {
			d.end(id)
		}
	}
	for id, e := range d.links {
		if e.name == name {
			delete(d.links, id)
		}
	}
}

func (d *dashboardCredentials) endAll() {
	d.mu.Lock()
	defer d.mu.Unlock()
	for id := range d.sessions {
		d.end(id)
	}
	clear(d.links)
}
