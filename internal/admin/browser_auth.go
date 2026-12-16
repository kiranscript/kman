package admin

import (
	"context"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"golang.org/x/crypto/argon2"

	"github.com/kiranscript/kman/internal/events"
	"github.com/kiranscript/kman/internal/store"
)

// Setup token purposes.
const (
	SetupPurposeSetup = store.SetupPurposeSetup
	SetupPurposeReset = store.SetupPurposeReset
)

// Production Argon2id defaults and operator password limits.
const (
	DefaultArgonTime    uint32 = 3
	DefaultArgonMemory  uint32 = 64 * 1024
	DefaultArgonThreads uint8  = 1

	argonSaltLen = 16
	argonKeyLen  = 32

	minOperatorPasswordRunes = 12
	maxOperatorPasswordBytes = 1024

	setupTokenLifetime         = time.Hour
	browserSessionIdle         = 12 * time.Hour
	browserSessionLifetime     = 7 * 24 * time.Hour
	browserSessionRemembered   = 30 * 24 * time.Hour
	browserStepUpWindow        = 5 * time.Minute
	maxLoginFailuresBeforeWait = 3
	baseLoginBackoff           = time.Second
	maxLoginBackoff            = 5 * time.Minute
	loginFailureWindow         = 15 * time.Minute
	maxTrackedLoginIPs         = 4096
)

// Argon2Params configures Argon2id key derivation for operator passwords.
// Zero fields fall back to the production defaults.
type Argon2Params struct {
	Time    uint32
	Memory  uint32
	Threads uint8
}

func (p Argon2Params) withDefaults() Argon2Params {
	if p.Time == 0 {
		p.Time = DefaultArgonTime
	}
	if p.Memory == 0 {
		p.Memory = DefaultArgonMemory
	}
	if p.Threads == 0 {
		p.Threads = DefaultArgonThreads
	}
	return p
}

// AuthStatus describes the public browser authentication state.
type AuthStatus struct {
	NeedsSetup bool `json:"needs_setup"`
}

// SetupToken describes a one-time onboarding or password-reset token.
// Token is populated only when created by CreateSetupToken.
type SetupToken struct {
	ID        string    `json:"id"`
	Token     string    `json:"token,omitempty"`
	Purpose   string    `json:"purpose"`
	CreatedAt time.Time `json:"created_at"`
	ExpiresAt time.Time `json:"expires_at"`
}

// BrowserSession identifies a persistent dashboard session.
type BrowserSession struct {
	ID            string     `json:"id"`
	Caller        Caller     `json:"-"`
	CreatedAt     time.Time  `json:"created_at"`
	LastUsedAt    time.Time  `json:"last_used_at"`
	IdleUntil     time.Time  `json:"idle_until"`
	ExpiresAt     time.Time  `json:"expires_at"`
	Remembered    bool       `json:"remembered"`
	ElevatedUntil *time.Time `json:"elevated_until,omitempty"`
	Client        string     `json:"client"`
	ClientIP      string     `json:"client_ip"`
	Current       bool       `json:"current,omitempty"`
	ended         <-chan struct{}
}

// Ended returns a channel closed when the session is revoked or otherwise ended.
func (s BrowserSession) Ended() <-chan struct{} { return s.ended }

// IsElevated reports whether the session currently holds an active step-up elevation at now.
func (s BrowserSession) IsElevated(now time.Time) bool {
	return s.ElevatedUntil != nil && now.Before(*s.ElevatedUntil)
}

// CreatedBrowserSession pairs a newly created session with its raw cookie secret.
type CreatedBrowserSession struct {
	Token   string         `json:"-"`
	Session BrowserSession `json:"session"`
}

// BrowserSessionList lists active browser sessions.
type BrowserSessionList struct {
	Sessions []BrowserSession `json:"sessions"`
}

type setupTokenAudit struct {
	ID              string    `json:"id"`
	Purpose         string    `json:"purpose"`
	ExpiresAt       time.Time `json:"expires_at"`
	RevokedSessions int       `json:"revoked_sessions,omitempty"`
}

type setupCompleteAudit struct {
	Purpose         string `json:"purpose"`
	SessionID       string `json:"session_id"`
	RevokedSessions int    `json:"revoked_sessions,omitempty"`
}

type browserSessionAudit struct {
	ID         string    `json:"id"`
	Remembered bool      `json:"remembered,omitempty"`
	Client     string    `json:"client,omitempty"`
	ExpiresAt  time.Time `json:"expires_at,omitempty"`
}

