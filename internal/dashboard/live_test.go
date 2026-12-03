package dashboard

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

// A feed made with onChange reads again when the install changes, at most once
// a second, and sends only what is then different.
func TestAFeedSendsWhatChanged(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		in := newBubbleInstall(t)
		ctx, cancel := context.WithCancel(in.owner(t.Context()))
		defer cancel()
		var mu sync.Mutex
		reads := 0
		feed := in.ui.onChange(func(ctx context.Context, _ string) ([]update, error) {
			mu.Lock()
			reads++
			mu.Unlock()
			tokens, err := in.svc.ListAdminTokens(ctx)
			region, hintErr := regionUpdate(ctx, "words", hint("Incident"))
			if err == nil {
				err = hintErr
			}
			// One part follows the install; the other never differs but for the
			// ids a drawing gives it.
			return []update{countUpdate("keys", len(tokens.Tokens)), region}, err
		})
		now, changes, err := feed(ctx, "/ui/")
		if err != nil || len(now) != 2 || now[0].Count != 1 {
			t.Fatalf("the current state: %+v %v", now, err)
		}
		create := func(name string) {
			t.Helper()
			if _, err := in.svc.CreateAdminToken(ctx, admin.CreateAdminTokenRequest{Name: name}); err != nil {
				t.Fatal(err)
			}
		}
		next := func() []update {
			t.Helper()
			synctest.Wait()
			select {
			case u := <-changes:
				return u
			default:
				return nil
			}
		}
		create("second")
		if got := next(); len(got) != 1 || got[0].Op != "count" || got[0].Count != 2 {
			t.Fatalf("after a change: %+v", got)
		}
		create("third")
		create("fourth")
		if got := next(); got != nil {
			t.Errorf("read again within a second: %+v", got)
		}
		time.Sleep(time.Second)
		if got := next(); len(got) != 1 || got[0].Count != 4 {
			t.Errorf("a second later: %+v", got)
		}
		time.Sleep(time.Second)
		synctest.Wait()
		mu.Lock()
		before := reads
		mu.Unlock()
		time.Sleep(time.Minute) // what only time changes is read once a minute
		if got := next(); got != nil {
			t.Errorf("nothing changed, and %+v was sent", got)
		}
		mu.Lock()
		defer mu.Unlock()
		if reads != before+1 {
			t.Errorf("%d reads in a quiet minute, want 1", reads-before)
		}
	})
}

// bubbleInstall is a dashboard over the real service, on the clock of a
// synctest bubble.
type bubbleInstall struct {
	svc    *admin.Service
	ui     *Server
	h      http.Handler
	secret string
}

