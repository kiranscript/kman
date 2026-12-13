package dashboard

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"sync"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

// What a page uses to follow the server: its live stream, and the two routes
// it asks before it trusts the server again after losing it (ADR 0016).

const (
	streamsPerSession = 6
	streamsInAll      = 64
	// heartbeat is how often a quiet stream says it is still there, and how
	// often its session is checked.
	heartbeat = 15 * time.Second
	// sendWithin is how long a stream waits for its browser to take one
	// write. A browser that has stopped reading costs its stream, so that the
	// stream cannot outlive its session, which is checked between writes.
	sendWithin = heartbeat
)

// A page id is rand.Text's. A nonce is at least 16 random bytes as base64url.
var (
	pageIDPattern = regexp.MustCompile(`^[A-Z2-7]{26}$`)
	noncePattern  = regexp.MustCompile(`^[A-Za-z0-9_-]{22,128}$`)
)

// pageIdentity is what a signed-in page is given to ask for proof with.
type pageIdentity struct{ id, key string }

func (s *Server) newPage() pageIdentity {
	id := rand.Text()
	return pageIdentity{id: id, key: base64.RawURLEncoding.EncodeToString(s.pageKey(id))}
}

func (s *Server) pageKey(id string) []byte { return sum(s.runKey[:], id) }

func sum(key []byte, message string) []byte {
	m := hmac.New(sha256.New, key)
	io.WriteString(m, message)
	return m.Sum(nil)
}

// alive answers a nonce's HMAC under the asking page's key. It needs no
// session and the page sends no cookie, so it proves the run to the page and
// nothing to the server.
func (s *Server) alive(w http.ResponseWriter, r *http.Request, _ admin.DashboardSession) {
	query := r.URL.Query()
	id, nonce := query.Get("page"), query.Get("nonce")
	if !pageIDPattern.MatchString(id) || !noncePattern.MatchString(nonce) {
		http.Error(w, "Bad request", http.StatusBadRequest)
		return
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	io.WriteString(w, base64.RawURLEncoding.EncodeToString(sum(s.pageKey(id), nonce)))
}

// sessionCheck is reached only with a live session.
func (s *Server) sessionCheck(w http.ResponseWriter, _ *http.Request, _ admin.DashboardSession) {
	w.WriteHeader(http.StatusNoContent)
}

// streams is the live streams open now, counted apart from the admin API's.
type streams struct {
	mu         sync.Mutex
	open       map[streamID]*openStream
	perSession int
	inAll      int
	stopped    bool
}

// A page has one stream: a newer one of the same page replaces it.
type streamID struct {
	session [32]byte
	page    string
}

type openStream struct {
	end context.CancelFunc
	nth int
}

// admit counts a new stream, unless there are too many or they were stopped,
// or the page has opened another since. A page numbers its streams, the nth
// being the nth it opened; 0 says nothing of the order. It reports the status
// to answer with when it refuses.
func (st *streams) admit(id streamID, nth int, end context.CancelFunc) (release func(), refused int) {
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.stopped {
		return nil, http.StatusTooManyRequests
	}
	if previous := st.open[id]; previous != nil {
		// The page closes a stream as it opens the next, and the two requests
		// may reach kman in either order. The older, arriving late, must not
		// end the one the page is on.
		if nth != 0 && nth < previous.nth {
			return nil, http.StatusConflict
		}
		previous.end()
	} else {
		ofSession := 0
		for other := range st.open {
			if other.session == id.session {
				ofSession++
			}
		}
		if ofSession >= st.perSession || len(st.open) >= st.inAll {
			return nil, http.StatusTooManyRequests
		}
	}
	if st.open == nil {
		st.open = map[streamID]*openStream{}
	}
	mine := &openStream{end: end, nth: nth}
	st.open[id] = mine
	return func() {
		st.mu.Lock()
		defer st.mu.Unlock()
		if st.open[id] == mine {
			delete(st.open, id)
		}
	}, 0
}

// StopStreams ends every live stream and refuses new ones. kman serve calls it
// when it starts to shut down, so that an open page does not keep the listener
// from closing.
func (s *Server) StopStreams() {
	s.streams.mu.Lock()
	s.streams.stopped = true
	for _, open := range s.streams.open {
		open.end()
	}
	s.streams.mu.Unlock()
	s.apiStreams.stopAll()
}

// stream sends one page its live updates as server-sent events: the current
// state first, then each change, until the page leaves or its session ends.
func (s *Server) stream(w http.ResponseWriter, r *http.Request, session admin.DashboardSession) {
	page := r.URL.Query().Get("page")
	if !pageIDPattern.MatchString(page) {
		http.Error(w, "Bad request", http.StatusBadRequest)
		return
	}
	ctx, end := context.WithCancel(r.Context())
	defer end()
	nth := 0
	if said := r.URL.Query().Get("nth"); said != "" {
		var err error
		if nth, err = strconv.Atoi(said); err != nil || nth < 1 || nth > 1<<30 {
			http.Error(w, "Bad request", http.StatusBadRequest)
			return
		}
	}
	release, refused := s.streams.admit(streamID{session.ID(), page}, nth, end)
	if refused == http.StatusConflict {
		http.Error(w, "A newer stream of this page is open", refused)
		return
	} else if refused != 0 {
		http.Error(w, "Too many live streams", refused)
		return
	}
	defer release()
	now, changes, err := s.openFeeds(ctx, returnPath(r.URL.Query().Get("path")))
	if err != nil {
		s.internalError(w, streamPath)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("X-Accel-Buffering", "no") // nginx would hold the events back
	control := http.NewResponseController(w)
	// The listener bounds how long a request may take to arrive, and a stream
	// is a request that lasts as long as its browser stays (#170).
	control.SetReadDeadline(time.Time{})
	// An ended stream must not wait for a client that stopped reading: a
	// deadline in the past fails the write it is blocked in.
	unblocked := make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		defer close(unblocked)
		control.SetWriteDeadline(time.Unix(1, 0))
	})
	defer func() {
		if !stop() {
			<-unblocked
		}
	}()
	watched := make(chan struct{})
	go func() {
		defer close(watched)
		select {
		case <-session.Ended():
			end()
		case <-ctx.Done():
		}
	}()
	defer func() { end(); <-watched }()
	send := func(frame string) bool {
		late := time.AfterFunc(sendWithin, end)
		defer late.Stop()
		_, err := io.WriteString(w, frame)
		return err == nil && control.Flush() == nil
	}
	sendAll := func(updates []update) bool {
		for _, u := range updates {
			data, err := json.Marshal(u) // JSON has no line breaks, so one data line holds it
			if err != nil {
				s.log.Error("dashboard request failed", "route", streamPath)
				return false
			}
			if !send(fmt.Sprintf("event: update\ndata: %s\n\n", data)) {
				return false
			}
		}
		return true
	}
	if !sendAll(now) || !send("event: ready\ndata: {}\n\n") {
		return
	}
	beat := time.NewTicker(heartbeat)
	defer beat.Stop()
	cookies, ip := s.cookies(r), s.clientIP(r)
	for {
		select {
		case <-ctx.Done():
			return
		case <-beat.C:
			live, err := s.auth.PeekDashboardSession(ctx, cookies, ip)
			if err != nil || live.ID() != session.ID() || !send(": beat\n\n") {
				return
			}
		case updates := <-changes:
			if !sendAll(updates) {
				return
			}
		}
	}
}
