package dashboard

// The live feed: each request kman sees, as kman events --follow shows it.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

const (
	// feedStartsWith is how many stored events a page of the feed begins with.
	feedStartsWith = 100
	// olderEvents is how many the command under the table lists.
	olderEvents = 1000
	// A batch of new rows is sent once it is this old or this large, so that a
	// busy feed is not a message a request.
	feedBatchFor  = 100 * time.Millisecond
	feedBatchRows = 100
	// catchUpFor is how long a new feed goes on reading the stored events: they
	// are stored a few seconds after they happen (events.flushEvery), so one
	// that happened just before the page followed the live ones is in neither at
	// first.
	catchUpFor = 15 * time.Second
	// feedLooksEvery is how often a feed looks for what no event brings: events
	// dropped, and what changes how a row is marked.
	feedLooksEvery = time.Second
)

// The outcomes the feed is narrowed to, as the admin API names them.
const (
	outcomeForwarded = admin.EventForwarded
	outcomeRefused   = admin.EventRefused
)

// A feedFilter is what a page of the feed shows, as its address says.
type feedFilter struct {
	key     string // a key id
	outcome string // admin.EventForwarded or admin.EventRefused
}

func (f feedFilter) path() string {
	path := feedPath
	if isPathWord(f.key) {
		path += "/key/" + f.key
	}
	if f.outcome != "" {
		path += "/outcome/" + f.outcome
	}
	return path
}

func isOutcome(s string) bool { return s == admin.EventForwarded || s == admin.EventRefused }

func parseFeedPath(path string) (feedFilter, bool) {
	got, ok := pathPairs(path, feedPath, "key", "outcome")
	f := feedFilter{got["key"], got["outcome"]}
	return f, ok && (f.outcome == "" || isOutcome(f.outcome))
}

// chosenFeedFilter is what the filter form asks for.
func chosenFeedFilter(query url.Values) feedFilter {
	var f feedFilter
	if key := query.Get("key"); isPathWord(key) {
		f.key = key
	}
	if outcome := query.Get("outcome"); isOutcome(outcome) {
		f.outcome = outcome
	}
	return f
}

// An eventLine is one request as a row shows it.
type eventLine struct {
	id    string
	event admin.Event
	mark  *mark
}

// identity stands for what a stored event and the same one from the live
// stream have in common: the live one has no id yet, and the store keeps times
// to the millisecond.
func identity(e admin.Event) string {
	sum := sha256.Sum256(fmt.Appendf(nil, "%d %q %q %q %q %d %q %q", e.Time.UnixMilli(), e.Kind, e.KeyID, e.Operation, e.Model, e.Status, e.RefusalCode, e.Client))
	return hex.EncodeToString(sum[:8])
}

// eventLines are stored events, newest first, as rows. Events alike in
// everything are told apart by their order, the oldest first.
func eventLines(events []admin.Event, marks markSources) []eventLine {
	lines := make([]eventLine, len(events))
	seen := map[string]int{}
	for i := len(events) - 1; i >= 0; i-- {
		e := events[i]
		id := identity(e)
		seen[id]++
		lines[i] = eventLine{id + "-" + strconv.Itoa(seen[id]), e, marks.of(e)}
	}
	return lines
}

type feedPage struct {
	filter   feedFilter
	keys     []keyOption
	lines    []eventLine // newest first
	withheld bool        // client addresses are hidden
	geoip    admin.GeoIP // which GeoIP databases kman has
}

// A keyOption is a key the feed can be narrowed to.
type keyOption struct{ id, label string }

func (s *Server) feedView(r *http.Request) (view, error) {
	if r.URL.Path == feedPath && r.URL.RawQuery != "" {
		path := chosenFeedFilter(r.URL.Query()).path()
		v, err := s.feedAt(r.Context(), path)
		v.push = path
		return v, err
	}
	return s.feedAt(r.Context(), r.URL.Path)
}

func (s *Server) feedAt(ctx context.Context, path string) (view, error) {
	filter, ok := parseFeedPath(path)
	if !ok {
		return notFoundView(), nil
	}
	p := feedPage{filter: filter}
	stored, err := s.auth.Events(ctx, filter.history())
	if err != nil {
		return view{}, err
	}
	marks, err := s.readMarkSources(ctx, markSources{})
	if err != nil {
		return view{}, err
	}
	if p.keys, err = s.keyOptions(ctx); err != nil {
		return view{}, err
	}
	p.lines, p.withheld, p.geoip = eventLines(stored.Events, marks), stored.ClientAddressesWithheld, stored.GeoIP
	return view{title: "Live feed", pane: feedPane(p)}, nil
}

