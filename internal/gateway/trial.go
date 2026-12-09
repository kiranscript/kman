package gateway

import (
	"encoding/json"
	"log/slog"
	"net/http"
	"net/url"
	"time"

	"github.com/kiranscript/kman/internal/meter"
	"github.com/kiranscript/kman/internal/registry"
)

// judged are the stages that hold a request to what its key may ask for, which
// WouldRefuse runs: the proxy's own, so that the two cannot disagree.
var judged = [...]stage{
	(*Gateway).policy,
	(*Gateway).reserve,
}

// WouldRefuse says which code the proxy would refuse a request with, for what
// the request asks: its path, its model, and whether it can be metered. It is ""
// for one the proxy would let through. Nothing is sent, and nothing is spent but
// in m, which must be a meter of the caller's own with no counters.
//
// path is the request's, decoded, and model the one it named, or "". Who sends
// it, how often and what is already spent are not judged, so a spend cap is
// never the answer.
func WouldRefuse(route registry.Route, m *meter.Meter, now time.Time, method, path, model string) string {
	g := &Gateway{opts: Options{Meter: m, Now: func() time.Time { return now }, Log: slog.New(slog.DiscardHandler)}}
	x := &exchange{r: &http.Request{Method: method, URL: &url.URL{Path: path}}, route: route}
	if model != "" {
		x.body, _ = json.Marshal(map[string]string{"model": model}) // a map of strings always marshals
	}
	for _, run := range judged {
		if ref := run(g, x); ref != nil {
			if ref.code == codeSpendCapReached {
				return ""
			}
			return string(ref.code)
		}
	}
	return ""
}
