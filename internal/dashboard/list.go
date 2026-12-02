package dashboard

import "github.com/a-h/templ"

// A listView is the list beside the pane.
type listView struct {
	id    string // names it to the live updates
	title string
	note  string // under the title, such as the order of the rows
	// actions sit beside the title.
	actions templ.Component
	// tools sit under it, such as the list's filters.
	tools templ.Component
	rows  []listRow
	// empty is shown while there are no rows.
	empty *empty
	// content replaces the rows, for a list that has none to give.
	content templ.Component
}

// A listRow opens one pane. A row is three lines high, whatever it says, so
// that a live change to it moves nothing.
type listRow struct {
	ID   string // kman's own id: it becomes part of the element's
	Href string // a dashboard path
	// Title and Sub are text someone else may have chosen.
	Title, Sub string
	Meta       templ.Component // at the end of the first line
	// Badge and Tag are the third line: a severity, then a state.
	Badge, Tag templ.Component
	Unread     bool
	// Inserted marks a row a live update brought.
	Inserted bool
	// block, when set, is what the row shows in place of all the above: a heading
	// or a note, which opens nothing.
	block templ.Component
}

// link is the dashboard path a link leads to; anything else leads home.
func link(path string) string { return returnPath(path) }
