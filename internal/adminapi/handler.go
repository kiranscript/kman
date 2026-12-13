package adminapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

// maxBody is the largest request body the API reads.
const maxBody = 1 << 20

// RouteInfo describes one mounted Admin API route for an AuthFunc.
type RouteInfo struct {
	ID     string // OpenAPI operationId, e.g. "listKeys"
	Method string // HTTP method, e.g. "GET", "POST"
	Path   string // route path under prefix, e.g. "/keys"
}

// AuthFunc authenticates and authorizes a request for a mounted route. When ok
// is false, AuthFunc must have written the error response to w. When ok is
// true, the returned context (carrying admin.Caller) is passed to the handler.
type AuthFunc func(w http.ResponseWriter, r *http.Request, info RouteInfo) (context.Context, bool)

// Handler serves the API under Prefix. Every route but the OpenAPI document
// needs an admin token as a bearer token; nothing else, such as a
// dashboard cookie, is ever accepted. Internal errors are logged to log and
// answered without detail.
func Handler(svc Service, log *slog.Logger) http.Handler {
	return HandlerWith(Prefix, svc, log, bearerAuth(svc, log))
}

// HandlerWith mounts the shared Admin API route table under prefix using auth
// to authenticate and authorize each route.
func HandlerWith(prefix string, svc Service, log *slog.Logger, auth AuthFunc) http.Handler {
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}
	if auth == nil {
		panic("adminapi: nil AuthFunc")
	}
	prefix = strings.TrimRight(prefix, "/")
	if prefix != "" && !strings.HasPrefix(prefix, "/") {
		prefix = "/" + prefix
	}
	doc, docErr := OpenAPI()
	mux := http.NewServeMux()
	for _, rt := range routes {
		mux.Handle(rt.method+" "+prefix+rt.path, serveRoute(svc, log, rt, auth))
	}
	mux.HandleFunc("GET "+prefix+docPath, func(w http.ResponseWriter, r *http.Request) {
		if docErr != nil {
			internalError(w, log, docErr)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Write(doc)
	})
	mux.HandleFunc(prefix+"/", func(w http.ResponseWriter, r *http.Request) {
		writeError(w, http.StatusNotFound, &admin.Error{Code: admin.CodeNotFound, Message: "no such admin API route: " + r.Method + " " + r.URL.Path})
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Responses carry secrets and the install's state: never cache them.
		w.Header().Set("Cache-Control", "no-store")
		mux.ServeHTTP(w, r)
	})
}

func bearerAuth(svc Service, log *slog.Logger) AuthFunc {
	return func(w http.ResponseWriter, r *http.Request, _ RouteInfo) (context.Context, bool) {
		secret, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if !ok {
			unauthorized(w, &admin.Error{Code: admin.CodeUnauthorized, Message: "send an admin token as Authorization: Bearer kma_..."})
			return nil, false
		}
		secret = strings.TrimSpace(secret)
		actor, err := svc.Authenticate(r.Context(), secret)
		if err != nil {
			var ae *admin.Error
			if errors.As(err, &ae) {
				unauthorized(w, ae)
			} else {
				internalError(w, log, err)
			}
			return nil, false
		}
		ctx := admin.WithCaller(r.Context(), admin.Caller{Actor: actor, ClientIP: clientIP(r)})
		ctx = admin.WithAdminTokenProof(ctx, secret)
		return ctx, true
	}
}

// serveRoute authenticates with auth and runs rt.
func serveRoute(svc Service, log *slog.Logger, rt route, auth AuthFunc) http.Handler {
	info := RouteInfo{ID: rt.id, Method: rt.method, Path: rt.path}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx, ok := auth(w, r, info)
		if !ok {
			return
		}
		var req any
		if rt.req != nil {
			var err error
			if req, err = bind(r, rt.req); err != nil {
				writeError(w, http.StatusBadRequest, &admin.Error{Code: admin.CodeInvalid, Message: err.Error()})
				return
			}
		}
		if rt.download != nil {
			serveDownload(w, log, rt, svc, ctx)
			return
		}
		if rt.stream != nil {
			serveStream(w, r, log, rt, svc, ctx, req)
			return
		}
		resp, err := rt.call(ctx, svc, req)
		if err != nil {
			var ae *admin.Error
			if !errors.As(err, &ae) {
				internalError(w, log, err)
				return
			}
			writeError(w, statusOf(ae.Code), ae)
			return
		}
		writeJSON(w, rt.status, resp)
	})
}

