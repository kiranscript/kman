package dashboard

import (
	"net/http"
	"slices"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/chromedp/chromedp"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/events"
	"github.com/kiranscript/kman/internal/store"
)

// emit puts a request of a key on the event bus, as the proxy does. model tells
// it apart from the others.
func (d *live) emit(key, model string) events.Event {
	e := events.Event{Time: time.Now(), Kind: events.KindRequest, KeyID: key, Country: "FR", ASN: 64500, ASOrg: "Example Net", Client: "curl/8",
		Method: "POST", Path: "/v1/chat/completions", Model: model, Status: 200}
	d.bus.Emit(e)
	return e
}

// asStored is e as the event writer stores it.
func asStored(e events.Event) store.EventRow {
	return store.EventRow{Time: e.Time, Kind: string(e.Kind), KeyID: e.KeyID, Country: e.Country, ASN: e.ASN, ASOrg: e.ASOrg, Client: e.Client,
		Operation: e.Operation(), Model: e.Model, Status: e.Status, BlockedCode: e.BlockedCode}
}

// rowsReading counts the rows that hold text.
func rowsReading(text string) string {
	return `[...document.querySelectorAll('[data-stream-rows] > tr')].filter((tr) => tr.textContent.includes(` + quoteJS(text) + `)).length`
}

// onTheFeed opens the feed of an install with one key.
func onTheFeed(t *testing.T, path string, seed func(d *live, key string)) (*browser, *live, string) {
	t.Helper()
	var key string
	b, d := signedInPage(t, path, func(d *live) {
		d.upstream("openai")
		key = d.key("web", "openai", safePolicy).Key.ID
		if seed != nil {
			seed(d, key)
		}
	})
	return b, d, key
}

// A request appears as it happens; paused, the feed holds it back and counts
// it; resumed, it shows it.
func TestARequestAppearsOnTheFeedAndPausingHoldsItBack(t *testing.T) {
	b, d, key := onTheFeed(t, "/ui/feed", nil)
	b.until("the empty feed", `!document.querySelector('[data-stream-empty]').hidden`)
	start := time.Now()
	d.emit(key, "first-model")
	b.until("the request", rowsReading("first-model")+` === 1 && document.querySelector('[data-stream-empty]').hidden`)
	if took := time.Since(start); took > time.Second {
		t.Errorf("the request took %v to appear", took)
	}

	b.settled()
	b.click(`[data-stream-pause]`)
	b.until("paused", `document.querySelector('[data-stream-pause]').textContent.trim() === 'Resume' && document.querySelector('[data-stream-state]').textContent.includes('Paused')`)
	b.pointAt(1, 1)
	d.emit(key, "second-model")
	b.until("the count", `document.querySelector('[data-stream-held]').textContent === '1 new while paused'`)
	d.emit(key, "third-model")
	d.emit(key, "fourth-model")
	b.until("the count", `document.querySelector('[data-stream-held]').textContent === '3 new while paused'`)
	if got := eval[int](b, entryCount); got != 1 {
		t.Errorf("paused, the feed shows %d rows", got)
	}
	if d.streamsOpen() != 1 {
		t.Errorf("%d streams", d.streamsOpen())
	}
	b.click(`[data-stream-pause]`)
	b.until("all of them, the newest first", entryCount+` === 4 && (`+firstEntry+`).includes('fourth-model')`)
	b.until("running again", `document.querySelector('[data-stream-held]').textContent === '' && document.querySelector('[data-stream-pause]').textContent.trim() === 'Pause'`)
}

// slowly makes the writes of the live stream wait while the returned lock is
// held, as those to a client that does not read do.
func slowly(d *live) *sync.RWMutex {
	lock := &sync.RWMutex{}
	d.stop()
	d.wrap = func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == streamPath {
				w = slowWriter{w, lock}
			}
			next.ServeHTTP(w, r)
		})
	}
	d.resume()
	return lock
}

type slowWriter struct {
	http.ResponseWriter
	lock *sync.RWMutex
}

func (w slowWriter) Write(p []byte) (int, error) {
	w.lock.RLock()
	defer w.lock.RUnlock()
	return w.ResponseWriter.Write(p)
}

