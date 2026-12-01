package dashboard

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

// lockedLog is read by the test while a timer's goroutine writes to it.
type lockedLog struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (l *lockedLog) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.Write(p)
}

func (l *lockedLog) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.String()
}

// refusing refuses every pasted admin token.
type refusing struct{ readsOnly }

func (refusing) SignInWithAdminToken(context.Context, string, []string, string) (string, error) {
	return "", &admin.Error{Code: admin.CodeUnauthorized}
}

func TestRefusedPastesAreAllCountedAtMostOnceAMinute(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		origin, err := ParseOrigin("http://kman.localhost:8081", false)
		if err != nil {
			t.Fatal(err)
		}
		var log lockedLog
		s := New(origin, refusing{readsOnly{t: t}}, Options{Log: slog.New(slog.NewTextHandler(&log, nil))})
		h := s.Wrap(http.NotFoundHandler())
		paste := func(times int) {
			t.Helper()
			for range times {
				r := httptest.NewRequest("POST", "http://kman.localhost:8081/ui/login", strings.NewReader("token=wrong"))
				r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
				w := httptest.NewRecorder()
				h.ServeHTTP(w, r)
				if w.Code != http.StatusUnauthorized {
					t.Fatalf("wrong token: %d", w.Code)
				}
			}
		}
		logged := func(want ...string) {
			t.Helper()
			synctest.Wait()
			var got []string
			for line := range strings.Lines(log.String()) {
				if _, count, ok := strings.Cut(line, "failed_attempts="); ok {
					got = append(got, strings.TrimSpace(count))
				}
			}
			if strings.Join(got, " ") != strings.Join(want, " ") {
				t.Errorf("logged counts %v, want %v", got, want)
			}
		}

		paste(50)
		logged("1")
		time.Sleep(time.Minute) // a burst and then silence is still reported
		logged("1", "49")
		paste(1) // within a minute of the last line
		logged("1", "49")
		time.Sleep(time.Minute)
		logged("1", "49", "1")
		time.Sleep(time.Minute) // nothing to report
		logged("1", "49", "1")
		paste(3) // after a quiet minute the first is logged at once
		logged("1", "49", "1", "1")
		s.Close() // kman stops before the minute ends
		logged("1", "49", "1", "1", "2")
		s.Close()
		logged("1", "49", "1", "1", "2")
	})
}
