package dashboard_test

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/adminapi"
	"github.com/kiranscript/kman/internal/dashboard"
	"github.com/kiranscript/kman/internal/events"
	"github.com/kiranscript/kman/internal/policy"
	"github.com/kiranscript/kman/internal/profiles"
	"github.com/kiranscript/kman/internal/store"
	"github.com/kiranscript/kman/internal/vault"
)

type streamRecorder struct {
	mu       sync.Mutex
	status   int
	header   http.Header
	body     strings.Builder
	done     chan struct{}
	leave    context.CancelFunc
	stalled  bool
	deadline time.Time
	moved    chan struct{}
	readSet  []time.Time
}

func (s *streamRecorder) SetReadDeadline(d time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.readSet = append(s.readSet, d)
	return nil
}

func (s *streamRecorder) SetWriteDeadline(d time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.deadline = d
	if s.moved != nil {
		close(s.moved)
	}
	s.moved = make(chan struct{})
	return nil
}

func (s *streamRecorder) stopReading() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.stalled = true
}

func (s *streamRecorder) Header() http.Header { return s.header }
func (s *streamRecorder) Flush()              {}
func (s *streamRecorder) WriteHeader(status int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.status = status
}

func (s *streamRecorder) Write(b []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for s.stalled {
		if !s.deadline.IsZero() && !time.Now().Before(s.deadline) {
			return 0, os.ErrDeadlineExceeded
		}
		if s.moved == nil {
			s.moved = make(chan struct{})
		}
		moved, forever, until := s.moved, s.deadline.IsZero(), time.Until(s.deadline)
		s.mu.Unlock()
		if forever {
			<-moved
		} else {
			select {
			case <-moved:
			case <-time.After(until):
			}
		}
		s.mu.Lock()
	}
	if s.status == 0 {
		s.status = http.StatusOK
	}
	return s.body.Write(b)
}

func (s *streamRecorder) snapshot() (int, string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.status, s.body.String()
}

func (s *streamRecorder) closed() bool {
	select {
	case <-s.done:
		return true
	default:
		return false
	}
}

type bubbleUI struct {
	db    *store.Store
	vault *vault.Vault
	bus   *events.Bus
	svc   *admin.Service
	ui    *dashboard.Server
	h     http.Handler
}

