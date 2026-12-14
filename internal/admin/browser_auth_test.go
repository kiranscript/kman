package admin_test

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

type browserInstall struct {
	dir    string
	store  *store.Store
	svc    *admin.Service
	now    time.Time
	argon2 admin.Argon2Params
}

func newBrowserInstall(t *testing.T, argon2 admin.Argon2Params) *browserInstall {
	t.Helper()
	b := &browserInstall{
		dir:    t.TempDir(),
		now:    t0,
		argon2: argon2,
	}
	st, err := store.Open(context.Background(), store.Options{Dir: b.dir, Now: b.now})
	if err != nil {
		t.Fatal(err)
	}
	b.store = st
	t.Cleanup(func() { _ = b.store.Close() })
	b.reopenService()
	return b
}

func (b *browserInstall) reopenService() {
	b.svc = admin.New(admin.Options{
		Store:  b.store,
		Now:    func() time.Time { return b.now },
		Argon2: b.argon2,
	})
}

func (b *browserInstall) reopenStoreAndService(t *testing.T) {
	t.Helper()
	if err := b.store.Close(); err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(context.Background(), store.Options{Dir: b.dir, Now: b.now})
	if err != nil {
		t.Fatal(err)
	}
	b.store = st
	b.reopenService()
}

func fastArgon2() admin.Argon2Params {
	return admin.Argon2Params{Time: 1, Memory: 64, Threads: 1}
}

func TestSetupPendingAndSetupTokenLifecycle(t *testing.T) {
	b := newBrowserInstall(t, fastArgon2())
	ctx := context.Background()

	needs, err := b.svc.NeedsOperatorSetup(ctx)
	if err != nil || !needs {
		t.Fatalf("NeedsOperatorSetup = %v, %v; want true, nil", needs, err)
	}
	status, err := b.svc.AuthStatus(ctx)
	if err != nil || !status.NeedsSetup {
		t.Fatalf("AuthStatus = %+v, %v; want NeedsSetup=true", status, err)
	}

	if _, err := b.svc.CreateSetupToken(ctx, "bogus"); code(err) != admin.CodeInvalid {
		t.Errorf("CreateSetupToken(bogus) = %v, want invalid", err)
	}

	tok, err := b.svc.CreateSetupToken(as("system:init"), admin.SetupPurposeSetup)
	if err != nil {
		t.Fatalf("CreateSetupToken: %v", err)
	}
	if !strings.HasPrefix(tok.ID, "st_") || len(tok.Token) != 43 || tok.Purpose != admin.SetupPurposeSetup || !tok.ExpiresAt.Equal(t0.Add(time.Hour)) {
		t.Fatalf("SetupToken = %+v", tok)
	}

	// Non-consuming check works repeatedly.
	for range 2 {
		checked, err := b.svc.CheckSetupToken(ctx, tok.Token)
		if err != nil || checked.ID != tok.ID || checked.Purpose != admin.SetupPurposeSetup || checked.Token != "" {
			t.Fatalf("CheckSetupToken = %+v, %v; want valid non-secret match", checked, err)
		}
	}
	if _, err := b.svc.CheckSetupToken(ctx, "not-a-valid-token"); code(err) != admin.CodeUnauthorized {
		t.Errorf("CheckSetupToken(bad) = %v, want unauthorized", err)
	}

	// Too-short or too-long password leaves token unconsumed.
	if _, err := b.svc.CompleteSetup(ctx, tok.Token, "short-11-ch", "curl/8.5.0", "127.0.0.1"); code(err) != admin.CodeInvalid {
		t.Errorf("short password = %v, want invalid", err)
	}
	if _, err := b.svc.CompleteSetup(ctx, tok.Token, strings.Repeat("a", 1025), "curl/8.5.0", "127.0.0.1"); code(err) != admin.CodeInvalid {
		t.Errorf("overlong password = %v, want invalid", err)
	}
	if _, err := b.svc.CheckSetupToken(ctx, tok.Token); err != nil {
		t.Fatalf("CheckSetupToken after invalid password failed: %v", err)
	}

	// Complete setup with valid 12-char password (including multi-byte UTF-8).
	created, err := b.svc.CompleteSetup(ctx, tok.Token, "correct-horse-battery", "curl/8.5.0", "127.0.0.1")
	if err != nil {
		t.Fatalf("CompleteSetup: %v", err)
	}
	if len(created.Token) != 43 || !strings.HasPrefix(created.Session.ID, "ds_") ||
		created.Session.Client != "curl/8" || created.Session.ClientIP != "127.0.0.1" {
		t.Fatalf("CreatedBrowserSession = %+v", created)
	}

	// NeedsOperatorSetup is now false.
	needs, err = b.svc.NeedsOperatorSetup(ctx)
	if err != nil || needs {
		t.Fatalf("NeedsOperatorSetup after setup = %v, %v; want false", needs, err)
	}

	// Token cannot be reused or checked after consumption, nor can another "setup" token be created.
	if _, err := b.svc.CompleteSetup(ctx, tok.Token, "another-valid-password", "curl/8", "127.0.0.1"); code(err) != admin.CodeUnauthorized {
		t.Errorf("reuse setup token = %v, want unauthorized", err)
	}
	if _, err := b.svc.CheckSetupToken(ctx, tok.Token); code(err) != admin.CodeUnauthorized {
		t.Errorf("CheckSetupToken after consume = %v, want unauthorized", err)
	}
	if _, err := b.svc.CreateSetupToken(ctx, admin.SetupPurposeSetup); code(err) != admin.CodeConflict {
		t.Errorf("CreateSetupToken(setup) after password set = %v, want conflict", err)
	}

	// Expiry of reset token at exact ExpiresAt.
	resetTok, err := b.svc.CreateSetupToken(as("system:reset"), admin.SetupPurposeReset)
	if err != nil {
		t.Fatalf("CreateSetupToken(reset): %v", err)
	}
	b.now = resetTok.ExpiresAt
	if _, err := b.svc.CheckSetupToken(ctx, resetTok.Token); code(err) != admin.CodeUnauthorized {
		t.Errorf("expired reset token check = %v, want unauthorized", err)
	}
	if _, err := b.svc.CompleteSetup(ctx, resetTok.Token, "new-valid-password-123", "curl/8", "127.0.0.1"); code(err) != admin.CodeUnauthorized {
		t.Errorf("expired reset token complete = %v, want unauthorized", err)
	}

	// Audit entries recorded without leaking raw setup token or password.
	page, err := b.svc.Audit(as("operator"), admin.AuditQuery{})
	if err != nil {
		t.Fatal(err)
	}
	var actions []string
	for _, e := range page.Entries {
		actions = append(actions, e.Action)
		raw := string(e.After) + string(e.Before)
		if strings.Contains(raw, tok.Token) || strings.Contains(raw, "correct-horse-battery") {
			t.Fatalf("audit entry leaked secret: %+v", e)
		}
	}
	wantActions := []string{"dashboard.setup_token", "dashboard.setup_complete", "dashboard.setup_token"}
	if len(actions) != len(wantActions) {
		t.Fatalf("audit actions = %v, want %v", actions, wantActions)
	}
	for i := range wantActions {
		if actions[i] != wantActions[i] {
			t.Errorf("audit[%d] = %q, want %q", i, actions[i], wantActions[i])
		}
	}
}