// NeedsOperatorSetup reports whether no operator password has been configured yet.
func (s *Service) NeedsOperatorSetup(ctx context.Context) (bool, error) {
	var has bool
	err := s.store.Do(ctx, func(tx *store.Tx) (err error) {
		has, err = tx.HasOperatorPassword()
		return err
	})
	if err != nil {
		return false, err
	}
	return !has, nil
}

// AuthStatus returns whether the install requires initial operator password setup.
func (s *Service) AuthStatus(ctx context.Context) (AuthStatus, error) {
	needs, err := s.NeedsOperatorSetup(ctx)
	if err != nil {
		return AuthStatus{}, err
	}
	return AuthStatus{NeedsSetup: needs}, nil
}

// CreateSetupToken mints a single-use setup or password-reset token and audits it.
func (s *Service) CreateSetupToken(ctx context.Context, purpose string) (SetupToken, error) {
	if purpose != SetupPurposeSetup && purpose != SetupPurposeReset {
		return SetupToken{}, errorf(CodeInvalid, "invalid setup token purpose %q: use setup or reset", purpose)
	}
	secret, hash, err := s.dashboardSecret()
	if err != nil {
		return SetupToken{}, err
	}
	ctx = withFallbackCaller(ctx, Caller{Actor: "system:" + purpose})
	var out SetupToken
	var revokedIDs []string
	err = s.command(ctx, func(tx *store.Tx, now time.Time) ([]audit, error) {
		now = now.UTC().Truncate(time.Millisecond)
		if purpose == SetupPurposeSetup {
			has, err := tx.HasOperatorPassword()
			if err != nil {
				return nil, err
			}
			if has {
				return nil, errorf(CodeConflict, "operator password is already configured")
			}
		}
		if purpose == SetupPurposeReset {
			var err error
			revokedIDs, err = tx.RevokeAllDashboardSessions(now)
			if err != nil {
				return nil, err
			}
		}
		if _, err := tx.DeleteExpiredSetupTokens(now); err != nil {
			return nil, err
		}
		row, err := tx.CreateSetupToken(store.SetupToken{
			TokenHash: hash[:],
			Purpose:   purpose,
			CreatedAt: now,
			ExpiresAt: now.Add(setupTokenLifetime),
		})
		if err != nil {
			return nil, err
		}
		out = SetupToken{
			ID:        row.ID,
			Token:     secret,
			Purpose:   row.Purpose,
			CreatedAt: row.CreatedAt,
			ExpiresAt: row.ExpiresAt,
		}
		return []audit{{
			action: "dashboard.setup_token",
			kind:   "setup_token",
			id:     row.ID,
			after:  setupTokenAudit{ID: row.ID, Purpose: row.Purpose, ExpiresAt: row.ExpiresAt, RevokedSessions: len(revokedIDs)},
		}}, nil
	})
	if err != nil {
		return SetupToken{}, err
	}
	if purpose == SetupPurposeReset {
		s.browserHub.endAllExcept("")
		s.browserHub.endMany(revokedIDs)
	}
	return out, nil
}

// CheckSetupToken validates a setup or reset token without consuming it.
func (s *Service) CheckSetupToken(ctx context.Context, raw string) (SetupToken, error) {
	hash, ok := dashboardSecretHash(raw)
	if !ok {
		return SetupToken{}, errInvalidSetupToken
	}
	now := s.nowUTC()
	var out SetupToken
	err := s.store.Do(ctx, func(tx *store.Tx) error {
		st, err := validSetupToken(tx, hash[:], now)
		if err != nil {
			return err
		}
		out = SetupToken{
			ID:        st.ID,
			Purpose:   st.Purpose,
			CreatedAt: st.CreatedAt,
			ExpiresAt: st.ExpiresAt,
		}
		return nil
	})
	if err != nil {
		return SetupToken{}, err
	}
	return out, nil
}