func newBubbleInstall(t *testing.T) *bubbleInstall {
	t.Helper()
	db, err := store.Open(t.Context(), store.Options{Dir: t.TempDir(), Now: time.Now()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	origin, err := ParseOrigin("http://kman.localhost:8081", false)
	if err != nil {
		t.Fatal(err)
	}
	in := &bubbleInstall{svc: admin.New(admin.Options{Store: db, Now: time.Now, Prices: freshPrices(time.Now)})}
	in.ui = New(origin, in.svc, Options{Now: time.Now})
	in.h = in.ui.Wrap(http.NotFoundHandler())
	token, err := in.svc.CreateAdminToken(in.owner(t.Context()), admin.CreateAdminTokenRequest{Name: "owner"})
	if err != nil {
		t.Fatal(err)
	}
	in.secret = token.Secret
	return in
}

func (in *bubbleInstall) owner(ctx context.Context) context.Context {
	return admin.WithCaller(ctx, admin.Caller{Actor: "owner"})
}

func (in *bubbleInstall) signIn(t *testing.T) *http.Cookie {
	t.Helper()
	value, err := in.svc.SignInWithAdminToken(t.Context(), in.secret, nil, "192.0.2.1")
	if err != nil {
		t.Fatal(err)
	}
	return &http.Cookie{Name: in.ui.origin.cookieName(), Value: value}
}

// openedStream is a live stream as its browser sees it.
type openedStream struct {
	mu     sync.Mutex
	status int
	header http.Header
	body   strings.Builder
	done   chan struct{}
	leave  context.CancelFunc
	// A browser that has stopped reading holds every write until the
	// write's deadline, as a full socket does.
	stalled  bool
	deadline time.Time
	moved    chan struct{} // closed when the deadline changes
	// readSet is each read deadline the stream set on its connection.
	readSet []time.Time
}

func (s *openedStream) SetReadDeadline(d time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.readSet = append(s.readSet, d)
	return nil
}

// stopReading has the browser read nothing more.
func (s *openedStream) stopReading() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.stalled = true
}

func (s *openedStream) SetWriteDeadline(d time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.deadline = d
	if s.moved != nil {
		close(s.moved)
	}
	s.moved = make(chan struct{})
	return nil
}

func (s *openedStream) Header() http.Header { return s.header }
func (s *openedStream) Flush()              {}
func (s *openedStream) WriteHeader(status int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.status = status
}
func (s *openedStream) Write(b []byte) (int, error) {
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

func (s *openedStream) sent() (int, string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.status, s.body.String()
}

func (s *openedStream) closed() bool {
	select {
	case <-s.done:
		return true
	default:
		return false
	}
}

// open opens the stream of one page and returns once it has said what it will.
func (in *bubbleInstall) open(t *testing.T, cookie *http.Cookie, page string) *openedStream {
	t.Helper()
	return in.openNth(t, cookie, page, 0)
}

// openNth opens the nth stream a page has opened, as the page numbers them: 0
// for one that says nothing of its place in that order.
func (in *bubbleInstall) openNth(t *testing.T, cookie *http.Cookie, page string, n int) *openedStream {
	t.Helper()
	ctx, leave := context.WithCancel(t.Context())
	s := &openedStream{header: http.Header{}, done: make(chan struct{}), leave: leave}
	address := "http://kman.localhost:8081/ui/stream?page=" + page + "&path=%2Fui%2F"
	if n > 0 {
		address += "&nth=" + strconv.Itoa(n)
	}
	r := httptest.NewRequest("GET", address, nil).WithContext(ctx)
	r.AddCookie(cookie)
	go func() {
		defer close(s.done)
		in.h.ServeHTTP(s, r)
	}()
	t.Cleanup(func() { leave(); <-s.done })
	synctest.Wait()
	return s
}

// pageNumber is a page id, the nth of a test.
func pageNumber(n int) string {
	return strings.Repeat("A", 24) + string(rune('A'+n/26)) + string(rune('A'+n%26))
}

func TestStreamsCloseWithTheirSession(t *testing.T) {
	for _, tc := range []struct {
		name string
		end  func(t *testing.T, in *bubbleInstall, c *http.Cookie)
	}{
		{"sign-out", func(t *testing.T, in *bubbleInstall, c *http.Cookie) {
			r := httptest.NewRequest("POST", "http://kman.localhost:8081/ui/logout", nil)
			r.AddCookie(c)
			w := httptest.NewRecorder()
			in.h.ServeHTTP(w, r)
			if w.Code != 303 {
				t.Fatalf("sign-out: %d", w.Code)
			}
		}},
		{"rotation", func(t *testing.T, in *bubbleInstall, _ *http.Cookie) {
			if _, err := in.svc.RotateAdminToken(in.owner(t.Context()), admin.AdminTokenName{Name: "owner"}); err != nil {
				t.Fatal(err)
			}
		}},
		{"revocation", func(t *testing.T, in *bubbleInstall, _ *http.Cookie) {
			ctx := in.owner(t.Context())
			if _, err := in.svc.CreateAdminToken(ctx, admin.CreateAdminTokenRequest{Name: "other"}); err != nil {
				t.Fatal(err)
			}
			if _, err := in.svc.RevokeAdminToken(ctx, admin.AdminTokenName{Name: "owner"}); err != nil {
				t.Fatal(err)
			}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				in := newBubbleInstall(t)
				c := in.signIn(t)
				first, second := in.open(t, c, pageNumber(1)), in.open(t, c, pageNumber(2))
				if status, body := first.sent(); status != 200 || !strings.Contains(body, "event: ready") || first.closed() {
					t.Fatalf("an open stream: %d %q", status, body)
				}
				start := time.Now()
				tc.end(t, in, c)
				synctest.Wait()
				if !first.closed() || !second.closed() || time.Since(start) != 0 {
					t.Errorf("streams still open after %s: %v %v", tc.name, !first.closed(), !second.closed())
				}
			})
		})
	}
	t.Run("timeout", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			in := newBubbleInstall(t)
			s := in.open(t, in.signIn(t), pageNumber(1))
			time.Sleep(15 * time.Second)
			synctest.Wait()
			if _, body := s.sent(); strings.Count(body, ": beat\n\n") != 1 {
				t.Errorf("after 15 s: %q", body)
			}
			time.Sleep(12*time.Hour - 30*time.Second)
			synctest.Wait()
			if s.closed() {
				t.Fatal("closed before the session timed out")
			}
			time.Sleep(15*time.Second + 15*time.Second) // the timeout, and a heartbeat
			synctest.Wait()
			if !s.closed() {
				t.Error("still open 15 s after the session timed out")
			}
		})
	})
	// A write to a browser that stopped reading never returns by itself, so
	// the stream cannot wait in it for its next session check (#171).
	t.Run("timeout, with the browser not reading", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			in := newBubbleInstall(t)
			s := in.open(t, in.signIn(t), pageNumber(1))
			s.stopReading()
			time.Sleep(12*time.Hour + 2*heartbeat)
			synctest.Wait()
			if !s.closed() {
				t.Error("still open after the session timed out")
			}
		})
	})
}