func newBubbleUI(t *testing.T, streamBuffer int) *bubbleUI {
	t.Helper()
	db, err := store.Open(t.Context(), store.Options{Dir: t.TempDir(), Now: time.Now()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })

	v, wk, err := vault.Create(uiMasterKey{}, "dek_stream_test", vault.Options{AllowDebug: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(v.Close)
	if err := db.Do(t.Context(), func(tx *store.Tx) error {
		return tx.CreateDataKey(store.DataKey{
			ID: wk.ID, Wrapped: wk.Wrapped, Nonce: wk.Nonce, KEKFingerprint: wk.Fingerprint, CreatedAt: time.Now(),
		})
	}); err != nil {
		t.Fatal(err)
	}

	bus := events.New(events.Options{})
	busCtx, cancelBus := context.WithCancel(t.Context())
	busDone := make(chan struct{})
	go func() {
		bus.Run(busCtx)
		close(busDone)
	}()
	t.Cleanup(func() {
		cancelBus()
		<-busDone
	})

	svc := admin.New(admin.Options{
		Store:           db,
		Now:             time.Now,
		Vault:           v,
		Presets:         profiles.Presets(),
		NormalizePolicy: policy.Normalize,
		Events:          bus,
		StreamBuffer:    streamBuffer,
		Argon2:          admin.Argon2Params{Time: 1, Memory: 64, Threads: 1},
		DashboardOrigin: func() (string, string) { return testOrigin, "8081" },
		Prices: func() admin.PriceTable {
			return admin.PriceTable{GeneratedAt: time.Now(), StaleAfter: 60 * 24 * time.Hour}
		},
	})
	origin, err := dashboard.ParseOrigin(testOrigin, false)
	if err != nil {
		t.Fatal(err)
	}
	log := slog.New(slog.DiscardHandler)
	ui := dashboard.New(origin, svc, dashboard.Options{Log: log, Now: time.Now})
	v1 := adminapi.HandlerWith("/ui/api/v1", svc, log, func(w http.ResponseWriter, r *http.Request, info adminapi.RouteInfo) (context.Context, bool) {
		return ui.AuthorizeUIAPIRoute(w, r, info.ID)
	})
	ui.MountUIAPI("/ui/api/v1", v1)
	h := ui.Wrap(adminapi.Handler(svc, log))
	return &bubbleUI{db: db, vault: v, bus: bus, svc: svc, ui: ui, h: h}
}

func (b *bubbleUI) setupAndLogin(t *testing.T, pw string) *http.Cookie {
	t.Helper()
	tok, err := b.svc.CreateSetupToken(admin.WithCaller(t.Context(), admin.Caller{Actor: "system:init"}), admin.SetupPurposeSetup)
	if err != nil {
		t.Fatal(err)
	}
	created, err := b.svc.CompleteSetup(t.Context(), tok.Token, pw, "curl/8.5", "192.0.2.1")
	if err != nil {
		t.Fatal(err)
	}
	return &http.Cookie{Name: "kman_session_8081", Value: created.Token}
}

func (b *bubbleUI) login(t *testing.T, pw string) *http.Cookie {
	t.Helper()
	created, err := b.svc.LoginWithPassword(t.Context(), pw, false, "curl/8.5", "192.0.2.1")
	if err != nil {
		t.Fatal(err)
	}
	return &http.Cookie{Name: "kman_session_8081", Value: created.Token}
}

func (b *bubbleUI) openStream(t *testing.T, c *http.Cookie, query string) *streamRecorder {
	t.Helper()
	ctx, leave := context.WithCancel(t.Context())
	sr := &streamRecorder{header: http.Header{}, done: make(chan struct{}), leave: leave}
	target := testOrigin + "/ui/api/stream"
	if query != "" {
		target += "?" + query
	}
	r := httptest.NewRequest("GET", target, nil).WithContext(ctx)
	if c != nil {
		r.AddCookie(c)
	}
	go func() {
		defer close(sr.done)
		b.h.ServeHTTP(sr, r)
	}()
	t.Cleanup(func() {
		leave()
		<-sr.done
	})
	synctest.Wait()
	return sr
}

func TestUIAPIStreamGuardsAndValidation(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		b := newBubbleUI(t, 16)
		c := b.setupAndLogin(t, "stream-password-12")

		// Unauthenticated -> 401 with Kman-Session: ended.
		srUnauth := b.openStream(t, nil, "")
		if status, _ := srUnauth.snapshot(); status != http.StatusUnauthorized || srUnauth.Header().Get("Kman-Session") != "ended" {
			t.Fatalf("unauth stream = %d, Kman-Session=%q", status, srUnauth.Header().Get("Kman-Session"))
		}

		// Cross-site request -> 403.
		wCSRF := httptest.NewRecorder()
		rCSRF := httptest.NewRequest("GET", testOrigin+"/ui/api/stream", nil)
		rCSRF.AddCookie(c)
		rCSRF.Header.Set("Sec-Fetch-Site", "cross-site")
		b.h.ServeHTTP(wCSRF, rCSRF)
		if wCSRF.Code != http.StatusForbidden {
			t.Errorf("cross-site stream = %d, want 403", wCSRF.Code)
		}

		// Invalid kind / unknown key_id -> 400 / 404 before SSE headers.
		srBadKind := b.openStream(t, c, "kind=bogus")
		if status, _ := srBadKind.snapshot(); status != http.StatusBadRequest {
			t.Errorf("bad kind = %d, want 400", status)
		}
		srBadKey := b.openStream(t, c, "key_id=kmn_missing")
		if status, _ := srBadKey.snapshot(); status != http.StatusNotFound {
			t.Errorf("unknown key_id = %d, want 404", status)
		}
	})
}