// CompleteSetup consumes raw once, sets the operator password using Argon2id,
// invalidates prior sessions when purpose == "reset", and starts a new browser session.
func (s *Service) CompleteSetup(ctx context.Context, raw, password, client, ip string) (CreatedBrowserSession, error) {
	hash, ok := dashboardSecretHash(raw)
	if !ok {
		return CreatedBrowserSession{}, errInvalidSetupToken
	}
	now := s.nowUTC()
	var checked store.SetupToken
	if err := s.store.Do(ctx, func(tx *store.Tx) (err error) {
		checked, err = validSetupToken(tx, hash[:], now)
		return err
	}); err != nil {
		return CreatedBrowserSession{}, err
	}
	if err := validateOperatorPassword(password); err != nil {
		return CreatedBrowserSession{}, err
	}
	authRecord, err := s.hashOperatorPassword(password, now)
	if err != nil {
		return CreatedBrowserSession{}, err
	}
	sessionSecret, sessionHash, err := s.dashboardSecret()
	if err != nil {
		return CreatedBrowserSession{}, err
	}
	reducedClient := events.ClientOf(client)
	ctx = WithCaller(ctx, Caller{Actor: "operator", ClientIP: ip})

	var created store.DashboardSession
	var revokedIDs []string
	var expiredIDs []string
	var purpose string
	var ended <-chan struct{}
	err = s.command(ctx, func(tx *store.Tx, txNow time.Time) ([]audit, error) {
		txNow = txNow.UTC().Truncate(time.Millisecond)
		st, err := tx.ConsumeSetupToken(checked.ID, txNow)
		if errors.Is(err, store.ErrNotFound) {
			return nil, errInvalidSetupToken
		}
		if err != nil {
			return nil, err
		}
		purpose = st.Purpose
		if st.Purpose == SetupPurposeSetup {
			has, err := tx.HasOperatorPassword()
			if err != nil {
				return nil, err
			}
			if has {
				return nil, errInvalidSetupToken
			}
		}
		if _, err := tx.ConsumePendingSetupTokens(txNow); err != nil {
			return nil, err
		}
		authRecord.CreatedAt = txNow
		authRecord.UpdatedAt = txNow
		if _, err := tx.SetOperatorAuth(authRecord); err != nil {
			return nil, err
		}
		if st.Purpose == SetupPurposeReset {
			revokedIDs, err = tx.RevokeAllDashboardSessions(txNow)
			if err != nil {
				return nil, err
			}
		}
		expiredIDs, err = tx.DeleteExpiredDashboardSessions(txNow)
		if err != nil {
			return nil, err
		}
		created, err = tx.CreateDashboardSession(store.DashboardSession{
			TokenHash:  sessionHash[:],
			CreatedAt:  txNow,
			LastUsedAt: txNow,
			IdleUntil:  txNow.Add(browserSessionIdle),
			ExpiresAt:  txNow.Add(browserSessionLifetime),
			Remembered: false,
			Client:     reducedClient,
			ClientIP:   ip,
		})
		if err != nil {
			return nil, err
		}
		ended = s.browserHub.watch(created.ID)
		return []audit{{
			action: "dashboard.setup_complete",
			kind:   "operator",
			id:     "operator",
			after:  setupCompleteAudit{Purpose: st.Purpose, SessionID: created.ID, RevokedSessions: len(revokedIDs)},
		}}, nil
	})
	if err != nil {
		return CreatedBrowserSession{}, err
	}
	if purpose == SetupPurposeReset {
		s.browserHub.endAllExcept(created.ID)
	}
	s.browserHub.endMany(revokedIDs)
	s.browserHub.endMany(expiredIDs)
	s.loginLimiter.resetAll()
	return CreatedBrowserSession{
		Token:   sessionSecret,
		Session: browserSessionDTO(created, Caller{Actor: "operator", ClientIP: ip}, false, ended),
	}, nil
}

var errInvalidSetupToken = errorf(CodeUnauthorized, "setup token is invalid, expired, or already used")

func validSetupToken(tx *store.Tx, hash []byte, now time.Time) (store.SetupToken, error) {
	st, err := tx.SetupTokenByHash(hash)
	if errors.Is(err, store.ErrNotFound) {
		return store.SetupToken{}, errInvalidSetupToken
	}
	if err != nil {
		return store.SetupToken{}, err
	}
	if !st.ConsumedAt.IsZero() || !now.Before(st.ExpiresAt) {
		return store.SetupToken{}, errInvalidSetupToken
	}
	if st.Purpose == SetupPurposeSetup {
		has, err := tx.HasOperatorPassword()
		if err != nil {
			return store.SetupToken{}, err
		}
		if has {
			return store.SetupToken{}, errInvalidSetupToken
		}
	}
	return st, nil
}

func (s *Service) nowUTC() time.Time {
	return s.now().UTC().Truncate(time.Millisecond)
}

func withFallbackCaller(ctx context.Context, fallback Caller) context.Context {
	if _, err := caller(ctx); err == nil {
		return ctx
	}
	return WithCaller(ctx, fallback)
}