func (f feedFilter) history() admin.EventQuery {
	return admin.EventQuery{Key: f.key, Kind: f.outcome, Limit: feedStartsWith}
}

// keyOptions are every key and canary, by name.
func (s *Server) keyOptions(ctx context.Context) ([]keyOption, error) {
	canaries, err := s.auth.ListCanaries(ctx)
	if err != nil {
		return nil, err
	}
	var out []keyOption
	option := func(id, name, kind string) {
		if !isPathWord(id) {
			return
		}
		label := id
		if name != "" && name != id {
			label = visible(name) + " (" + id + kind + ")"
		} else if kind != "" {
			label = id + " (" + strings.TrimPrefix(kind, ", ") + ")"
		}
		out = append(out, keyOption{id, label})
	}
	isCanary := map[string]bool{}
	for _, c := range canaries.Canaries {
		isCanary[c.ID] = true
		option(c.ID, c.Label(), ", canary")
	}
	keys, err := s.auth.ListKeys(ctx, admin.KeyQuery{})
	if err != nil {
		return nil, err
	}
	for _, k := range keys.Keys {
		if !isCanary[k.ID] {
			option(k.ID, k.Name, "")
		}
	}
	slices.SortStableFunc(out, func(a, b keyOption) int { return strings.Compare(a.label, b.label) })
	return out, nil
}

// --- Following ---------------------------------------------------------------

// A follower is one open page of the feed: it turns what the stream brings
// into updates of its table.
type follower struct {
	s       *Server
	path    string
	filter  feedFilter
	stream  admin.EventStream
	started time.Time
	marks   markSources
	// recent are the rows last sent, newest first, as many as the page keeps:
	// what changes how they are marked draws them again.
	recent []eventLine
	// While it catches up, sent counts the events sent by identity, so that one
	// that comes both from the store and from the stream is shown once, and
	// streamed counts those the stream brought. Both are nil afterwards.
	sent, streamed map[string]int
	made           int   // rows given an id since catching up
	missed         int64 // as the page was last told
	// shown says the rows may hold client addresses: the install exposes them.
	// Once it stops, the rows are drawn again without.
	shown bool
}

// feedLive keeps an open page of the feed current. Its stream is the page's
// own, counted among the dashboard's, so a page that cannot keep up loses
// events and is told how many, and the request path never waits (ADR 0011).
func (s *Server) feedLive(ctx context.Context, path string) ([]update, <-chan []update, error) {
	filter, ok := parseFeedPath(path)
	if !ok {
		return nil, nil, nil
	}
	// The stream and the watch start before the first reading, so that nothing
	// is missed between them.
	stream, err := s.auth.WatchEvents(ctx, admin.EventStreamQuery{Key: filter.key, Kind: filter.outcome})
	if isNotFound(err) {
		return nil, nil, nil // no such key, as the pane says
	} else if err != nil {
		return nil, nil, err
	}
	changed, err := s.auth.WatchChanges(ctx)
	if err != nil {
		return nil, nil, err
	}
	f := &follower{s: s, path: path, filter: filter, stream: stream, started: s.now(), sent: map[string]int{}, streamed: map[string]int{}, shown: true}
	stored, err := s.auth.Events(ctx, filter.history())
	if err != nil {
		return nil, nil, err
	}
	if f.marks, err = s.readMarkSources(ctx, markSources{}); err != nil {
		return nil, nil, err
	}
	f.shown = !stored.ClientAddressesWithheld
	f.recent = eventLines(stored.Events, f.marks)
	for _, e := range stored.Events {
		f.sent[identity(e)]++
	}
	now, err := f.rows(ctx, f.recent, true, false)
	if err != nil {
		return nil, nil, err
	}
	updates := make(chan []update)
	go f.follow(ctx, changed, updates)
	return []update{now}, updates, nil
}

