package dashboard

import "github.com/a-h/templ"

// A paneHead is the head of a pane: what it is about, how that stands, and what
// can be done to it.
type paneHead struct {
	title   string // text someone else may have chosen
	badges  []templ.Component
	meta    templ.Component // a line under the title
	actions templ.Component
}