func TestUIAPIStreamKeepaliveInvalidateNoTouchLoopAndIdleExpiry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		b := newBubbleUI(t, 16)
		c := b.setupAndLogin(t, "stream-password-12")

		sr := b.openStream(t, c, "")
		if status, _ := sr.snapshot(); status != http.StatusOK || sr.closed() {
			t.Fatalf("open stream = %d, closed=%v", status, sr.closed())
		}
		if got := sr.Header().Get("Content-Type"); got != "text/event-stream" {
			t.Errorf("Content-Type = %q", got)
		}
		if got := sr.Header().Get("X-Accel-Buffering"); got != "no" {
			t.Errorf("X-Accel-Buffering = %q", got)
		}
		sr.mu.Lock()
		readDeadlines := append([]time.Time(nil), sr.readSet...)
		sr.mu.Unlock()
		if len(readDeadlines) == 0 || !readDeadlines[len(readDeadlines)-1].IsZero() {
			t.Errorf("read deadlines = %v, want last to be zero", readDeadlines)
		}

		// 15-second keepalive fires.
		time.Sleep(15 * time.Second)
		synctest.Wait()
		_, body1 := sr.snapshot()
		if strings.Count(body1, ": keepalive\n\n") != 1 {
			t.Fatalf("after 15s keepalives = %q", body1)
		}

		// An authenticated GET (/ui/api/v1/keys) calls CheckBrowserSession -> TouchDashboardSession,
		// which MUST NOT emit event: invalidate (preventing refetch loops).
		rKeys := httptest.NewRequest("GET", testOrigin+"/ui/api/v1/keys", nil)
		rKeys.AddCookie(c)
		wKeys := httptest.NewRecorder()
		b.h.ServeHTTP(wKeys, rKeys)
		if wKeys.Code != http.StatusOK {
			t.Fatalf("GET keys = %d", wKeys.Code)
		}
		synctest.Wait()
		_, bodyAfterGet := sr.snapshot()
		if strings.Contains(bodyAfterGet, "event: invalidate") {
			t.Fatalf("authenticated GET triggered event: invalidate: %q", bodyAfterGet)
		}

		// Real store/admin mutation DOES emit event: invalidate.
		if _, err := b.svc.AddUpstream(admin.WithCaller(t.Context(), admin.Caller{Actor: "operator"}), admin.AddUpstreamRequest{Name: "openai", Preset: "openai"}); err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		_, bodyAfterMut := sr.snapshot()
		if !strings.Contains(bodyAfterMut, "event: invalidate\ndata: ") {
			t.Fatalf("mutation did not emit event: invalidate: %q", bodyAfterMut)
		}

		// Because PeekBrowserSession is quiet, idle timeout still expires 12h after the last CheckBrowserSession (wKeys at t+15s).
		time.Sleep(12*time.Hour - 30*time.Second)
		synctest.Wait()
		if sr.closed() {
			t.Fatal("stream closed before 12h idle timeout")
		}
		// Advance past 12h + next keepalive tick.
		time.Sleep(30 * time.Second)
		synctest.Wait()
		if !sr.closed() {
			t.Fatal("stream did not close after 12h idle timeout")
		}
		_, finalBody := sr.snapshot()
		if !strings.Contains(finalBody, "event: session_ended\ndata: ") {
			t.Errorf("missing session_ended on expiry: %q", finalBody)
		}
	})
}