// The listener gives every request a read deadline (#170), and a stream is a
// request that lasts as long as its browser stays: it lifts the deadline.
func TestAStreamLiftsTheListenersReadDeadline(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		in := newBubbleInstall(t)
		s := in.open(t, in.signIn(t), pageNumber(1))
		if _, body := s.sent(); !strings.Contains(body, "event: ready") {
			t.Fatalf("an open stream: %q", body)
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		if n := len(s.readSet); n == 0 || !s.readSet[n-1].IsZero() {
			t.Errorf("read deadlines set while the stream ran: %v, want the last to be none", s.readSet)
		}
	})
}

// A page that opens a stream again closes the one it had, and the browser may
// send the two requests to kman in either order on a busy machine. The one
// that was opened first, which reaches kman last, is refused: it must not end the
// stream the page is on, which the page would then take for a loss of the
// server and go quiet until it had checked.
func TestAnOlderStreamOfAPageDoesNotReplaceTheNewerOne(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		in := newBubbleInstall(t)
		c := in.signIn(t)
		newer := in.openNth(t, c, pageNumber(1), 2)
		older := in.openNth(t, c, pageNumber(1), 1)
		if status, _ := older.sent(); status != http.StatusConflict {
			t.Errorf("the older stream: %d, want 409", status)
		}
		if newer.closed() {
			t.Error("the older stream ended the newer one")
		}
		if status, body := newer.sent(); status != 200 || !strings.Contains(body, "event: ready") {
			t.Errorf("the newer stream: %d %q", status, body)
		}
		// A page's next stream still replaces its last.
		next := in.openNth(t, c, pageNumber(1), 3)
		if status, _ := next.sent(); status != 200 || !newer.closed() {
			t.Errorf("the page's third stream: %d, the second closed: %v", status, newer.closed())
		}
	})
}

func TestTheStreamsAreCapped(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		in := newBubbleInstall(t)
		n := 0
		open := func(c *http.Cookie) *openedStream {
			n++
			return in.open(t, c, pageNumber(n))
		}
		first := in.signIn(t)
		var of []*openedStream
		for range 6 {
			of = append(of, open(first))
		}
		for _, s := range of {
			if status, _ := s.sent(); status != 200 || s.closed() {
				t.Fatalf("one of six: %d", status)
			}
		}
		if status, _ := open(first).sent(); status != 429 {
			t.Errorf("a seventh of one session: %d, want 429", status)
		}
		// A page that opens its stream again replaces it.
		replaced := of[0]
		again := in.open(t, first, pageNumber(1))
		if status, _ := again.sent(); status != 200 || !replaced.closed() {
			t.Errorf("a page's second stream: %d, the first closed: %v", status, replaced.closed())
		}
		// 64 in all: ten more sessions fill it to 64 and no further.
		open64 := 6
		for range 10 {
			c := in.signIn(t)
			for range 6 {
				status, _ := open(c).sent()
				if want := map[bool]int{true: 200, false: 429}[open64 < 64]; status != want {
					t.Fatalf("stream %d in all: %d, want %d", open64+1, status, want)
				}
				if status == 200 {
					open64++
				}
			}
		}
		// A place comes free when a page leaves.
		of[1].leave()
		synctest.Wait()
		if status, _ := open(first).sent(); status != 200 {
			t.Errorf("after one left: %d", status)
		}
		// Stopping ends them all and takes no more.
		in.ui.StopStreams()
		synctest.Wait()
		if !again.closed() || !of[2].closed() {
			t.Error("streams still open after kman began to stop")
		}
		if status, _ := open(first).sent(); status == 200 {
			t.Error("a stream was opened while kman stops")
		}
	})
}
