package adminapi_test

import (
	"context"
	"log/slog"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/adminapi"
)

// deadlineWriter is a response writer that records the read deadlines set on its
// connection, as net/http's does when a ResponseController asks.
type deadlineWriter struct {
	*httptest.ResponseRecorder
	mu        sync.Mutex
	deadlines []time.Time
	flushed   chan struct{}
	once      sync.Once
}

func (w *deadlineWriter) SetReadDeadline(t time.Time) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.deadlines = append(w.deadlines, t)
	return nil
}

func (w *deadlineWriter) FlushError() error {
	w.once.Do(func() { close(w.flushed) })
	return nil
}

// The listener gives every request a read deadline (#170), and a stream is a
// request that lasts for as long as its client stays: it must lift the deadline
// for its connection before it says anything.
func TestTheEventStreamLiftsTheListenersReadDeadline(t *testing.T) {
	s, _ := busServer(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	req := httptest.NewRequest("GET", "/admin/v1/events/stream", nil).WithContext(ctx)
	req.Header.Set("Authorization", "Bearer "+s.owner)
	w := &deadlineWriter{ResponseRecorder: httptest.NewRecorder(), flushed: make(chan struct{})}
	done := make(chan struct{})
	go func() {
		defer close(done)
		adminapi.Handler(s.svc, slog.New(slog.DiscardHandler)).ServeHTTP(w, req)
	}()
	select {
	case <-w.flushed:
	case <-done:
		t.Fatalf("the stream ended before it said anything: %d %s", w.Code, w.Body)
	}
	cancel()
	<-done
	w.mu.Lock()
	defer w.mu.Unlock()
	if len(w.deadlines) == 0 || !w.deadlines[len(w.deadlines)-1].IsZero() {
		t.Errorf("read deadlines set while the stream ran: %v, want the last to be none", w.deadlines)
	}
}
