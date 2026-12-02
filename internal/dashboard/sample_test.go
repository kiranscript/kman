package dashboard

// The sample: pages made of the design system's parts, with made-up data,
// served in place of the sections' own. The browser tests drive it, and its
// screenshots show the parts as pages use them.

import (
	"context"
	"io"
	"net/http"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/a-h/templ"

	"github.com/kiranscript/kman/internal/admin"
)

const sampleSecret = "kmn_k7Qm2xPa_SAMPLEnotarealsecret000000000000000000"

// hostile is text of the kind someone with a leaked key may send.
const hostile = "<img src=x onerror=alert(1)> \u202eevil\u202c\r\nnext"

type sample struct {
	changes atomic.Int64 // POSTs the sample's controls made

	mu        sync.Mutex
	incidents []listRow
	followers []chan []update
	// slow, while open, holds the slow pane back.
	slow chan struct{}
}

func newSample() *sample {
	f := &sample{slow: make(chan struct{})}
	titles := []string{"ci-deploy", "web-chat-prod", "payments-worker", "staging-batch", "notebook", "canary-dotenv", hostile,
		"voice-agent", "reporting-cron", "mobile-beta", "etl-nightly", "support-bot"}
	for i, title := range titles {
		f.incidents = append(f.incidents, incidentRow(i+1, title))
	}
	return f
}

func incidentRow(id int, title string) listRow {
	severities := []severity{severityCritical, severityHigh, severityMedium, severityLow}
	row := listRow{
		ID: strconv.Itoa(id), Href: "/ui/incidents/" + strconv.Itoa(id), Title: title,
		Sub:   "New country and new client · 5 detections",
		Badge: severityBadge(severities[(id-1)%len(severities)]),
		Meta:  relTime(time.Now().Add(-time.Duration(id*id) * 3 * time.Minute)),
		Tag:   stateBadge(stateOpen), Unread: id <= 2,
	}
	if id%3 == 0 {
		row.Tag = stateBadge(stateAcknowledged)
	}
	return row
}

// install puts the sample's sections in place of the dashboard's.
func (f *sample) install(s *Server) {
	s.routes, s.sections = shellRoutes(), nil
	s.register(f.attention(s))
	s.register(f.keys(s))
	s.register(s.upstreamsSection())
	s.register(s.feedSection())
	s.register(s.auditSection())
}

func (f *sample) rows() []listRow {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.incidents)
}

// change replaces the incidents and tells every open page.
func (f *sample) change(ctx context.Context, edit func([]listRow) []listRow) error {
	f.mu.Lock()
	f.incidents = edit(f.incidents)
	rows := slices.Clone(f.incidents)
	f.mu.Unlock()
	u, err := listUpdate(withClock(ctx, time.Now), "attention", rows)
	if err != nil {
		return err
	}
	f.push(u, countUpdate("attention", len(rows)))
	return nil
}

func (f *sample) push(updates ...update) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, follower := range f.followers {
		follower <- updates
	}
}

func (f *sample) live(ctx context.Context, _ string) ([]update, <-chan []update, error) {
	rows := f.rows()
	u, err := listUpdate(ctx, "attention", rows)
	if err != nil {
		return nil, nil, err
	}
	changes := make(chan []update, 16)
	f.mu.Lock()
	defer f.mu.Unlock()
	f.followers = append(f.followers, changes)
	context.AfterFunc(ctx, func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.followers = slices.DeleteFunc(f.followers, func(c chan []update) bool { return c == changes })
	})
	return []update{u, countUpdate("attention", len(rows))}, changes, nil
}

// change is a route of the sample's that takes a POST and counts it.
func (f *sample) post(path string, handle func(*Server, http.ResponseWriter, *http.Request)) route {
	return route{path: path, methods: []string{"POST"}, handle: func(s *Server, w http.ResponseWriter, r *http.Request, _ admin.DashboardSession) {
		f.changes.Add(1)
		handle(s, w, r)
	}}
}