func (f *follower) follow(ctx context.Context, changed <-chan struct{}, updates chan<- []update) {
	defer f.stream.Close()
	look := time.NewTicker(feedLooksEvery)
	defer look.Stop()
	dirty := false
	// send waits for the page to take what it is sent. While it does, the
	// stream's own buffer fills, and then drops.
	send := func(u []update, err error) bool {
		if err != nil {
			if ctx.Err() == nil {
				f.s.log.Error("dashboard live update failed", "route", streamPath)
			}
			return ctx.Err() == nil
		}
		if len(u) == 0 {
			return true
		}
		select {
		case updates <- u:
			return true
		case <-ctx.Done():
			return false
		}
	}
	for {
		select {
		case <-ctx.Done():
			return
		case e, open := <-f.stream.Events():
			if !open || !send(f.arrived(ctx, f.gather(ctx, e))) {
				return
			}
		case <-changed:
			dirty = true
		case <-look.C:
			if f.sent != nil && f.s.now().Sub(f.started) > catchUpFor {
				f.sent, f.streamed = nil, nil
			}
			if dirty {
				dirty = false
				if !send(f.changes(ctx)) {
					return
				}
			}
		}
		if !send(f.tellMissed(ctx)) {
			return
		}
	}
}

// gather is first and what follows it closely.
func (f *follower) gather(ctx context.Context, first admin.Event) []admin.Event {
	batch := []admin.Event{first}
	enough := time.After(feedBatchFor)
	for len(batch) < feedBatchRows {
		select {
		case e, open := <-f.stream.Events():
			if !open {
				return batch
			}
			batch = append(batch, e)
		case <-enough:
			return batch
		case <-ctx.Done():
			return batch
		}
	}
	return batch
}

// line makes the row of a new event, which came after those of f.recent.
func (f *follower) line(e admin.Event) eventLine {
	id := identity(e)
	if f.sent != nil {
		f.sent[id]++
		return eventLine{id + "-" + strconv.Itoa(f.sent[id]), e, f.marks.of(e)}
	}
	f.made++
	return eventLine{id + "-s" + strconv.Itoa(f.made), e, f.marks.of(e)}
}

// arrived are the updates for events the stream brought, in the order they
// came.
func (f *follower) arrived(ctx context.Context, events []admin.Event) ([]update, error) {
	var hidden []update
	for _, e := range events {
		if e.ClientAddressWithheld {
			var err error
			if hidden, err = f.hideAddresses(ctx); err != nil {
				return nil, err
			}
			break
		}
	}
	var fresh []eventLine
	for _, e := range events {
		if f.sent != nil {
			id := identity(e)
			if f.streamed[id]++; f.streamed[id] <= f.sent[id] {
				continue // the store gave it already
			}
		}
		fresh = append(fresh, f.line(e))
	}
	if len(fresh) == 0 {
		return hidden, nil
	}
	slices.Reverse(fresh)
	f.keep(append(fresh, f.recent...))
	u, err := f.rows(ctx, fresh, false, false)
	return append(hidden, u), err
}

// hideAddresses draws the rows again without the addresses of their clients,
// once the install has stopped exposing them (ADR 0010). It returns nothing if
// they were hidden already.
func (f *follower) hideAddresses(ctx context.Context) ([]update, error) {
	if !f.shown {
		return nil, nil
	}
	f.shown = false
	var again []tableRow
	for i := range f.recent {
		e := &f.recent[i].event
		if e.ClientAddress == "" {
			continue
		}
		e.ClientAddress, e.ClientAddressWithheld = "", true
		again = append(again, eventRow(f.recent[i]))
	}
	if len(again) == 0 {
		return nil, nil
	}
	drawn, err := drawRows(ctx, again)
	return []update{{Op: "marked", Target: f.path, Rows: drawn}}, err
}

