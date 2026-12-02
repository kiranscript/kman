package dashboard

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"regexp"
	"strings"
	"time"

	"github.com/a-h/templ"
)

// A live update changes part of an open page. The page's script applies it
// calmly: it never steals focus, moves the row under the pointer, re-renders a
// form being typed in or shifts the layout (static/live.js). It never fetches
// anything because an update arrived, so an update carries what it shows.

type update struct {
	Op     string      `json:"op"`     // "count", "list", "region" or one of a table's
	Target string      `json:"target"` // a section's id, a list's, a region's or a table's page
	Count  int         `json:"count"`
	Rows   []rowUpdate `json:"rows,omitempty"`
	HTML   string      `json:"html,omitempty"`
	// Revision stands for what a region shows.
	Revision string `json:"revision,omitempty"`
	// Reset has a table show these rows and no others, and ByTime has it put
	// each among its rows by the time of what the row shows.
	Reset  bool `json:"reset,omitempty"`
	ByTime bool `json:"byTime,omitempty"`
}

type rowUpdate struct {
	ID   string `json:"id"`
	HTML string `json:"html"`
}

// countUpdate sets the count beside a section's rail item.
func countUpdate(section string, n int) update {
	return update{Op: "count", Target: section, Count: n}
}

// listUpdate is all the rows a list holds now, in order. The page changes the
// rows it shows in place, and holds back what would move them.
func listUpdate(ctx context.Context, list string, rows []listRow) (update, error) {
	u := update{Op: "list", Target: list, Count: len(rows)}
	for _, row := range rows {
		html, err := renderString(ctx, listItem(list, row))
		if err != nil {
			return update{}, err
		}
		u.Rows = append(u.Rows, rowUpdate{ID: row.ID, HTML: html})
	}
	return u, nil
}

// regionUpdate replaces what a live region of a pane holds, unless the
// operator is on it or typing in it.
func regionUpdate(ctx context.Context, region string, content templ.Component) (update, error) {
	html, err := renderString(ctx, content)
	return update{Op: "region", Target: region, HTML: html, Revision: revision(html)}, err
}

// liveRegion is a part of a pane that live updates replace, unless the operator
// is on it or typing in it.
func liveRegion(id string, content templ.Component) templ.Component {
	return templ.ComponentFunc(func(ctx context.Context, w io.Writer) error {
		html, err := renderString(ctx, content)
		if err != nil {
			return err
		}
		_, err = io.WriteString(w, `<div data-live-region="`+templ.EscapeString(id)+`" data-revision="`+revision(html)+`">`+html+`</div>`)
		return err
	})
}

// statusRegion is a live region that says how something stands. It changes even
// with the pointer on it, as long as it holds nothing to click.
func statusRegion(id string, content templ.Component) templ.Component {
	return templ.ComponentFunc(func(ctx context.Context, w io.Writer) error {
		html, err := renderString(ctx, content)
		if err != nil {
			return err
		}
		_, err = io.WriteString(w, `<div data-live-region="`+templ.EscapeString(id)+`" data-follows data-revision="`+revision(html)+`">`+html+`</div>`)
		return err
	})
}

// A time is shown in words that change by themselves.
var drawnTime = regexp.MustCompile(`(<time datetime="[^"]*")[^>]*>[^<]*</time>`)

// revision stands for what a part of a page shows: it is the same for two
// drawings that differ only in what changes without anything happening. A page
// that shows a region's revision already has nothing to be told.
func revision(html string) string {
	stable := drawnTime.ReplaceAllString(drawnID.ReplaceAllString(html, "hint"), "$1>")
	sum := sha256.Sum256([]byte(stable))
	return hex.EncodeToString(sum[:8])
}

func renderString(ctx context.Context, c templ.Component) (string, error) {
	var b strings.Builder
	err := c.Render(ctx, &b)
	return b.String(), err
}

// A liveFeed is what one section keeps current on an open page. It is called
// as a stream of the page at path opens, and returns the current state, which
// every connection begins with, and the changes from then on (nil when there
// are none). It sends no more once ctx ends.
type liveFeed func(ctx context.Context, path string) (now []update, changes <-chan []update, err error)

// watchAdmin names what keeping pages current uses.
type watchAdmin interface {
	WatchChanges(context.Context) (<-chan struct{}, error)
}

const (
	// rereadAfter is the least time between two readings of a feed, however
	// busy the install is.
	rereadAfter = time.Second
	// rereadAnyway is how often a feed is read when nothing says it changed,
	// for what only time changes, such as an incident going quiet.
	rereadAnyway = time.Minute
)

// onChange is the liveFeed of a page that shows what the install holds. read
// returns the whole of what the page keeps current, as its first state and
// again whenever the install changes; only what differs is sent. The server
// reads, and the page asks for nothing.
func (s *Server) onChange(read func(ctx context.Context, path string) ([]update, error)) liveFeed {
	return func(ctx context.Context, path string) ([]update, <-chan []update, error) {
		// Watching starts before the first reading, so that nothing is missed
		// between them.
		changed, err := s.auth.WatchChanges(ctx)
		if err != nil {
			return nil, nil, err
		}
		now, err := read(ctx, path)
		if err != nil {
			return nil, nil, err
		}
		shown := map[string]string{}
		differing(shown, now)
		changes := make(chan []update)
		go func() {
			anyway := time.NewTicker(rereadAnyway)
			defer anyway.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-changed:
				case <-anyway.C:
				}
				updates, err := read(ctx, path)
				if err != nil {
					if ctx.Err() == nil {
						s.log.Error("dashboard live update failed", "route", streamPath)
					}
				} else if updates = differing(shown, updates); len(updates) > 0 {
					select {
					case changes <- updates:
					case <-ctx.Done():
						return
					}
				}
				select {
				case <-ctx.Done():
					return
				case <-time.After(rereadAfter):
				}
			}
		}()
		return now, changes, nil
	}
}

// drawnID is an id that differs each time a part is drawn.
var drawnID = regexp.MustCompile(`hint-[0-9]+`)

// differing returns the updates that differ from what was last sent, and
// remembers them.
func differing(shown map[string]string, updates []update) []update {
	var out []update
	for _, u := range updates {
		data, err := json.Marshal(u)
		if err != nil {
			continue
		}
		as := drawnID.ReplaceAllString(string(data), "hint")
		if of := u.Op + " " + u.Target; shown[of] != as {
			shown[of] = as
			out = append(out, u)
		}
	}
	return out
}

// openFeeds opens every section's feed and joins their changes.
func (s *Server) openFeeds(ctx context.Context, path string) ([]update, <-chan []update, error) {
	var now []update
	joined := make(chan []update)
	for _, sec := range s.sections {
		if sec.live == nil {
			continue
		}
		state, changes, err := sec.live(ctx, path)
		if err != nil {
			return nil, nil, err
		}
		now = append(now, state...)
		if changes == nil {
			continue
		}
		go func() {
			for {
				select {
				case <-ctx.Done():
					return
				case updates, open := <-changes:
					if !open {
						return
					}
					select {
					case joined <- updates:
					case <-ctx.Done():
						return
					}
				}
			}
		}()
	}
	return now, joined, nil
}