func (f *sample) attention(s *Server) section {
	return section{
		id: "attention", title: "Needs attention", path: "/ui/", shortcut: "n", icon: iconAttention,
		list: func(context.Context) (listView, error) {
			return listView{id: "attention", title: "Needs attention", note: "Most severe first", rows: f.rows(),
				empty: &empty{icon: iconCheckRing, title: "Nothing needs attention", text: "No incident is open."}}, nil
		},
		pages: []pageRoute{
			{path: "/ui/", render: func(*http.Request) (view, error) {
				return view{title: "Needs attention", pane: sampleSummary()}, nil
			}},
			{path: "/ui/incidents/", prefix: true, render: func(r *http.Request) (view, error) {
				if r.URL.Path == "/ui/incidents/slow" {
					select {
					case <-f.slow:
					case <-r.Context().Done():
					}
				}
				if r.URL.Path == "/ui/incidents/broken" {
					return view{}, io.ErrUnexpectedEOF
				}
				return view{title: "Incident 1: ci-deploy", pane: sampleIncident()}, nil
			}},
		},
		routes: []route{
			f.post("/ui/sample/change", func(s *Server, w http.ResponseWriter, r *http.Request) {
				s.render(w, r, http.StatusOK, sampleChanged(f.changes.Load()))
			}),
			f.post("/ui/sample/ack", func(s *Server, w http.ResponseWriter, r *http.Request) {
				s.respond(w, r, "attention", view{title: "Incident 1: ci-deploy", path: "/ui/incidents/1",
					pane: templ.Join(sampleIncident(), done("Acknowledged."))})
			}),
			// A session that ends between the stream's checks is first heard of
			// from an answer such as this.
			{path: "/ui/sample/ended", methods: reads, handle: func(_ *Server, w http.ResponseWriter, _ *http.Request, _ admin.DashboardSession) {
				w.Header().Set("Kman-Session", "ended")
				http.Error(w, "Session ended", http.StatusUnauthorized)
			}},
		},
		live: f.live,
	}
}

func (f *sample) keys(s *Server) section {
	return section{
		id: "keys", title: "Keys", path: "/ui/keys", shortcut: "k", icon: iconKey,
		list: func(context.Context) (listView, error) {
			var rows []listRow
			for i, name := range []string{"ci-deploy", "web-chat-prod", "payments-worker"} {
				states := []state{stateActive, stateDisabled, stateAtRisk}
				rows = append(rows, listRow{ID: "k" + strconv.Itoa(i+1), Href: "/ui/keys/k" + strconv.Itoa(i+1), Title: name,
					Sub: "140.82.112.0/20 · $61.40 of $150.00", Meta: relTime(time.Now().Add(-time.Duration(i+1) * time.Hour)), Tag: stateBadge(states[i])})
			}
			return listView{id: "keys", title: "Keys", rows: rows}, nil
		},
		pages: []pageRoute{
			{path: "/ui/keys", render: func(*http.Request) (view, error) {
				return view{title: "Keys", pane: stubPane("Keys", iconKey)}, nil
			}},
			{path: "/ui/keys/", prefix: true, render: func(*http.Request) (view, error) {
				return view{title: "ci-deploy", pane: sampleKey()}, nil
			}},
		},
		routes: []route{
			f.post("/ui/sample/rotate", func(s *Server, w http.ResponseWriter, r *http.Request) {
				s.respondSecret(w, r, "keys", view{title: "ci-deploy", path: "/ui/keys/k1", pane: sampleKey()}, secretView{
					title: "New secret for ci-deploy", note: "The previous secret keeps working for 24 hours.",
					secrets: []shownSecret{{name: "ci-deploy", value: sampleSecret}},
				})
			}),
		},
	}
}

// count is a component of one line of text, for the sample's own.
func count(n int64) string { return strconv.FormatInt(n, 10) }