func (w slowWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// handedOn waits until the bus has handed every event to its subscribers.
func (d *live) handedOn() {
	d.t.Helper()
	marker := d.bus.Subscribe("test", events.SubOptions{Match: func(e events.Event) bool { return e.Model == "marker" }})
	defer d.bus.Unsubscribe(marker)
	d.bus.Emit(events.Event{Kind: events.KindRequest, KeyID: "no-such-key", Model: "marker"})
	select {
	case <-marker.C:
	case <-d.t.Context().Done():
		d.t.Fatal("the bus did not hand the events on")
	}
}

// A page that falls behind loses events rather than holding up the proxy, and
// says how many.
func TestAFeedThatFallsBehindSaysHowManyRequestsItMissed(t *testing.T) {
	b := openBrowser(t)
	d := serveInstall(t, func(o *admin.Options) { o.StreamBuffer = 1 })
	d.upstream("openai")
	key := d.key("web", "openai", safePolicy).Key.ID
	lock := slowly(d)
	b.signIn(d)
	b.open(d, "/ui/feed/key/"+key)
	const sent = 400
	// Where the rows begin, at the widest and the narrowest designed.
	tops := func() (out []float64) {
		for _, width := range []int64{1440, 768} {
			b.do(chromedp.EmulateViewport(width, 900))
			out = append(out, eval[float64](b, `document.querySelector('[data-stream-rows]').getBoundingClientRect().top + document.getElementById('pane').scrollTop`))
		}
		return out
	}
	before := tops()
	lock.Lock()
	for i := range sent {
		d.emit(key, "model-"+strconv.Itoa(i))
	}
	d.handedOn()
	lock.Unlock()
	const missed = `parseInt(document.querySelector('[data-stream-missed]').textContent.replace(/[^0-9]/g, '') || '0', 10)`
	b.until("the missed count", missed+` > 0 && `+missed+` + `+entryCount+` === `+strconv.Itoa(sent))
	if got, counted := eval[int](b, missed), d.bus.SubscriberDrops()["event-stream"]; int64(got) != counted {
		t.Errorf("the page says %d were missed, the bus dropped %d", got, counted)
	}
	b.until("what it means", `document.querySelector('[data-stream-missed]').textContent.includes('missed') && document.querySelector('[data-stream-missed] a').getAttribute('href') === location.pathname`)
	if now := tops(); !slices.Equal(now, before) {
		t.Errorf("saying so moved the rows from %v to %v", before, now)
	}
}

// Ten thousand requests leave the page as quick as it was: it keeps the newest
// and says where the older ones are.
func TestTenThousandRequestsDoNotSlowTheFeed(t *testing.T) {
	b := openBrowser(t)
	d := serveInstall(t, func(o *admin.Options) { o.StreamBuffer = 20000 })
	d.upstream("openai")
	key := d.key("web", "openai", safePolicy).Key.ID
	b.signIn(d)
	b.open(d, "/ui/feed")
	b.run(`window.longest = 0; new PerformanceObserver((list) => { for (const e of list.getEntries()) window.longest = Math.max(window.longest, e.duration) }).observe({entryTypes: ['longtask']})`)
	const sent = 10000
	start := time.Now()
	for i := range sent {
		d.emit(key, "model-"+strconv.Itoa(i)+".")
	}
	b.untilWithin(2*time.Minute, "the newest request", `(`+firstEntry+`).includes('model-9999.')`)
	t.Logf("10,000 requests shown in %v", time.Since(start))
	if got := eval[int](b, entryCount); got != keptEntries {
		t.Errorf("the page keeps %d rows, want %d", got, keptEntries)
	}
	if got := eval[int](b, `document.getElementsByTagName('*').length`); got > 20000 {
		t.Errorf("the page holds %d elements", got)
	}
	if got := eval[float64](b, `window.longest`); got > 750 {
		t.Errorf("the page was busy for %.0f ms at a time", got)
	}
	b.until("where the older ones are", `document.querySelector('[data-stream-state]').textContent.includes('newest 500') && document.querySelector('.entries-end').textContent.includes('kman events --limit 1000')`)
	if eval[bool](b, `!!document.querySelector('[data-stream-missed]').textContent.trim()`) {
		t.Error("requests were missed")
	}
	// It still answers at once.
	b.settled()
	start = time.Now()
	b.click(`[data-stream-pause]`)
	b.until("paused", `document.querySelector('[data-stream-pause]').textContent.trim() === 'Resume'`)
	if took := time.Since(start); took > time.Second {
		t.Errorf("pausing took %v", took)
	}
	// Held back, rows are counted past what the page would keep.
	b.pointAt(1, 1)
	for i := range 700 {
		d.emit(key, "later-"+strconv.Itoa(i)+".")
	}
	b.until("the count", `document.querySelector('[data-stream-held]').textContent === '700 new while paused'`)
	b.click(`[data-stream-pause]`)
	b.until("the newest, and no more rows than the page keeps", `(`+firstEntry+`).includes('later-699.') && `+entryCount+` === 500`)
}

// Events are stored a few seconds after they happen. One that happened just
// before the page opened appears once it is stored, in its place, and one that
// came live is not shown again.
func TestARequestStoredAfterTheFeedOpenedAppearsOnce(t *testing.T) {
	b, d, key := onTheFeed(t, "/ui/feed", nil)
	before := events.Event{Time: time.Now().Add(-2 * time.Second), Kind: events.KindRequest, KeyID: key, Client: "curl/8", Method: "POST", Path: "/v1/chat/completions", Model: "just-before", Status: 200}
	seen := d.emit(key, "seen-live")
	b.until("the live one", rowsReading("seen-live")+` === 1`)
	d.record(asStored(before), asStored(seen))
	b.until("the earlier one", rowsReading("just-before")+` === 1`)
	b.until("in its place, under the newer one", `(`+firstEntry+`).includes('seen-live')`)
	// Another change reads the store again, and adds nothing twice.
	d.aChange("another")
	b.wait(2500 * time.Millisecond)
	if got := eval[int](b, entryCount); got != 2 {
		t.Errorf("%d rows, want 2", got)
	}
}

// A request is marked once the incident it opened is there, which is after it
// appears.
func TestARowIsMarkedOnceItsIncidentOpens(t *testing.T) {
	b, d, key := onTheFeed(t, "/ui/feed", nil)
	e := d.emit(key, "new-place")
	b.until("the request", rowsReading("new-place")+` === 1`)
	if eval[bool](b, `!!document.querySelector('[data-stream-rows] .mark')`) {
		t.Fatal("marked before anything is wrong")
	}
	// The operator's focus is on the key's link of that row.
	b.run(`document.querySelector('[data-stream-rows] a').focus()`)
	place := b.place(`[data-stream-rows] tr`)
	d.fire(key, "new_country", store.SeverityHigh, time.Since(e.Time), newCountry("FR"))
	b.until("the mark", `document.querySelector('[data-stream-rows] .mark a')?.textContent.trim() === 'Like incident 1: new country'`)
	if !eval[bool](b, `document.querySelector('[data-stream-rows] tr').classList.contains('is-critical')`) {
		t.Error("the row is not marked out")
	}
	if now := b.place(`[data-stream-rows] tr`); now != place {
		t.Errorf("marking moved the row: %s, then %s", place, now)
	}
	if !eval[bool](b, `document.activeElement === document.querySelector('[data-stream-rows] td:nth-child(2) a')`) {
		t.Error("marking took the focus")
	}
	// The mark leads to the incident.
	b.settled()
	b.click(`[data-stream-rows] .mark a`)
	b.until("the incident", `location.pathname === '/ui/incidents/1' && !!document.querySelector('[data-live-region="incident-head"]')`)
	b.until("its list", `!!document.querySelector('.app [data-live-list="attention"]')`)
}

// A narrowed feed takes only what its filter picks.
func TestANarrowedFeedStaysNarrowedLive(t *testing.T) {
	var other string
	b, d, key := onTheFeed(t, "/ui/feed", func(d *live, _ string) { other = d.key("worker", "openai", safePolicy).Key.ID })
	b.run(`document.querySelector('#feed-key').value = ` + quoteJS(other))
	b.settled()
	b.click(`.filters button`)
	b.until("the filter's address", `location.pathname === `+quoteJS("/ui/feed/key/"+other))
	b.liveUpdates()
	b.until("the new stream", `document.querySelector('[data-stream]').dataset.stream === location.pathname`)
	b.wait(500 * time.Millisecond)
	d.emit(key, "not-this-one")
	d.emit(other, "this-one")
	b.until("the other key's request", rowsReading("this-one")+` === 1`)
	if got := eval[int](b, entryCount); got != 1 {
		t.Errorf("%d rows, want 1", got)
	}
	b.do(chromedp.Evaluate[chromedp.Void](`history.back()`))
	b.until("the whole feed again", `location.pathname === '/ui/feed' && document.querySelector('[data-stream]').dataset.stream === '/ui/feed'`)
}