// changes are the updates after the install changed: the events the store has
// that the page has not, while it catches up, and the rows now marked
// otherwise.
func (f *follower) changes(ctx context.Context) ([]update, error) {
	marks, err := f.s.readMarkSources(ctx, f.marks)
	if err != nil {
		return nil, err
	}
	f.marks = marks
	var updates []update
	if f.shown {
		// The setting is read from the newest event, which says whether the
		// install withholds addresses as it stands.
		probe := f.filter.history()
		probe.Limit = 1
		newest, err := f.s.auth.Events(ctx, probe)
		if err != nil {
			return nil, err
		}
		if newest.ClientAddressesWithheld {
			if updates, err = f.hideAddresses(ctx); err != nil {
				return nil, err
			}
		}
	}
	var again []tableRow
	for i, l := range f.recent {
		now := marks.of(l.event)
		if (now == nil) == (l.mark == nil) && (now == nil || *now == *l.mark) {
			continue
		}
		f.recent[i].mark = now
		again = append(again, eventRow(f.recent[i]))
	}
	if len(again) > 0 {
		drawn, err := drawRows(ctx, again)
		if err != nil {
			return nil, err
		}
		updates = append(updates, update{Op: "marked", Target: f.path, Rows: drawn})
	}
	if f.sent == nil {
		return updates, nil
	}
	stored, err := f.s.auth.Events(ctx, f.filter.history())
	if err != nil {
		return nil, err
	}
	var late []eventLine
	seen := map[string]int{}
	for _, e := range slices.Backward(stored.Events) {
		id := identity(e)
		if seen[id]++; seen[id] > f.sent[id] {
			late = append(late, f.line(e))
		}
	}
	if len(late) == 0 {
		return updates, nil
	}
	slices.Reverse(late)
	all := append(slices.Clone(late), f.recent...)
	slices.SortStableFunc(all, func(a, b eventLine) int { return b.event.Time.Compare(a.event.Time) })
	f.keep(all)
	u, err := f.rows(ctx, late, false, true)
	return append(updates, u), err
}

func (f *follower) keep(lines []eventLine) {
	f.recent = lines[:min(len(lines), keptEntries)]
}

func (f *follower) rows(ctx context.Context, lines []eventLine, reset, byTime bool) (update, error) {
	rows := make([]tableRow, len(lines))
	for i, l := range lines {
		rows[i] = eventRow(l)
	}
	u, err := rowsUpdate(ctx, f.path, reset, rows)
	u.ByTime = byTime
	return u, err
}

// tellMissed says how many events the page's stream has dropped, when that has
// grown.
func (f *follower) tellMissed(ctx context.Context) ([]update, error) {
	n := f.stream.Missed()
	if n <= f.missed {
		return nil, nil
	}
	f.missed = n
	html, err := renderString(ctx, feedMissed(n, f.path))
	return []update{{Op: "missed", Target: f.path, Count: int(n), HTML: html}}, err
}

func eventRow(l eventLine) tableRow { return tableRow{id: l.id, content: feedRow(l)} }

func (p feedPage) table() tableView {
	t := tableView{
		stream: p.filter.path(), kind: "feed", caption: "Requests kman saw, newest first", pausable: true,
		columns: []string{"When", "Key and client", "From", "Request", "Result"},
		empty:   empty{icon: iconFeed, title: "No request yet", text: "Send one through kman with one of your keys; it appears here at once."},
		end:     feedEnd(p.filter),
		running: "New requests appear at the top as they happen.",
		trimmed: "Showing the newest " + strconv.Itoa(keptEntries) + ". The command for older ones is under the table.",
	}
	if p.filter != (feedFilter{}) {
		t.empty = empty{icon: iconFeed, title: "No request matches", text: "One that does appears here as it happens. Show everything to see the rest."}
	}
	for _, l := range p.lines {
		t.rows = append(t.rows, feedRow(l))
	}
	return t
}

// fromPlace is where a request came from, as far as kman knows: the country
// and the network operator.
func fromPlace(e admin.Event) string {
	var parts []string
	if e.Country != "" {
		parts = append(parts, e.Country)
	}
	if e.ASN != 0 {
		parts = append(parts, asText(e.ASN, e.ASNLabel))
	}
	return strings.Join(parts, " · ")
}

// clientText is what made a request, in words.
func clientText(client string) string {
	if client == "none" {
		return "names no client"
	}
	return client
}

// outcomeText is the status the app was sent and what kman did.
func outcomeText(e admin.Event) string {
	did := "Forwarded"
	if e.Kind == admin.EventRefused {
		did = "Refused"
	}
	if e.Status == 0 {
		return did
	}
	return strconv.Itoa(e.Status) + " " + did
}

// outcomeLine is the outcome with the refusal's code, as kman events has it.
func outcomeLine(e admin.Event) string {
	if e.RefusalCode == "" {
		return outcomeText(e)
	}
	return outcomeText(e) + " · " + e.RefusalCode
}

// utcClock is the time of day, which tells requests of one minute apart.
func utcClock(t time.Time) string { return t.UTC().Format("15:04:05 UTC") }