func TestUIAPIStreamLiveEventsFiltersExposureDroppedAndTeardown(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		b := newBubbleUI(t, 2)
		const pw = "stream-password-12"
		c1 := b.setupAndLogin(t, pw)

		ctx := admin.WithCaller(t.Context(), admin.Caller{Actor: "operator"})
		if _, err := b.svc.AddUpstream(ctx, admin.AddUpstreamRequest{Name: "openai", Preset: "openai"}); err != nil {
			t.Fatal(err)
		}
		if _, err := b.svc.AddCredential(ctx, admin.AddCredentialRequest{Upstream: "openai", Name: "main", Secret: "sk-test-123"}); err != nil {
			t.Fatal(err)
		}
		k1, err := b.svc.CreateKey(ctx, admin.CreateKeyRequest{Name: "app1", Upstream: "openai"})
		if err != nil {
			t.Fatal(err)
		}
		k2, err := b.svc.CreateKey(ctx, admin.CreateKeyRequest{Name: "app2", Upstream: "openai"})
		if err != nil {
			t.Fatal(err)
		}

		// Subscribe for live feed filtered to k1 + refused.
		sr := b.openStream(t, c1, "feed=1&key_id="+k1.Key.ID+"&kind=refused")
		if status, _ := sr.snapshot(); status != http.StatusOK {
			t.Fatalf("live stream = %d", status)
		}

		// Non-matching events (k2 refused, k1 forwarded) are filtered out; matching (k1 refused) arrives with address withheld.
		b.bus.Emit(events.Event{Time: time.Now(), Kind: events.KindBlocked, KeyID: k2.Key.ID, ClientIP: netip.MustParseAddr("198.51.100.1"), BlockedCode: "key_disabled", Status: 403})
		b.bus.Emit(events.Event{Time: time.Now(), Kind: events.KindRequest, KeyID: k1.Key.ID, ClientIP: netip.MustParseAddr("198.51.100.2"), Status: 200})
		b.bus.Emit(events.Event{Time: time.Now(), Kind: events.KindBlocked, KeyID: k1.Key.ID, ClientIP: netip.MustParseAddr("198.51.100.3"), BlockedCode: "key_disabled", Status: 403})
		synctest.Wait()

		_, body := sr.snapshot()
		if strings.Contains(body, k2.Key.ID) || strings.Contains(body, "198.51.100.2") || strings.Contains(body, "198.51.100.3") {
			t.Fatalf("filtered or leaked address in body: %q", body)
		}
		if !strings.Contains(body, "event: request\ndata: ") || !strings.Contains(body, `"client_address_withheld":true`) {
			t.Fatalf("missing withheld event: request: %q", body)
		}

		// Enable expose_client_addresses -> subsequent event: request includes client_address.
		on := true
		if _, err := b.svc.UpdateSettings(ctx, admin.SettingsUpdate{ExposeClientAddresses: &on}); err != nil {
			t.Fatal(err)
		}
		b.bus.Emit(events.Event{Time: time.Now(), Kind: events.KindBlocked, KeyID: k1.Key.ID, ClientIP: netip.MustParseAddr("198.51.100.4"), BlockedCode: "rate_limited", Status: 429})
		synctest.Wait()
		_, body2 := sr.snapshot()
		if !strings.Contains(body2, `"client_address":"198.51.100.4"`) {
			t.Fatalf("missing exposed client_address: %q", body2)
		}

		// Buffer overflow (StreamBuffer=2) emits event: dropped.
		sr.stopReading()
		for range 8 {
			b.bus.Emit(events.Event{Time: time.Now(), Kind: events.KindBlocked, KeyID: k1.Key.ID, BlockedCode: "overflow", Status: 429})
		}
		sr.mu.Lock()
		sr.stalled = false
		sr.mu.Unlock()
		// Trigger delivery with a matching event or keepalive.
		time.Sleep(15 * time.Second)
		synctest.Wait()
		_, body3 := sr.snapshot()
		if !strings.Contains(body3, "event: dropped\ndata: {\"missed\":") {
			t.Errorf("missing event: dropped after overflow: %q", body3)
		}
		_ = json.Valid([]byte("{}"))

		// Session revocation (logout/revoke) emits event: session_ended and closes immediately (0ms).
		start := time.Now()
		rOut := httptest.NewRequest("POST", testOrigin+"/ui/api/auth/logout", nil)
		rOut.AddCookie(c1)
		wOut := httptest.NewRecorder()
		b.h.ServeHTTP(wOut, rOut)
		if wOut.Code != http.StatusOK {
			t.Fatalf("logout = %d", wOut.Code)
		}
		synctest.Wait()
		if !sr.closed() || time.Since(start) != 0 {
			t.Errorf("after logout: closed=%v elapsed=%v, want closed at 0ms", sr.closed(), time.Since(start))
		}
		_, body4 := sr.snapshot()
		if !strings.Contains(body4, "event: session_ended\ndata: ") {
			t.Errorf("missing event: session_ended after logout: %q", body4)
		}
	})
}

