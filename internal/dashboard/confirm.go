package dashboard

import "github.com/a-h/templ"

// A confirmation is shown in place before an action: what it does, what it does
// not touch and whether it can be undone, with the command that does the same.
// Revoke and credential compromise also ask for a name to be typed.
type confirmation struct {
	id    string // distinguishes it on its page
	title string
	does  []string
	// spares is what the action does not touch.
	spares     []string
	undoable   bool
	undo       string // how, or why not
	command    []string
	action     string // the dashboard path that takes it by POST
	submit     string
	danger     bool
	fields     templ.Component // further inputs
	cancel     string          // the pane to go back to
	typedName  string          // when set, the operator types it before the action is offered
	needScript bool            // it takes or returns a secret: no plain-form fallback
	// choices, when set, picks among the ways the action can be done.
	choices templ.Component
	// detail, when set, is what to read first: what exactly would change.
	detail templ.Component
	// also is a further button beside the action's.
	also templ.Component
	// commandNote is what to know on running the command.
	commandNote string
	// asked says the operator asked for it: it takes the focus as it appears
	// (static/pages/confirm.js). The shared builders of confirmations set it.
	asked bool
}

// A choice is a way an action can be done, with the path that opens its
// confirmation.
type choice struct {
	label, path string
	chosen      bool
}
