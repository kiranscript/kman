package dashboard

import (
	"context"
	"strconv"
	"time"
)

// A shell is what the document of a signed-in page holds besides its frame.
type shell struct {
	assets, title, section string
	page                   pageIdentity
	now                    time.Time
}

// A frame is the signed-in page: the rail, the list and the pane.
type frame struct {
	section string // the one the rail marks, "" for none
	view    view
	path    string    // what the pane shows
	command []string  // signs in again and returns to path
	list    *listView // nil on a page without a list
	// sections are the rail's items, in the whole page only.
	sections []section
}

func (f frame) commandLine(ctx context.Context) string {
	line, _ := commandText(demoWords(ctx, f.command))
	return line
}

func documentTitle(title string) string { return title + " · kman" }

// htmxConfig is what keeps htmx within the content security policy and keeps it
// from saving pages (ADR 0016).
//
// It also has htmx wire up what it swaps in as it swaps it in. htmx would
// otherwise show it first and wire it 20 ms later: a click in between did
// nothing, or loaded a new page which then held back the confirming click, and a
// live update in between could take away the confirmation just asked for.
const htmxConfig = `{"allowEval":false,"allowScriptTags":false,"selfRequestsOnly":true,"includeIndicatorStyles":false,"historyCacheSize":0,"refreshOnHistoryMiss":true,"defaultSettleDelay":0}`

// countText keeps a count within the place kept for it.
func countText(n int) string {
	if n > 99 {
		return "99+"
	}
	return strconv.Itoa(n)
}