func validateOperatorPassword(password string) error {
	if !utf8.ValidString(password) {
		return errorf(CodeInvalid, "password must be valid UTF-8")
	}
	if utf8.RuneCountInString(password) < minOperatorPasswordRunes {
		return errorf(CodeInvalid, "password must be at least %d characters", minOperatorPasswordRunes)
	}
	if len(password) > maxOperatorPasswordBytes {
		return errorf(CodeInvalid, "password must be at most %d bytes", maxOperatorPasswordBytes)
	}
	return nil
}

func (s *Service) hashOperatorPassword(password string, now time.Time) (store.OperatorAuth, error) {
	params := s.argon2.withDefaults()
	salt := make([]byte, argonSaltLen)
	if _, err := io.ReadFull(s.rand, salt); err != nil {
		return store.OperatorAuth{}, err
	}
	derived := argon2.IDKey([]byte(password), salt, params.Time, params.Memory, params.Threads, argonKeyLen)
	phc := fmt.Sprintf("$argon2id$v=%d$m=%d,t=%d,p=%d$%s$%s",
		argon2.Version,
		params.Memory,
		params.Time,
		params.Threads,
		base64.RawStdEncoding.EncodeToString(salt),
		base64.RawStdEncoding.EncodeToString(derived),
	)
	return store.OperatorAuth{
		PasswordHash: phc,
		ArgonTime:    int(params.Time),
		ArgonMemory:  int(params.Memory),
		ArgonThreads: int(params.Threads),
		CreatedAt:    now,
		UpdatedAt:    now,
	}, nil
}

func verifyOperatorPassword(password string, auth store.OperatorAuth) bool {
	if len(password) == 0 || len(password) > maxOperatorPasswordBytes {
		return false
	}
	parts := strings.Split(auth.PasswordHash, "$")
	if len(parts) != 6 || parts[0] != "" || parts[1] != "argon2id" {
		return false
	}
	var version int
	if _, err := fmt.Sscanf(parts[2], "v=%d", &version); err != nil || version != argon2.Version {
		return false
	}
	var mem, timeCost uint32
	var threads uint8
	if _, err := fmt.Sscanf(parts[3], "m=%d,t=%d,p=%d", &mem, &timeCost, &threads); err != nil {
		return false
	}
	if mem < 8 || timeCost < 1 || threads < 1 {
		return false
	}
	salt, err := base64.RawStdEncoding.Strict().DecodeString(parts[4])
	if err != nil || len(salt) < 8 {
		return false
	}
	want, err := base64.RawStdEncoding.Strict().DecodeString(parts[5])
	if err != nil || len(want) == 0 {
		return false
	}
	got := argon2.IDKey([]byte(password), salt, timeCost, mem, threads, uint32(len(want)))
	return subtle.ConstantTimeCompare(got, want) == 1
}

func browserSessionDTO(s store.DashboardSession, caller Caller, current bool, ended <-chan struct{}) BrowserSession {
	return BrowserSession{
		ID:            s.ID,
		Caller:        caller,
		CreatedAt:     s.CreatedAt,
		LastUsedAt:    s.LastUsedAt,
		IdleUntil:     s.IdleUntil,
		ExpiresAt:     s.ExpiresAt,
		Remembered:    s.Remembered,
		ElevatedUntil: timePtr(s.ElevatedUntil),
		Client:        s.Client,
		ClientIP:      s.ClientIP,
		Current:       current,
		ended:         ended,
	}
}

type browserSessionHub struct {
	mu       sync.Mutex
	channels map[string]chan struct{}
}

func newBrowserSessionHub() *browserSessionHub {
	return &browserSessionHub{channels: make(map[string]chan struct{})}
}

func (h *browserSessionHub) watch(id string) <-chan struct{} {
	h.mu.Lock()
	defer h.mu.Unlock()
	ch, ok := h.channels[id]
	if !ok {
		ch = make(chan struct{})
		h.channels[id] = ch
	}
	return ch
}

func (h *browserSessionHub) end(id string) {
	if id == "" {
		return
	}
	h.mu.Lock()
	ch, ok := h.channels[id]
	if ok {
		delete(h.channels, id)
	}
	h.mu.Unlock()
	if ok {
		close(ch)
	}
}

func (h *browserSessionHub) endMany(ids []string) {
	if len(ids) == 0 {
		return
	}
	h.mu.Lock()
	var toClose []chan struct{}
	for _, id := range ids {
		if ch, ok := h.channels[id]; ok {
			delete(h.channels, id)
			toClose = append(toClose, ch)
		}
	}
	h.mu.Unlock()
	for _, ch := range toClose {
		close(ch)
	}
}