func TestUIAPIStreamCapsAndStopStreams(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		b := newBubbleUI(t, 16)
		const pw = "stream-password-12"
		c1 := b.setupAndLogin(t, pw)

		// Per-session cap = 4; 5th returns 429.
		var of1 []*streamRecorder
		for range 4 {
			sr := b.openStream(t, c1, "")
			if status, _ := sr.snapshot(); status != http.StatusOK {
				t.Fatalf("stream of 4 failed: %d", status)
			}
			of1 = append(of1, sr)
		}
		if status, _ := b.openStream(t, c1, "").snapshot(); status != http.StatusTooManyRequests {
			t.Errorf("5th stream of same session = %d, want 429", status)
		}

		// Global cap = 64: 15 more sessions * 4 = 60 more (64 total); 65th returns 429.
		total := 4
		for range 15 {
			c := b.login(t, pw)
			for range 4 {
				sr := b.openStream(t, c, "")
				if status, _ := sr.snapshot(); status != http.StatusOK {
					t.Fatalf("global stream %d failed: %d", total+1, status)
				}
				total++
			}
		}
		cExtra := b.login(t, pw)
		if status, _ := b.openStream(t, cExtra, "").snapshot(); status != http.StatusTooManyRequests {
			t.Errorf("65th global stream = %d, want 429", status)
		}

		// Closing one stream frees a slot.
		of1[0].leave()
		synctest.Wait()
		if status, _ := b.openStream(t, cExtra, "").snapshot(); status != http.StatusOK {
			t.Errorf("stream after release = %d, want 200", status)
		}

		// StopStreams closes all active streams immediately and refuses new ones.
		b.ui.StopStreams()
		synctest.Wait()
		for i, sr := range of1[1:] {
			if !sr.closed() {
				t.Errorf("stream %d still open after StopStreams", i+1)
			}
		}
		if status, _ := b.openStream(t, cExtra, "").snapshot(); status == http.StatusOK {
			t.Errorf("stream opened after StopStreams")
		}
	})
}

