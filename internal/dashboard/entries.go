package dashboard

// A table of entries is a page that runs on: the feed and the audit log. Its
// newest rows come first. A live update puts new rows above them, and the
// page's script holds those back while that would move what the operator is on
// (static/pages/entries.js).

import (
	"context"
	"regexp"
	"slices"
	"strings"

	"github.com/a-h/templ"
)

// keptEntries is the most rows a page keeps of such a table; the oldest are let
// go.
const keptEntries = 500

// A tableView is one such table.
type tableView struct {
	// stream is the page's path, which names the table to its live updates; ""
	// for a table that takes none.
	stream  string
	kind    string // a class, for its columns
	caption string
	columns []string
	rows    []templ.Component
	// pausable tables have a button that holds new rows back.
	pausable bool
	// running says that new rows appear, and trimmed that the oldest have been
	// let go and where they are.
	running, trimmed string
	empty            empty
	// end is under the table: where older rows are.
	end templ.Component
}

// rowsUpdate puts rows at the top of a table, newest first, or with reset
// makes them all it shows.
func rowsUpdate(ctx context.Context, stream string, reset bool, rows []tableRow) (update, error) {
	u := update{Op: "rows", Target: stream, Reset: reset}
	var err error
	u.Rows, err = drawRows(ctx, rows)
	return u, err
}

// A tableRow is one row of a table as it is sent to an open page.
type tableRow struct {
	id      string
	content templ.Component // the whole <tr>
}

func drawRows(ctx context.Context, rows []tableRow) ([]rowUpdate, error) {
	out := make([]rowUpdate, 0, len(rows))
	for _, row := range rows {
		html, err := renderString(ctx, row.content)
		if err != nil {
			return nil, err
		}
		out = append(out, rowUpdate{ID: row.id, HTML: html})
	}
	return out, nil
}

// pathWord is a value that can be part of a page's address as it stands.
var pathWord = regexp.MustCompile(`^[A-Za-z0-9._-]{1,128}$`)

func isPathWord(s string) bool { return pathWord.MatchString(s) && s != "." && s != ".." }

// pathPairs reads the part of a page's address after base as names and their
// values, such as /actor/owner/action/key.rotate. Each of names may come once.
func pathPairs(path, base string, names ...string) (map[string]string, bool) {
	rest, ok := strings.CutPrefix(path, base)
	if !ok {
		return nil, false
	}
	got := map[string]string{}
	if rest == "" {
		return got, true
	}
	parts := strings.Split(strings.TrimPrefix(rest, "/"), "/")
	if !strings.HasPrefix(rest, "/") || len(parts)%2 != 0 {
		return nil, false
	}
	for i := 0; i < len(parts); i += 2 {
		name, value := parts[i], parts[i+1]
		if _, twice := got[name]; twice || !slices.Contains(names, name) || !isPathWord(value) {
			return nil, false
		}
		got[name] = value
	}
	return got, true
}