func (h *browserSessionHub) endAllExcept(keepID string) {
	h.mu.Lock()
	var toClose []chan struct{}
	for id, ch := range h.channels {
		if id == keepID {
			continue
		}
		delete(h.channels, id)
		toClose = append(toClose, ch)
	}
	h.mu.Unlock()
	for _, ch := range toClose {
		close(ch)
	}
}

type loginBackoff struct {
	mu     sync.Mutex
	perIP  map[string]failureState
	global failureState
}

type failureState struct {
	count       int
	lastFailure time.Time
	lockedUntil time.Time
}

func newLoginBackoff() *loginBackoff {
	return &loginBackoff{perIP: make(map[string]failureState)}
}

func (b *loginBackoff) check(ip string, now time.Time) (time.Duration, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	until := b.global.lockedUntil
	if st, ok := b.perIP[ip]; ok && st.lockedUntil.After(until) {
		until = st.lockedUntil
	}
	if now.Before(until) {
		return until.Sub(now), false
	}
	return 0, true
}

func (b *loginBackoff) fail(ip string, now time.Time) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.global = recordFailure(b.global, now)
	st := recordFailure(b.perIP[ip], now)
	if len(b.perIP) >= maxTrackedLoginIPs {
		b.evictExpiredLocked(now)
	}
	b.perIP[ip] = st
}

func recordFailure(st failureState, now time.Time) failureState {
	if !st.lastFailure.IsZero() && !now.Before(st.lockedUntil) && now.Sub(st.lastFailure) >= loginFailureWindow {
		st = failureState{}
	}
	st.count++
	st.lastFailure = now
	if st.count >= maxLoginFailuresBeforeWait {
		shift := min(st.count-maxLoginFailuresBeforeWait, 10)
		delay := baseLoginBackoff << shift
		if delay > maxLoginBackoff {
			delay = maxLoginBackoff
		}
		st.lockedUntil = now.Add(delay)
	}
	return st
}

func (b *loginBackoff) evictExpiredLocked(now time.Time) {
	for k, st := range b.perIP {
		if !now.Before(st.lockedUntil) && now.Sub(st.lastFailure) >= loginFailureWindow {
			delete(b.perIP, k)
		}
	}
	if len(b.perIP) >= maxTrackedLoginIPs {
		for k := range b.perIP {
			delete(b.perIP, k)
			if len(b.perIP) < maxTrackedLoginIPs {
				break
			}
		}
	}
}

func (b *loginBackoff) succeed(ip string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.global = failureState{}
	delete(b.perIP, ip)
}

func (b *loginBackoff) resetAll() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.global = failureState{}
	clear(b.perIP)
}

var errBrowserSessionEnded = errorf(CodeUnauthorized, "dashboard session ended or invalid")

// LoginWithPassword verifies the operator password with constant-time Argon2id,
// enforces per-IP and global exponential backoff after 3 failed attempts,
// persists a new revocable browser session (7d or 30d absolute, 12h idle),
// and records an audit entry.
func (s *Service) LoginWithPassword(ctx context.Context, password string, remember bool, client, ip string) (CreatedBrowserSession, error) {
	now := s.nowUTC()
	if retryAfter, ok := s.loginLimiter.check(ip, now); !ok {
		return CreatedBrowserSession{}, &RateLimitError{
			RetryAfter: retryAfter,
			Message:    fmt.Sprintf("too many failed login attempts; retry after %s", retryAfter.String()),
		}
	}
	var auth store.OperatorAuth
	err := s.store.Do(ctx, func(tx *store.Tx) (err error) {
		auth, err = tx.OperatorAuth()
		return err
	})
	if errors.Is(err, store.ErrNotFound) {
		return CreatedBrowserSession{}, errorf(CodeConflict, "operator password is not configured; complete initial setup first")
	}
	if err != nil {
		return CreatedBrowserSession{}, err
	}

	callerCtx := WithCaller(ctx, Caller{Actor: "operator", ClientIP: ip})
	if !verifyOperatorPassword(password, auth) {
		s.loginLimiter.fail(ip, now)
		if err := s.command(callerCtx, func(tx *store.Tx, _ time.Time) ([]audit, error) {
			return []audit{{action: "dashboard.password_login_failed", kind: "operator", id: "operator"}}, nil
		}); err != nil {
			return CreatedBrowserSession{}, err
		}
		return CreatedBrowserSession{}, errorf(CodeUnauthorized, "invalid password")
	}

	s.loginLimiter.succeed(ip)
	return s.issueBrowserSession(callerCtx, "dashboard.password_login", remember, client, ip)
}

