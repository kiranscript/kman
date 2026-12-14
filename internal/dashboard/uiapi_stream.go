package dashboard

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sync"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

var (
	apiStreamKeepAlive  = 15 * time.Second
	apiStreamSendWithin = 15 * time.Second
)

func (st *apiStreams) admit(sessionID string, end context.CancelFunc) (release func(), ok bool) {
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.stopped {
		return nil, false
	}
	ofSession := 0
	for entry := range st.open {
		if entry.sessionID == sessionID {
			ofSession++
		}
	}
	if ofSession >= st.perSession || len(st.open) >= st.inAll {
		return nil, false
	}
	if st.open == nil {
		st.open = make(map[*apiStreamEntry]struct{})
	}
	entry := &apiStreamEntry{sessionID: sessionID, end: end}
	st.open[entry] = struct{}{}
	return func() {
		st.mu.Lock()
		defer st.mu.Unlock()
		delete(st.open, entry)
	}, true
}

func (s *Server) handleUIStream(w http.ResponseWriter, r *http.Request) {
	if s.auth == nil {
		writeUIAPIError(w, http.StatusServiceUnavailable, "unavailable", "dashboard service is unavailable")
		return
	}
	cookies, ip := s.cookies(r), s.clientIP(r)
	session, err := s.auth.PeekBrowserSession(r.Context(), cookies, ip)
	if err != nil {
		if unauthorized(err) {
			w.Header().Set("Kman-Session", "ended")
			writeUIAPIError(w, http.StatusUnauthorized, string(admin.CodeUnauthorized), err.Error())
			return
		}
		s.writeUIAdminError(w, r.URL.Path, err)
		return
	}

	ctx, end := context.WithCancel(admin.WithCaller(r.Context(), session.Caller))
	defer end()

	release, admitted := s.apiStreams.admit(session.ID, end)
	if !admitted {
		writeUIAPIError(w, http.StatusTooManyRequests, string(admin.CodeRateLimited), "too many active streams")
		return
	}
	defer release()

	changed, err := s.auth.WatchChanges(ctx)
	if err != nil {
		s.writeUIAdminError(w, r.URL.Path, err)
		return
	}

	q := r.URL.Query()
	keyID := q.Get("key_id")
	if keyID == "" {
		keyID = q.Get("key")
	}
	kind := q.Get("kind")
	code := q.Get("code")
	wantEvents := q.Get("feed") == "1" || q.Get("feed") == "true" ||
		q.Get("events") == "1" || q.Get("events") == "true" ||
		keyID != "" || kind != "" || code != ""

	var evStream admin.EventStream
	var evEvents <-chan admin.Event
	if wantEvents {
		evStream, err = s.auth.WatchEvents(ctx, admin.EventStreamQuery{Key: keyID, Kind: kind, Code: code})
		if err != nil {
			s.writeUIAdminError(w, r.URL.Path, err)
			return
		}
		defer evStream.Close()
		evEvents = evStream.Events()
	}

	rc := http.NewResponseController(w)
	// Lift the listener's request read deadline before streaming.
	_ = rc.SetReadDeadline(time.Time{})
	unblocked := make(chan struct{})
	stopWriteBlock := context.AfterFunc(ctx, func() {
		defer close(unblocked)
		_ = rc.SetWriteDeadline(time.Unix(1, 0))
	})
	defer func() {
		if !stopWriteBlock() {
			<-unblocked
		}
	}()

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)

	var mu sync.Mutex
	var sending bool
	watched := make(chan struct{})
	go func() {
		defer close(watched)
		select {
		case <-session.Ended():
			mu.Lock()
			if sending {
				_ = rc.SetWriteDeadline(time.Unix(1, 0))
			}
			mu.Unlock()
		case <-ctx.Done():
		}
	}()
	defer func() {
		end()
		<-watched
	}()

	type frameOutcome int
	const (
		frameSent frameOutcome = iota
		frameAbortedEnded
		frameWriteFailed
	)
	writeFrame := func(frame string, abortOnEnded bool) frameOutcome {
		late := time.AfterFunc(apiStreamSendWithin, end)
		defer late.Stop()
		if abortOnEnded {
			mu.Lock()
			select {
			case <-session.Ended():
				mu.Unlock()
				return frameAbortedEnded
			default:
			}
			sending = true
			mu.Unlock()
			defer func() {
				mu.Lock()
				sending = false
				mu.Unlock()
			}()
		} else {
			mu.Lock()
			_ = rc.SetWriteDeadline(time.Time{})
			mu.Unlock()
		}
		if _, err := io.WriteString(w, frame); err != nil {
			return frameWriteFailed
		}
		if rc.Flush() != nil {
			return frameWriteFailed
		}
		return frameSent
	}
	send := func(frame string) frameOutcome { return writeFrame(frame, true) }
	sendFinal := func(frame string) { _ = writeFrame(frame, false) }

	if out := send(": kman stream\n\n"); out != frameSent {
		if out == frameAbortedEnded {
			sendFinal("event: session_ended\ndata: {\"reason\":\"revoked\"}\n\n")
		}
		return
	}

	var told int64
	missed := func() bool {
		if evStream == nil {
			return true
		}
		n := evStream.Missed()
		if n == told {
			return true
		}
		told = n
		return send(fmt.Sprintf("event: dropped\ndata: {\"missed\":%d}\n\n", n)) == frameSent
	}

	tick := time.NewTicker(apiStreamKeepAlive)
	defer tick.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-session.Ended():
			sendFinal("event: session_ended\ndata: {\"reason\":\"revoked\"}\n\n")
			return
		default:
		}

		select {
		case <-ctx.Done():
			return
		case <-session.Ended():
			sendFinal("event: session_ended\ndata: {\"reason\":\"revoked\"}\n\n")
			return
		case <-changed:
			if out := send("event: invalidate\ndata: {}\n\n"); out != frameSent {
				if out == frameAbortedEnded {
					sendFinal("event: session_ended\ndata: {\"reason\":\"revoked\"}\n\n")
				}
				return
			}
		case e, ok := <-evEvents:
			if !ok {
				missed()
				return
			}
			data, err := json.Marshal(e)
			if err != nil {
				s.log.Error("ui api stream marshal event failed", "err", err)
				return
			}
			if send(fmt.Sprintf("event: request\ndata: %s\n\n", data)) != frameSent || !missed() {
				return
			}
		case <-tick.C:
			live, err := s.auth.PeekBrowserSession(ctx, cookies, ip)
			if err != nil {
				if unauthorized(err) {
					sendFinal("event: session_ended\ndata: {\"reason\":\"expired\"}\n\n")
					return
				}
				s.log.Error("ui api stream peek failed", "err", err)
				return
			}
			if live.ID != session.ID {
				sendFinal("event: session_ended\ndata: {\"reason\":\"expired\"}\n\n")
				return
			}
			if !missed() || send(": keepalive\n\n") != frameSent {
				return
			}
		}
	}
}
