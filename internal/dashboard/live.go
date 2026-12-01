package dashboard

import (
	"context"
	"strings"

	"github.com/a-h/templ"
)

// A live update changes part of an open page. The page's script applies it
// calmly: it never steals focus, moves the row under the pointer, re-renders a
// form being typed in or shifts the layout (static/live.js). It never fetches
// anything because an update arrived, so an update carries what it shows.

type update struct {
	Op     string      `json:"op"`     // "count", "list" or "region"
	Target string      `json:"target"` // a section's id, a list's or a region's
	Count  int         `json:"count"`
	Rows   []rowUpdate `json:"rows,omitempty"`
	HTML   string      `json:"html,omitempty"`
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
	return update{Op: "region", Target: region, HTML: html}, err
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