// CreateDemoSession issues a persistent browser session when Demo mode is
// enabled on the Service, refusing non-demo installs with CodeNotFound.
func (s *Service) CreateDemoSession(ctx context.Context, client, ip string) (CreatedBrowserSession, error) {
	if !s.demo {
		return CreatedBrowserSession{}, errorf(CodeNotFound, "demo mode is not enabled")
	}
	callerCtx := WithCaller(ctx, Caller{Actor: "operator", ClientIP: ip})
	return s.issueBrowserSession(callerCtx, "dashboard.demo_login", false, client, ip)
}

func (s *Service) issueBrowserSession(callerCtx context.Context, auditAction string, remember bool, client, ip string) (CreatedBrowserSession, error) {
	sessionSecret, sessionHash, err := s.dashboardSecret()
	if err != nil {
		return CreatedBrowserSession{}, err
	}
	reducedClient := events.ClientOf(client)
	lifetime := browserSessionLifetime
	if remember {
		lifetime = browserSessionRemembered
	}

	var created store.DashboardSession
	var expiredIDs []string
	var ended <-chan struct{}
	err = s.command(callerCtx, func(tx *store.Tx, txNow time.Time) ([]audit, error) {
		txNow = txNow.UTC().Truncate(time.Millisecond)
		expiredIDs, err = tx.DeleteExpiredDashboardSessions(txNow)
		if err != nil {
			return nil, err
		}
		created, err = tx.CreateDashboardSession(store.DashboardSession{
			TokenHash:  sessionHash[:],
			CreatedAt:  txNow,
			LastUsedAt: txNow,
			IdleUntil:  txNow.Add(browserSessionIdle),
			ExpiresAt:  txNow.Add(lifetime),
			Remembered: remember,
			Client:     reducedClient,
			ClientIP:   ip,
		})
		if err != nil {
			return nil, err
		}
		ended = s.browserHub.watch(created.ID)
		return []audit{{
			action: auditAction,
			kind:   "dashboard_session",
			id:     created.ID,
			after:  browserSessionAudit{ID: created.ID, Remembered: remember, Client: reducedClient, ExpiresAt: created.ExpiresAt},
		}}, nil
	})
	if err != nil {
		return CreatedBrowserSession{}, err
	}
	s.browserHub.endMany(expiredIDs)
	return CreatedBrowserSession{
		Token:   sessionSecret,
		Session: browserSessionDTO(created, Caller{Actor: "operator", ClientIP: ip}, false, ended),
	}, nil
}

// CheckBrowserSession validates the first matching session cookie among at most
// eight and renews its idle timeout (last_used_at and idle_until).
func (s *Service) CheckBrowserSession(ctx context.Context, cookies []string, ip string) (BrowserSession, error) {
	return s.browserSession(ctx, cookies, ip, true)
}

// PeekBrowserSession validates the first matching session cookie without
// renewing its idle window, for background requests such as the SSE stream.
func (s *Service) PeekBrowserSession(ctx context.Context, cookies []string, ip string) (BrowserSession, error) {
	return s.browserSession(ctx, cookies, ip, false)
}

func (s *Service) browserSession(ctx context.Context, cookies []string, ip string, renew bool) (BrowserSession, error) {
	now := s.nowUTC()
	for _, cookie := range triedCookies(cookies) {
		hash, valid := dashboardSecretHash(cookie)
		if !valid {
			continue
		}
		var out BrowserSession
		var found bool
		err := s.store.Do(ctx, func(tx *store.Tx) error {
			row, err := tx.DashboardSessionByHash(hash[:])
			if errors.Is(err, store.ErrNotFound) {
				return nil
			}
			if err != nil {
				return err
			}
			if !row.RevokedAt.IsZero() || !now.Before(row.ExpiresAt) || !now.Before(row.IdleUntil) {
				s.browserHub.end(row.ID)
				return nil
			}
			if renew {
				row, err = tx.TouchDashboardSession(row.ID, now, now.Add(browserSessionIdle))
				if errors.Is(err, store.ErrNotFound) {
					s.browserHub.end(row.ID)
					return nil
				}
				if err != nil {
					return err
				}
			}
			ch := s.browserHub.watch(row.ID)
			out = browserSessionDTO(row, Caller{Actor: "operator", ClientIP: ip}, false, ch)
			found = true
			return nil
		})
		if err != nil {
			return BrowserSession{}, err
		}
		if found {
			return out, nil
		}
	}
	return BrowserSession{}, errBrowserSessionEnded
}