func TestUIAPIStreamRevokePasswordChangeResetAndStalledClient(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		b := newBubbleUI(t, 16)
		const (
			pw1 = "stream-password-12"
			pw2 = "stream-password-23"
		)
		c1 := b.setupAndLogin(t, pw1)
		c2 := b.login(t, pw1)
		c3 := b.login(t, pw1)

		s1 := b.openStream(t, c1, "")
		s2 := b.openStream(t, c2, "")
		s3 := b.openStream(t, c3, "")
		// Stall s3 (browser stops reading).
		s3.stopReading()

		// Lookup s2 ID.
		rList := httptest.NewRequest("GET", testOrigin+"/ui/api/auth/sessions", nil)
		rList.AddCookie(c1)
		wList := httptest.NewRecorder()
		b.h.ServeHTTP(wList, rList)
		var list admin.BrowserSessionList
		if err := json.Unmarshal(wList.Body.Bytes(), &list); err != nil {
			t.Fatal(err)
		}
		var s2ID string
		for _, s := range list.Sessions {
			if !s.Current && s.ID != "" {
				// Peek c2 to identify exact s2ID.
				bs, err := b.svc.PeekBrowserSession(t.Context(), []string{c2.Value}, "192.0.2.1")
				if err == nil && s.ID == bs.ID {
					s2ID = s.ID
				}
			}
		}
		if s2ID == "" {
			t.Fatal("missing s2ID")
		}

		// DELETE /ui/api/auth/sessions/{id} closes only s2 immediately.
		start := time.Now()
		rDel := httptest.NewRequest("DELETE", testOrigin+"/ui/api/auth/sessions/"+s2ID, nil)
		rDel.AddCookie(c1)
		wDel := httptest.NewRecorder()
		b.h.ServeHTTP(wDel, rDel)
		if wDel.Code != http.StatusOK {
			t.Fatalf("DELETE session = %d", wDel.Code)
		}
		synctest.Wait()
		if !s2.closed() || time.Since(start) != 0 || s1.closed() || s3.closed() {
			t.Fatalf("after DELETE s2: s1=%v s2=%v s3=%v elapsed=%v", s1.closed(), s2.closed(), s3.closed(), time.Since(start))
		}
		if _, body := s2.snapshot(); !strings.Contains(body, "event: session_ended") {
			t.Errorf("s2 missing session_ended: %q", body)
		}

		// Step-up + password change on c1 closes c3 (even though s3 stopped reading!) while keeping s1 open.
		rSU := httptest.NewRequest("POST", testOrigin+"/ui/api/auth/step-up", strings.NewReader(`{"password":"`+pw1+`"}`))
		rSU.AddCookie(c1)
		wSU := httptest.NewRecorder()
		b.h.ServeHTTP(wSU, rSU)
		if wSU.Code != http.StatusOK {
			t.Fatalf("step-up = %d", wSU.Code)
		}
		// Trigger a stalled write on s3 so s3 is actively blocked inside Write when password changes.
		if _, err := b.svc.AddUpstream(admin.WithCaller(t.Context(), admin.Caller{Actor: "operator"}), admin.AddUpstreamRequest{Name: "openai", Preset: "openai"}); err != nil {
			t.Fatal(err)
		}
		synctest.Wait()

		start = time.Now()
		rPw := httptest.NewRequest("POST", testOrigin+"/ui/api/auth/password", strings.NewReader(`{"current_password":"`+pw1+`","new_password":"`+pw2+`"}`))
		rPw.AddCookie(c1)
		wPw := httptest.NewRecorder()
		b.h.ServeHTTP(wPw, rPw)
		if wPw.Code != http.StatusOK {
			t.Fatalf("password change = %d %s", wPw.Code, wPw.Body.String())
		}
		synctest.Wait()
		if !s3.closed() || s1.closed() || time.Since(start) != 0 {
			t.Fatalf("after password change: s1.closed=%v s3.closed=%v elapsed=%v", s1.closed(), s3.closed(), time.Since(start))
		}

		// Reset setup token closes s1 immediately.
		resetTok, err := b.svc.CreateSetupToken(admin.WithCaller(t.Context(), admin.Caller{Actor: "system:reset"}), admin.SetupPurposeReset)
		if err != nil {
			t.Fatal(err)
		}
		start = time.Now()
		rReset := httptest.NewRequest("POST", testOrigin+"/ui/api/auth/setup/"+resetTok.Token, strings.NewReader(`{"password":"reset-password-1234"}`))
		wReset := httptest.NewRecorder()
		b.h.ServeHTTP(wReset, rReset)
		if wReset.Code != http.StatusOK {
			t.Fatalf("reset = %d %s", wReset.Code, wReset.Body.String())
		}
		synctest.Wait()
		if !s1.closed() || time.Since(start) != 0 {
			t.Fatalf("after reset: s1.closed=%v elapsed=%v", s1.closed(), time.Since(start))
		}
		if _, body := s1.snapshot(); !strings.Contains(body, "event: session_ended") {
			t.Errorf("s1 missing session_ended after reset: %q", body)
		}
	})
}