// serveDownload answers with the file rt makes, as it is, and removes the
// server's copy of it when it is sent or the client goes away.
func serveDownload(w http.ResponseWriter, log *slog.Logger, rt route, svc Service, ctx context.Context) {
	d, err := rt.download(ctx, svc)
	if err != nil {
		var ae *admin.Error
		if !errors.As(err, &ae) {
			internalError(w, log, err)
			return
		}
		writeError(w, statusOf(ae.Code), ae)
		return
	}
	defer d.Body.Close()
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", `attachment; filename="`+d.Name+`"`)
	w.Header().Set("Content-Length", strconv.FormatInt(d.Size, 10))
	w.WriteHeader(rt.status)
	if _, err := io.Copy(w, d.Body); err != nil {
		log.Warn("admin API: a download was cut short", "route", rt.id, "err", err)
	}
}

// keepAliveEvery is how often a stream with nothing to say says so, so that a
// proxy or a client does not take it for dead.
var keepAliveEvery = 15 * time.Second

// serveStream answers with server-sent events until the client leaves, the
// stream ends, or kman stops. A stream that cannot be opened is an ordinary
// error response: the status is not sent until it is. Each event is one message
// with the event as its JSON data; a client that fell behind is told how many it
// missed, in an event: dropped message.
func serveStream(w http.ResponseWriter, r *http.Request, log *slog.Logger, rt route, svc Service, ctx context.Context, req any) {
	st, err := rt.stream(ctx, svc, req)
	if err != nil {
		var ae *admin.Error
		if !errors.As(err, &ae) {
			internalError(w, log, err)
			return
		}
		writeError(w, statusOf(ae.Code), ae)
		return
	}
	defer st.Close()
	rc := http.NewResponseController(w)
	// The listener bounds how long a request may take to arrive, and a stream
	// is a request that lasts as long as its client stays (#170).
	rc.SetReadDeadline(time.Time{})
	h := w.Header()
	h.Set("Content-Type", "text/event-stream")
	h.Set("X-Accel-Buffering", "no") // a reverse proxy must not hold the events back
	w.WriteHeader(rt.status)
	send := func(format string, args ...any) bool {
		if _, err := fmt.Fprintf(w, format, args...); err != nil {
			return false
		}
		return rc.Flush() == nil
	}
	if !send(": kman event stream\n\n") {
		return
	}
	tick := time.NewTicker(keepAliveEvery)
	defer tick.Stop()
	var told int64
	missed := func() bool {
		n := st.Missed()
		if n == told {
			return true
		}
		told = n
		return send("event: dropped\ndata: {\"missed\":%d}\n\n", n)
	}
	for {
		select {
		case e, ok := <-st.Events():
			if !ok {
				missed() // what it lost at the very end is still told
				return
			}
			b, err := json.Marshal(e)
			if err != nil {
				log.Error("admin API: an event could not be encoded", "err", err)
				return
			}
			if !send("data: %s\n\n", b) || !missed() {
				return
			}
		case <-tick.C:
			if !missed() || !send(": keepalive\n\n") {
				return
			}
		case <-r.Context().Done():
			return
		}
	}
}

// statusOf is the HTTP status of an admin error code.
func statusOf(c admin.Code) int {
	switch c {
	case admin.CodeInvalid:
		return http.StatusBadRequest
	case admin.CodeNotFound:
		return http.StatusNotFound
	case admin.CodeConflict:
		return http.StatusConflict
	case admin.CodeUnauthorized:
		return http.StatusUnauthorized
	}
	return http.StatusInternalServerError
}

// clientIP is the address a request came from, "" over a Unix socket.
// trusted_proxies is deliberately not consulted: it is for the proxy listener,
// and the admin listener is meant to be reached directly.
func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return ""
	}
	return host
}

// ErrorResponse is the body of every error.
type ErrorResponse struct {
	Error admin.Error `json:"error"`
}

func writeError(w http.ResponseWriter, status int, e *admin.Error) {
	writeJSON(w, status, ErrorResponse{Error: *e})
}

func unauthorized(w http.ResponseWriter, e *admin.Error) {
	w.Header().Set("WWW-Authenticate", `Bearer realm="kman admin"`)
	writeError(w, http.StatusUnauthorized, e)
}

func internalError(w http.ResponseWriter, log *slog.Logger, err error) {
	log.Error("admin API", "err", err)
	writeJSON(w, http.StatusInternalServerError, ErrorResponse{Error: admin.Error{Code: "internal", Message: "internal error: see the kman serve log"}})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	b, err := json.Marshal(v)
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	w.Write(append(b, '\n'))
}