// LogoutBrowserSession revokes session and immediately closes its Ended channel.
// It is idempotent if the session was already revoked or expired.
func (s *Service) LogoutBrowserSession(ctx context.Context, session BrowserSession) error {
	if session.ID == "" {
		return errBrowserSessionEnded
	}
	err := s.command(withFallbackCaller(ctx, session.Caller), func(tx *store.Tx, txNow time.Time) ([]audit, error) {
		txNow = txNow.UTC().Truncate(time.Millisecond)
		if _, err := tx.RevokeDashboardSession(session.ID, txNow); err != nil {
			if errors.Is(err, store.ErrNotFound) {
				return nil, nil
			}
			return nil, err
		}
		return []audit{{action: "dashboard.logout", kind: "dashboard_session", id: session.ID}}, nil
	})
	if err != nil {
		return err
	}
	s.browserHub.end(session.ID)
	return nil
}

// ListBrowserSessions returns all active (non-revoked, unexpired) browser
// sessions, marking the row matching currentSessionID as Current.
func (s *Service) ListBrowserSessions(ctx context.Context, currentSessionID string) (BrowserSessionList, error) {
	now := s.nowUTC()
	out := BrowserSessionList{Sessions: []BrowserSession{}}
	err := s.read(ctx, func(tx *store.Tx) error {
		rows, err := tx.ListActiveDashboardSessions(now)
		if err != nil {
			return err
		}
		for _, r := range rows {
			out.Sessions = append(out.Sessions, browserSessionDTO(r, Caller{Actor: "operator"}, currentSessionID != "" && r.ID == currentSessionID, nil))
		}
		return nil
	})
	return out, err
}

// RevokeBrowserSession revokes the browser session targetID and immediately
// closes any active stream watching its Ended channel.
func (s *Service) RevokeBrowserSession(ctx context.Context, targetID string) (BrowserSession, error) {
	if targetID == "" {
		return BrowserSession{}, errorf(CodeInvalid, "session id is required")
	}
	var row store.DashboardSession
	err := s.command(ctx, func(tx *store.Tx, txNow time.Time) ([]audit, error) {
		txNow = txNow.UTC().Truncate(time.Millisecond)
		var err error
		row, err = tx.RevokeDashboardSession(targetID, txNow)
		if err != nil {
			return nil, fromStore(err, "dashboard session "+targetID)
		}
		return []audit{{action: "dashboard.session_revoke", kind: "dashboard_session", id: row.ID}}, nil
	})
	if err != nil {
		return BrowserSession{}, err
	}
	s.browserHub.end(row.ID)
	return browserSessionDTO(row, Caller{Actor: "operator"}, false, nil), nil
}

// RevokeAllBrowserSessions revokes all active browser sessions, closes every
// active session-ended channel, and returns how many rows were revoked.
func (s *Service) RevokeAllBrowserSessions(ctx context.Context) (int, error) {
	var count int
	err := s.command(ctx, func(tx *store.Tx, txNow time.Time) ([]audit, error) {
		txNow = txNow.UTC().Truncate(time.Millisecond)
		ids, err := tx.RevokeAllDashboardSessions(txNow)
		if err != nil {
			return nil, err
		}
		count = len(ids)
		return []audit{{
			action: "dashboard.session_revoke_all",
			kind:   "dashboard_session",
			id:     "all",
			after: struct {
				Revoked int `json:"revoked"`
			}{Revoked: count},
		}}, nil
	})
	if err != nil {
		return 0, err
	}
	s.browserHub.endAllExcept("")
	return count, nil
}

// StepUpWithPassword verifies password and grants a 5-minute step-up elevation
// window (elevated_until = now + 5m) on session.
func (s *Service) StepUpWithPassword(ctx context.Context, session BrowserSession, password string) (BrowserSession, error) {
	now := s.nowUTC()
	if err := s.verifySessionPassword(ctx, session, password, now, "invalid password"); err != nil {
		return BrowserSession{}, err
	}
	var updated store.DashboardSession
	var ch <-chan struct{}
	err := s.command(withFallbackCaller(ctx, session.Caller), func(tx *store.Tx, txNow time.Time) ([]audit, error) {
		txNow = txNow.UTC().Truncate(time.Millisecond)
		if _, err := s.requireActiveBrowserSession(tx, session.ID, txNow); err != nil {
			return nil, err
		}
		var err error
		updated, err = tx.ElevateDashboardSession(session.ID, txNow.Add(browserStepUpWindow))
		if errors.Is(err, store.ErrNotFound) {
			s.browserHub.end(session.ID)
			return nil, errBrowserSessionEnded
		}
		if err != nil {
			return nil, err
		}
		ch = s.browserHub.watch(updated.ID)
		return []audit{{
			action: "dashboard.step_up",
			kind:   "dashboard_session",
			id:     updated.ID,
			after: struct {
				ElevatedUntil time.Time `json:"elevated_until"`
			}{ElevatedUntil: updated.ElevatedUntil},
		}}, nil
	})
	if err != nil {
		return BrowserSession{}, err
	}
	s.loginLimiter.succeed(session.Caller.ClientIP)
	return browserSessionDTO(updated, session.Caller, false, ch), nil
}