func TestProductionArgon2Defaults(t *testing.T) {
	b := newBrowserInstall(t, admin.Argon2Params{}) // zero uses production defaults
	tok, err := b.svc.CreateSetupToken(context.Background(), admin.SetupPurposeSetup)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := b.svc.CompleteSetup(context.Background(), tok.Token, "production-password-12", "curl/8", "127.0.0.1"); err != nil {
		t.Fatal(err)
	}
	var auth store.OperatorAuth
	if err := b.store.Do(context.Background(), func(tx *store.Tx) (err error) {
		auth, err = tx.OperatorAuth()
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if auth.ArgonTime != 3 || auth.ArgonMemory != 64*1024 || auth.ArgonThreads != 1 {
		t.Errorf("stored Argon2 params = (%d, %d, %d), want (3, 65536, 1)", auth.ArgonTime, auth.ArgonMemory, auth.ArgonThreads)
	}
	if !strings.HasPrefix(auth.PasswordHash, "$argon2id$v=19$m=65536,t=3,p=1$") {
		t.Errorf("PasswordHash = %q, want PHC argon2id prefix", auth.PasswordHash)
	}
}

func setupWithPassword(t *testing.T, b *browserInstall, password string) admin.CreatedBrowserSession {
	t.Helper()
	tok, err := b.svc.CreateSetupToken(as("system:init"), admin.SetupPurposeSetup)
	if err != nil {
		t.Fatal(err)
	}
	sess, err := b.svc.CompleteSetup(context.Background(), tok.Token, password, "Mozilla/5.0", "127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	return sess
}

func assertRateLimit(t *testing.T, err error, want time.Duration) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected RateLimitError(%v), got nil", want)
	}
	var rl *admin.RateLimitError
	if !strings.Contains(err.Error(), "too many") || !errorAsRateLimit(err, &rl) {
		t.Fatalf("err = %T (%v), want *admin.RateLimitError", err, err)
	}
	if rl.RetryAfter != want {
		t.Errorf("RetryAfter = %v, want %v", rl.RetryAfter, want)
	}
	if code(err) != admin.CodeRateLimited {
		t.Errorf("code(err) = %q, want %q", code(err), admin.CodeRateLimited)
	}
}

func errorAsRateLimit(err error, target **admin.RateLimitError) bool {
	if rl, ok := err.(*admin.RateLimitError); ok {
		*target = rl
		return true
	}
	return false
}

func TestLoginWithPasswordBackoffAndAudit(t *testing.T) {
	b := newBrowserInstall(t, fastArgon2())
	ctx := context.Background()

	// Login before password setup returns conflict without tripping rate limit.
	if _, err := b.svc.LoginWithPassword(ctx, "anything-1234", false, "curl/8", "10.0.0.1"); code(err) != admin.CodeConflict {
		t.Fatalf("pre-setup login = %v, want conflict", err)
	}

	const pw = "correct-horse-battery"
	setupWithPassword(t, b, pw)

	// Failures 1, 2, 3 from one IP return unauthorized; 4th immediately hits 1s backoff.
	for i := range 3 {
		if _, err := b.svc.LoginWithPassword(ctx, "wrong-password", false, "curl/8", "10.0.0.1"); code(err) != admin.CodeUnauthorized {
			t.Fatalf("failure %d = %v, want unauthorized", i+1, err)
		}
	}
	_, err := b.svc.LoginWithPassword(ctx, pw, false, "curl/8", "10.0.0.1")
	assertRateLimit(t, err, time.Second)

	// Halfway through 1s lock, remaining RetryAfter is 500ms.
	b.now = b.now.Add(500 * time.Millisecond)
	_, err = b.svc.LoginWithPassword(ctx, pw, false, "curl/8", "10.0.0.1")
	assertRateLimit(t, err, 500*time.Millisecond)

	// Advance remaining 500ms and fail again -> exponential backoff doubles: 2s, 4s, ..., capped at 5m.
	b.now = b.now.Add(500 * time.Millisecond)
	wantBackoffs := []time.Duration{
		2 * time.Second, 4 * time.Second, 8 * time.Second, 16 * time.Second,
		32 * time.Second, 64 * time.Second, 128 * time.Second, 256 * time.Second,
		5 * time.Minute, 5 * time.Minute,
	}
	for _, want := range wantBackoffs {
		if _, err := b.svc.LoginWithPassword(ctx, "wrong-password", false, "curl/8", "10.0.0.1"); code(err) != admin.CodeUnauthorized {
			t.Fatalf("wrong password at %v = %v, want unauthorized", want, err)
		}
		_, err := b.svc.LoginWithPassword(ctx, pw, false, "curl/8", "10.0.0.1")
		assertRateLimit(t, err, want)
		b.now = b.now.Add(want)
	}

	// Succeeding after backoff clears it.
	if _, err := b.svc.LoginWithPassword(ctx, pw, false, "curl/8", "10.0.0.1"); err != nil {
		t.Fatalf("login after waiting out backoff: %v", err)
	}

	// Global backoff: 3 failures from 3 distinct IPs lock out a 4th IP for 1s.
	for _, ip := range []string{"10.0.1.1", "10.0.1.2", "10.0.1.3"} {
		if _, err := b.svc.LoginWithPassword(ctx, "wrong", false, "curl/8", ip); code(err) != admin.CodeUnauthorized {
			t.Fatalf("fail from %s = %v, want unauthorized", ip, err)
		}
	}
	_, err = b.svc.LoginWithPassword(ctx, pw, false, "curl/8", "10.0.1.4")
	assertRateLimit(t, err, time.Second)
	b.now = b.now.Add(time.Second)
	if _, err := b.svc.LoginWithPassword(ctx, pw, false, "curl/8", "10.0.1.4"); err != nil {
		t.Fatalf("10.0.1.4 after 1s wait: %v", err)
	}

	// Per-IP lock remains on an abusive IP even if another IP logs in validly (resetting global).
	for range 3 {
		if _, err := b.svc.LoginWithPassword(ctx, "wrong", false, "curl/8", "10.0.2.1"); code(err) != admin.CodeUnauthorized {
			t.Fatal(err)
		}
	}
	b.now = b.now.Add(time.Second)
	// Valid login from 10.0.2.2 clears global failure count, leaving 10.0.2.1's per-IP history intact.
	if _, err := b.svc.LoginWithPassword(ctx, pw, false, "curl/8", "10.0.2.2"); err != nil {
		t.Fatalf("other IP valid login after global wait: %v", err)
	}
	// One more failure from 10.0.2.1 triggers 2s per-IP backoff while global count is only 1 (no global lock).
	if _, err := b.svc.LoginWithPassword(ctx, "wrong", false, "curl/8", "10.0.2.1"); code(err) != admin.CodeUnauthorized {
		t.Fatal(err)
	}
	if _, err := b.svc.LoginWithPassword(ctx, pw, false, "curl/8", "10.0.2.2"); err != nil {
		t.Fatalf("10.0.2.2 blocked despite global not locked: %v", err)
	}
	_, err = b.svc.LoginWithPassword(ctx, pw, false, "curl/8", "10.0.2.1")
	assertRateLimit(t, err, 2*time.Second)

	// Failures older than 15m decay.
	b.now = b.now.Add(16 * time.Minute)
	for range 2 {
		if _, err := b.svc.LoginWithPassword(ctx, "wrong", false, "curl/8", "10.0.3.1"); code(err) != admin.CodeUnauthorized {
			t.Fatal(err)
		}
	}
	b.now = b.now.Add(16 * time.Minute)
	if _, err := b.svc.LoginWithPassword(ctx, "wrong", false, "curl/8", "10.0.3.1"); code(err) != admin.CodeUnauthorized {
		t.Fatal(err)
	}
	if _, err := b.svc.LoginWithPassword(ctx, pw, false, "curl/8", "10.0.3.1"); err != nil {
		t.Fatalf("expected decayed window not to trigger backoff: %v", err)
	}

	// Verify failed and successful login audit entries exist.
	page, err := b.svc.Audit(as("operator"), admin.AuditQuery{Action: "dashboard.password_login_failed"})
	if err != nil || len(page.Entries) == 0 {
		t.Errorf("password_login_failed audit = %d (%v), want > 0", len(page.Entries), err)
	}
	page, err = b.svc.Audit(as("operator"), admin.AuditQuery{Action: "dashboard.password_login"})
	if err != nil || len(page.Entries) == 0 {
		t.Errorf("password_login audit = %d (%v), want > 0", len(page.Entries), err)
	}
}

func TestBrowserSessionPersistenceCheckPeekAndExpiry(t *testing.T) {
	b := newBrowserInstall(t, fastArgon2())
	ctx := context.Background()
	const pw = "correct-horse-battery"
	setupWithPassword(t, b, pw)

	std, err := b.svc.LoginWithPassword(ctx, pw, false, "OpenAI/Python 3.1.0", "192.0.2.10")
	if err != nil {
		t.Fatal(err)
	}
	if std.Session.Remembered || std.Session.Client != "openai-python/3" ||
		!std.Session.IdleUntil.Equal(b.now.Add(12*time.Hour)) ||
		!std.Session.ExpiresAt.Equal(b.now.Add(7*24*time.Hour)) {
		t.Fatalf("standard session = %+v", std.Session)
	}

	rem, err := b.svc.LoginWithPassword(ctx, pw, true, "curl/8.5.0", "192.0.2.11")
	if err != nil {
		t.Fatal(err)
	}
	if !rem.Session.Remembered || rem.Session.Client != "curl/8" ||
		!rem.Session.IdleUntil.Equal(b.now.Add(12*time.Hour)) ||
		!rem.Session.ExpiresAt.Equal(b.now.Add(30*24*time.Hour)) {
		t.Fatalf("remembered session = %+v", rem.Session)
	}

	// Survive full store + service close/reopen.
	b.reopenStoreAndService(t)

	// At +11h: Peek does not renew std; Check renews rem.
	b.now = b.now.Add(11 * time.Hour)
	peeked, err := b.svc.PeekBrowserSession(ctx, []string{"invalid", std.Token}, "192.0.2.10")
	if err != nil {
		t.Fatalf("PeekBrowserSession after reopen: %v", err)
	}
	if !peeked.LastUsedAt.Equal(t0) || !peeked.IdleUntil.Equal(t0.Add(12*time.Hour)) {
		t.Errorf("Peek modified timestamps: LastUsedAt=%v IdleUntil=%v", peeked.LastUsedAt, peeked.IdleUntil)
	}
	checked, err := b.svc.CheckBrowserSession(ctx, []string{rem.Token}, "192.0.2.11")
	if err != nil {
		t.Fatalf("CheckBrowserSession after reopen: %v", err)
	}
	if !checked.LastUsedAt.Equal(b.now) || !checked.IdleUntil.Equal(b.now.Add(12*time.Hour)) {
		t.Errorf("Check did not renew timestamps: LastUsedAt=%v IdleUntil=%v", checked.LastUsedAt, checked.IdleUntil)
	}

	// At +12h: std expires due to idle timeout, rem survives.
	b.now = t0.Add(12 * time.Hour)
	if _, err := b.svc.CheckBrowserSession(ctx, []string{std.Token}, "192.0.2.10"); code(err) != admin.CodeUnauthorized {
		t.Errorf("idle std session Check = %v, want unauthorized", err)
	}
	if _, err := b.svc.PeekBrowserSession(ctx, []string{std.Token}, "192.0.2.10"); code(err) != admin.CodeUnauthorized {
		t.Errorf("idle std session Peek = %v, want unauthorized", err)
	}
	if _, err := b.svc.CheckBrowserSession(ctx, []string{rem.Token}, "192.0.2.11"); err != nil {
		t.Fatalf("renewed rem session failed at 12h: %v", err)
	}

	// Non-remembered session renewed every 6h still hits 7-day absolute cap.
	freshStd, err := b.svc.LoginWithPassword(ctx, pw, false, "curl/8", "192.0.2.12")
	if err != nil {
		t.Fatal(err)
	}
	startStd := b.now
	for b.now.Before(startStd.Add(7*24*time.Hour - 6*time.Hour)) {
		b.now = b.now.Add(6 * time.Hour)
		if _, err := b.svc.CheckBrowserSession(ctx, []string{freshStd.Token}, "192.0.2.12"); err != nil {
			t.Fatalf("freshStd failed before 7d at %v: %v", b.now, err)
		}
		// Keep rem alive too while testing 7d -> 30d.
		if _, err := b.svc.CheckBrowserSession(ctx, []string{rem.Token}, "192.0.2.11"); err != nil {
			t.Fatalf("rem failed at %v: %v", b.now, err)
		}
	}
	b.now = startStd.Add(7 * 24 * time.Hour)
	if _, err := b.svc.CheckBrowserSession(ctx, []string{freshStd.Token}, "192.0.2.12"); code(err) != admin.CodeUnauthorized {
		t.Errorf("freshStd at 7d absolute = %v, want unauthorized", err)
	}
	if _, err := b.svc.CheckBrowserSession(ctx, []string{rem.Token}, "192.0.2.11"); err != nil {
		t.Fatalf("rem failed at 7d12h: %v", err)
	}

	// Remembered session survives past 7d up to 30d when kept active, and expires at 30d.
	for b.now.Before(t0.Add(30*24*time.Hour - 6*time.Hour)) {
		b.now = b.now.Add(6 * time.Hour)
		if _, err := b.svc.CheckBrowserSession(ctx, []string{rem.Token}, "192.0.2.11"); err != nil {
			t.Fatalf("rem failed before 30d at %v: %v", b.now, err)
		}
	}
	b.now = t0.Add(30 * 24 * time.Hour)
	if _, err := b.svc.CheckBrowserSession(ctx, []string{rem.Token}, "192.0.2.11"); code(err) != admin.CodeUnauthorized {
		t.Errorf("rem at 30d absolute = %v, want unauthorized", err)
	}

	// At most 8 cookies are tried per check.
	live, err := b.svc.LoginWithPassword(ctx, pw, false, "curl/8", "192.0.2.13")
	if err != nil {
		t.Fatal(err)
	}
	nineCookies := []string{"1", "2", "3", "4", "5", "6", "7", "8", live.Token}
	if _, err := b.svc.CheckBrowserSession(ctx, nineCookies, "192.0.2.13"); code(err) != admin.CodeUnauthorized {
		t.Errorf("9th cookie succeeded = %v, want unauthorized", err)
	}
}

func assertChannelClosed(t *testing.T, ch <-chan struct{}, name string) {
	t.Helper()
	select {
	case <-ch:
	default:
		t.Errorf("%s channel is still open, want closed", name)
	}
}

func assertChannelOpen(t *testing.T, ch <-chan struct{}, name string) {
	t.Helper()
	select {
	case <-ch:
		t.Errorf("%s channel closed unexpectedly", name)
	default:
	}
}

func TestBrowserSessionListingLogoutRevokeAndEndedHub(t *testing.T) {
	b := newBrowserInstall(t, fastArgon2())
	ctx := context.Background()
	const pw = "correct-horse-battery"
	setupWithPassword(t, b, pw)

	// Revoke setup session so we start cleanly with 3 login sessions.
	if _, err := b.svc.RevokeAllBrowserSessions(as("operator")); err != nil {
		t.Fatal(err)
	}

	c1, err := b.svc.LoginWithPassword(ctx, pw, false, "curl/8", "10.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	c2, err := b.svc.LoginWithPassword(ctx, pw, true, "firefox/133", "10.0.0.2")
	if err != nil {
		t.Fatal(err)
	}
	c3, err := b.svc.LoginWithPassword(ctx, pw, false, "chrome/131", "10.0.0.3")
	if err != nil {
		t.Fatal(err)
	}

	s1, err := b.svc.PeekBrowserSession(ctx, []string{c1.Token}, "10.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	s2, err := b.svc.PeekBrowserSession(ctx, []string{c2.Token}, "10.0.0.2")
	if err != nil {
		t.Fatal(err)
	}
	s3, err := b.svc.PeekBrowserSession(ctx, []string{c3.Token}, "10.0.0.3")
	if err != nil {
		t.Fatal(err)
	}

	if _, err := b.svc.ListBrowserSessions(ctx, s1.ID); code(err) != admin.CodeUnauthorized {
		t.Errorf("ListBrowserSessions without caller = %v, want unauthorized", err)
	}
	list, err := b.svc.ListBrowserSessions(as("operator"), s1.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(list.Sessions) != 3 {
		t.Fatalf("ListBrowserSessions count = %d, want 3", len(list.Sessions))
	}
	currentCount := 0
	for _, s := range list.Sessions {
		if s.ID == s1.ID && !s.Current {
			t.Errorf("session %s Current = false, want true", s.ID)
		}
		if s.ID != s1.ID && s.Current {
			t.Errorf("session %s Current = true, want false", s.ID)
		}
		if s.Current {
			currentCount++
		}
	}
	if currentCount != 1 {
		t.Errorf("currentCount = %d, want 1", currentCount)
	}

	// Logout s1 closes s1.Ended() immediately while keeping s2 and s3 live.
	if err := b.svc.LogoutBrowserSession(ctx, s1); err != nil {
		t.Fatalf("LogoutBrowserSession: %v", err)
	}
	assertChannelClosed(t, s1.Ended(), "s1 after logout")
	assertChannelOpen(t, s2.Ended(), "s2 after s1 logout")
	assertChannelOpen(t, s3.Ended(), "s3 after s1 logout")
	if _, err := b.svc.CheckBrowserSession(ctx, []string{c1.Token}, "10.0.0.1"); code(err) != admin.CodeUnauthorized {
		t.Errorf("logged-out session Check = %v, want unauthorized", err)
	}
	// Idempotent second logout.
	if err := b.svc.LogoutBrowserSession(ctx, s1); err != nil {
		t.Errorf("second LogoutBrowserSession = %v, want nil", err)
	}

	// Revoke s2 closes s2.Ended() while keeping s3 live.
	if _, err := b.svc.RevokeBrowserSession(ctx, s3.ID); code(err) != admin.CodeUnauthorized {
		t.Errorf("RevokeBrowserSession without caller = %v, want unauthorized", err)
	}
	if _, err := b.svc.RevokeBrowserSession(as("operator"), ""); code(err) != admin.CodeInvalid {
		t.Errorf("RevokeBrowserSession empty id = %v, want invalid", err)
	}
	revoked, err := b.svc.RevokeBrowserSession(as("operator"), s2.ID)
	if err != nil {
		t.Fatalf("RevokeBrowserSession: %v", err)
	}
	if revoked.ID != s2.ID {
		t.Errorf("revoked.ID = %q, want %q", revoked.ID, s2.ID)
	}
	assertChannelClosed(t, s2.Ended(), "s2 after revoke")
	assertChannelOpen(t, s3.Ended(), "s3 after s2 revoke")
	if _, err := b.svc.RevokeBrowserSession(as("operator"), s2.ID); code(err) != admin.CodeNotFound {
		t.Errorf("second RevokeBrowserSession = %v, want not_found", err)
	}

	// RevokeAllBrowserSessions closes s3.Ended().
	n, err := b.svc.RevokeAllBrowserSessions(as("operator"))
	if err != nil || n != 1 {
		t.Fatalf("RevokeAllBrowserSessions = %d, %v; want 1, nil", n, err)
	}
	assertChannelClosed(t, s3.Ended(), "s3 after revoke all")
	list, err = b.svc.ListBrowserSessions(as("operator"), "")
	if err != nil || len(list.Sessions) != 0 {
		t.Errorf("ListBrowserSessions after revoke all = %+v (%v), want empty", list, err)
	}

	for _, action := range []string{"dashboard.logout", "dashboard.session_revoke", "dashboard.session_revoke_all"} {
		page, err := b.svc.Audit(as("operator"), admin.AuditQuery{Action: action})
		if err != nil || len(page.Entries) == 0 {
			t.Errorf("missing audit entries for %s: %v", action, err)
		}
	}
}

func TestStepUpAndPasswordChangeAndResetInvalidation(t *testing.T) {
	b := newBrowserInstall(t, fastArgon2())
	ctx := context.Background()
	const (
		pw1 = "initial-operator-password"
		pw2 = "rotated-operator-password"
		pw3 = "reset-operator-password-3"
	)
	setupWithPassword(t, b, pw1)

	c1, err := b.svc.LoginWithPassword(ctx, pw1, false, "curl/8", "10.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	c2, err := b.svc.LoginWithPassword(ctx, pw1, false, "curl/8", "10.0.0.2")
	if err != nil {
		t.Fatal(err)
	}

	s1, err := b.svc.CheckBrowserSession(ctx, []string{c1.Token}, "10.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	if s1.IsElevated(b.now) || s1.ElevatedUntil != nil {
		t.Fatalf("new session unexpectedly elevated: %+v", s1)
	}

	// Step-up failure enforces backoff too, and wrong password refuses elevation.
	for range 3 {
		if _, err := b.svc.StepUpWithPassword(ctx, s1, "wrong-password"); code(err) != admin.CodeUnauthorized {
			t.Fatalf("wrong step-up = %v, want unauthorized", err)
		}
	}
	_, err = b.svc.StepUpWithPassword(ctx, s1, pw1)
	assertRateLimit(t, err, time.Second)
	b.now = b.now.Add(time.Second)

	elevated, err := b.svc.StepUpWithPassword(ctx, s1, pw1)
	if err != nil {
		t.Fatalf("StepUpWithPassword: %v", err)
	}
	if !elevated.IsElevated(b.now) || elevated.ElevatedUntil == nil || !elevated.ElevatedUntil.Equal(b.now.Add(5*time.Minute)) {
		t.Fatalf("elevated = %+v, want ElevatedUntil = now+5m", elevated)
	}

	// Step-up elevation survives reopen and expires cleanly after 5 minutes.
	b.reopenStoreAndService(t)
	b.now = b.now.Add(4*time.Minute + 59*time.Second)
	checked, err := b.svc.CheckBrowserSession(ctx, []string{c1.Token}, "10.0.0.1")
	if err != nil || !checked.IsElevated(b.now) {
		t.Fatalf("at 4m59s IsElevated = %v (%v), want true", checked.IsElevated(b.now), err)
	}
	b.now = b.now.Add(time.Second)
	checked, err = b.svc.CheckBrowserSession(ctx, []string{c1.Token}, "10.0.0.1")
	if err != nil || checked.IsElevated(b.now) {
		t.Fatalf("at 5m00s IsElevated = %v (%v), want false", checked.IsElevated(b.now), err)
	}

	// Watch s1 and s2 on current service before password change.
	s1, err = b.svc.PeekBrowserSession(ctx, []string{c1.Token}, "10.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	s2, err := b.svc.PeekBrowserSession(ctx, []string{c2.Token}, "10.0.0.2")
	if err != nil {
		t.Fatal(err)
	}

	if err := b.svc.ChangeOperatorPassword(ctx, s1, "wrong-current", pw2); code(err) != admin.CodeUnauthorized {
		t.Errorf("ChangeOperatorPassword wrong current = %v, want unauthorized", err)
	}
	if err := b.svc.ChangeOperatorPassword(ctx, s1, pw1, "short"); code(err) != admin.CodeInvalid {
		t.Errorf("ChangeOperatorPassword short new = %v, want invalid", err)
	}
	if err := b.svc.ChangeOperatorPassword(ctx, s1, pw1, pw2); err != nil {
		t.Fatalf("ChangeOperatorPassword: %v", err)
	}
	// s2 ended immediately, while s1 remains alive.
	assertChannelClosed(t, s2.Ended(), "s2 after password change")
	assertChannelOpen(t, s1.Ended(), "s1 after password change")
	if _, err := b.svc.CheckBrowserSession(ctx, []string{c2.Token}, "10.0.0.2"); code(err) != admin.CodeUnauthorized {
		t.Errorf("s2 still valid after password change: %v", err)
	}
	if _, err := b.svc.CheckBrowserSession(ctx, []string{c1.Token}, "10.0.0.1"); err != nil {
		t.Errorf("s1 invalid after password change: %v", err)
	}
	if _, err := b.svc.LoginWithPassword(ctx, pw1, false, "curl/8", "10.0.0.3"); code(err) != admin.CodeUnauthorized {
		t.Errorf("old password still logs in: %v", err)
	}
	c3, err := b.svc.LoginWithPassword(ctx, pw2, false, "curl/8", "10.0.0.3")
	if err != nil {
		t.Fatalf("new password login failed: %v", err)
	}
	s3, err := b.svc.PeekBrowserSession(ctx, []string{c3.Token}, "10.0.0.3")
	if err != nil {
		t.Fatal(err)
	}

	// Reset setup token invalidates ALL prior sessions (both s1 and s3).
	resetTok, err := b.svc.CreateSetupToken(as("system:reset"), admin.SetupPurposeReset)
	if err != nil {
		t.Fatal(err)
	}
	c4, err := b.svc.CompleteSetup(ctx, resetTok.Token, pw3, "curl/8", "10.0.0.4")
	if err != nil {
		t.Fatalf("CompleteSetup(reset): %v", err)
	}
	assertChannelClosed(t, s1.Ended(), "s1 after reset")
	assertChannelClosed(t, s3.Ended(), "s3 after reset")
	if _, err := b.svc.CheckBrowserSession(ctx, []string{c1.Token}, "10.0.0.1"); code(err) != admin.CodeUnauthorized {
		t.Errorf("s1 valid after reset: %v", err)
	}
	if _, err := b.svc.CheckBrowserSession(ctx, []string{c3.Token}, "10.0.0.3"); code(err) != admin.CodeUnauthorized {
		t.Errorf("s3 valid after reset: %v", err)
	}
	if _, err := b.svc.CheckBrowserSession(ctx, []string{c4.Token}, "10.0.0.4"); err != nil {
		t.Errorf("c4 invalid after reset: %v", err)
	}
	if _, err := b.svc.LoginWithPassword(ctx, pw2, false, "curl/8", "10.0.0.4"); code(err) != admin.CodeUnauthorized {
		t.Errorf("pw2 still works after reset: %v", err)
	}
	if _, err := b.svc.LoginWithPassword(ctx, pw3, false, "curl/8", "10.0.0.4"); err != nil {
		t.Fatalf("pw3 failed after reset: %v", err)
	}

	for _, action := range []string{"dashboard.step_up", "dashboard.password_change"} {
		page, err := b.svc.Audit(as("operator"), admin.AuditQuery{Action: action})
		if err != nil || len(page.Entries) == 0 {
			t.Errorf("missing audit entries for %s: %v", action, err)
		}
	}
}

func TestPasswordBoundaryAndConcurrentSetupAndRevoke(t *testing.T) {
	b := newBrowserInstall(t, fastArgon2())
	ctx := context.Background()
	tok, err := b.svc.CreateSetupToken(as("system:init"), admin.SetupPurposeSetup)
	if err != nil {
		t.Fatal(err)
	}

	// Invalid UTF-8, 11 runes, and >1024 bytes (including multi-byte) are rejected without consuming token.
	for _, bad := range []string{
		"12345678901",            // 11 ASCII chars
		"\xff\xfeinvalid-utf8!!", // invalid UTF-8
		strings.Repeat("é", 513), // 1026 bytes
	} {
		if _, err := b.svc.CompleteSetup(ctx, tok.Token, bad, "curl/8", "127.0.0.1"); code(err) != admin.CodeInvalid {
			t.Errorf("bad password %q accepted or wrong code: %v", bad, err)
		}
	}

	// Concurrent CompleteSetup with exact 12-rune multi-byte password: exactly one wins.
	pw := strings.Repeat("é", 12) // 12 runes, 24 bytes
	var wg sync.WaitGroup
	results := make(chan error, 2)
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := b.svc.CompleteSetup(ctx, tok.Token, pw, "curl/8", "127.0.0.1")
			results <- err
		}()
	}
	wg.Wait()
	close(results)
	successes, unauthorized := 0, 0
	for err := range results {
		switch {
		case err == nil:
			successes++
		case code(err) == admin.CodeUnauthorized:
			unauthorized++
		default:
			t.Errorf("unexpected concurrent setup error: %v", err)
		}
	}
	if successes != 1 || unauthorized != 1 {
		t.Fatalf("concurrent CompleteSetup: %d successes, %d unauthorized; want 1, 1", successes, unauthorized)
	}

	// Exact 1024-byte password works via ChangeOperatorPassword.
	s, err := b.svc.LoginWithPassword(ctx, pw, false, "curl/8", "127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	pw1024 := strings.Repeat("x", 1024)
	if err := b.svc.ChangeOperatorPassword(ctx, s.Session, pw, pw1024); err != nil {
		t.Fatalf("1024-byte password failed: %v", err)
	}

	// Concurrent PeekBrowserSession + RevokeBrowserSession never leaves an open Ended channel after revoke succeeds.
	c2, err := b.svc.LoginWithPassword(ctx, pw1024, false, "curl/8", "127.0.0.2")
	if err != nil {
		t.Fatal(err)
	}
	peekedCh := make(chan admin.BrowserSession, 1)
	var rwg sync.WaitGroup
	rwg.Add(2)
	go func() {
		defer rwg.Done()
		if bs, err := b.svc.PeekBrowserSession(ctx, []string{c2.Token}, "127.0.0.2"); err == nil {
			peekedCh <- bs
		}
	}()
	go func() {
		defer rwg.Done()
		if _, err := b.svc.RevokeBrowserSession(as("operator"), c2.Session.ID); err != nil {
			t.Errorf("RevokeBrowserSession: %v", err)
		}
	}()
	rwg.Wait()
	close(peekedCh)
	for bs := range peekedCh {
		assertChannelClosed(t, bs.Ended(), "concurrently peeked session after revoke")
	}
}

func TestV031UpgradeWithAdminServiceSetupAndLegacyCoexistence(t *testing.T) {
	dir := t.TempDir()
	data, err := os.ReadFile(filepath.Join("..", "store", "fixtures", "v0.3.1.db"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, store.FileName), data, 0o600); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	st, err := store.Open(ctx, store.Options{Dir: dir, Now: t0})
	if err != nil {
		t.Fatalf("store.Open v0.3.1: %v", err)
	}
	defer st.Close()

	svc := admin.New(admin.Options{
		Store:           st,
		Now:             func() time.Time { return t0 },
		Argon2:          fastArgon2(),
		DashboardOrigin: func() (string, string) { return "http://kman.localhost:8081", "8081" },
	})

	needs, err := svc.NeedsOperatorSetup(ctx)
	if err != nil || !needs {
		t.Fatalf("NeedsOperatorSetup on v0.3.1 upgrade = %v, %v; want true", needs, err)
	}
	ups, err := svc.ListUpstreams(as("owner"))
	if err != nil || len(ups.Upstreams) == 0 {
		t.Fatalf("ListUpstreams after upgrade = %+v, %v; want preserved upstreams", ups, err)
	}
	tok, err := svc.CreateSetupToken(as("system:init"), admin.SetupPurposeSetup)
	if err != nil {
		t.Fatal(err)
	}
	created, err := svc.CompleteSetup(ctx, tok.Token, "upgrade-password-123", "curl/8", "127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.CheckBrowserSession(ctx, []string{created.Token}, "127.0.0.1"); err != nil {
		t.Fatalf("CheckBrowserSession after upgrade setup: %v", err)
	}
	if needs, err := svc.NeedsOperatorSetup(ctx); err != nil || needs {
		t.Errorf("NeedsOperatorSetup after setup = %v, %v; want false", needs, err)
	}
}

func TestCreateDemoSessionRefusesNonDemoAndIssuesSessionInDemo(t *testing.T) {
	b := newBrowserInstall(t, fastArgon2())
	if _, err := b.svc.CreateDemoSession(t.Context(), "curl/8", "127.0.0.1"); code(err) != admin.CodeNotFound {
		t.Fatalf("CreateDemoSession on non-demo service = %v, want not_found", err)
	}

	demoSvc := admin.New(admin.Options{
		Store:  b.store,
		Now:    func() time.Time { return b.now },
		Argon2: fastArgon2(),
		Demo:   true,
	})
	created, err := demoSvc.CreateDemoSession(t.Context(), "Mozilla/5.0", "127.0.0.1")
	if err != nil {
		t.Fatalf("CreateDemoSession on demo service: %v", err)
	}
	if created.Token == "" || created.Session.ID == "" {
		t.Fatalf("CreateDemoSession returned empty token or session: %+v", created)
	}
	got, err := demoSvc.CheckBrowserSession(t.Context(), []string{created.Token}, "127.0.0.1")
	if err != nil || got.ID != created.Session.ID {
		t.Fatalf("CheckBrowserSession = %+v, %v", got, err)
	}
}