// ChangeOperatorPassword verifies currentPassword, updates the Argon2id operator
// password hash, consumes pending setup tokens, and revokes all other sessions.
func (s *Service) ChangeOperatorPassword(ctx context.Context, currentSession BrowserSession, currentPassword, newPassword string) error {
	if err := validateOperatorPassword(newPassword); err != nil {
		return err
	}
	now := s.nowUTC()
	if err := s.verifySessionPassword(ctx, currentSession, currentPassword, now, "current password is incorrect"); err != nil {
		return err
	}
	authRecord, err := s.hashOperatorPassword(newPassword, now)
	if err != nil {
		return err
	}
	var revokedIDs []string
	err = s.command(withFallbackCaller(ctx, currentSession.Caller), func(tx *store.Tx, txNow time.Time) ([]audit, error) {
		txNow = txNow.UTC().Truncate(time.Millisecond)
		if _, err := s.requireActiveBrowserSession(tx, currentSession.ID, txNow); err != nil {
			return nil, err
		}
		authRecord.CreatedAt = txNow
		authRecord.UpdatedAt = txNow
		if _, err := tx.SetOperatorAuth(authRecord); err != nil {
			return nil, err
		}
		var err error
		revokedIDs, err = tx.RevokeOtherDashboardSessions(currentSession.ID, txNow)
		if err != nil {
			return nil, err
		}
		if _, err := tx.ConsumePendingSetupTokens(txNow); err != nil {
			return nil, err
		}
		return []audit{{
			action: "dashboard.password_change",
			kind:   "operator",
			id:     "operator",
			after: struct {
				RevokedOtherSessions int `json:"revoked_other_sessions"`
			}{RevokedOtherSessions: len(revokedIDs)},
		}}, nil
	})
	if err != nil {
		return err
	}
	s.loginLimiter.succeed(currentSession.Caller.ClientIP)
	s.browserHub.endMany(revokedIDs)
	return nil
}

func (s *Service) verifySessionPassword(ctx context.Context, session BrowserSession, password string, now time.Time, invalidMsg string) error {
	if session.ID == "" {
		return errBrowserSessionEnded
	}
	ip := session.Caller.ClientIP
	if retryAfter, ok := s.loginLimiter.check(ip, now); !ok {
		return &RateLimitError{
			RetryAfter: retryAfter,
			Message:    fmt.Sprintf("too many failed login attempts; retry after %s", retryAfter.String()),
		}
	}
	var auth store.OperatorAuth
	err := s.store.Do(ctx, func(tx *store.Tx) error {
		if _, err := s.requireActiveBrowserSession(tx, session.ID, now); err != nil {
			return err
		}
		var err error
		auth, err = tx.OperatorAuth()
		if errors.Is(err, store.ErrNotFound) {
			return errorf(CodeConflict, "operator password is not configured; complete initial setup first")
		}
		return err
	})
	if err != nil {
		return err
	}
	if !verifyOperatorPassword(password, auth) {
		s.loginLimiter.fail(ip, now)
		return errorf(CodeUnauthorized, "%s", invalidMsg)
	}
	return nil
}

func (s *Service) requireActiveBrowserSession(tx *store.Tx, id string, now time.Time) (store.DashboardSession, error) {
	row, err := tx.DashboardSession(id)
	if errors.Is(err, store.ErrNotFound) {
		s.browserHub.end(id)
		return store.DashboardSession{}, errBrowserSessionEnded
	}
	if err != nil {
		return store.DashboardSession{}, err
	}
	if !row.RevokedAt.IsZero() || !now.Before(row.ExpiresAt) || !now.Before(row.IdleUntil) {
		s.browserHub.end(id)
		return store.DashboardSession{}, errBrowserSessionEnded
	}
	return row, nil
}
