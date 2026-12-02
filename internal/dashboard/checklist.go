package dashboard

import "github.com/a-h/templ"

type stepState string

const (
	stepDone    stepState = "done"
	stepCurrent stepState = "current"
	stepBlocked stepState = "blocked"
	stepAhead   stepState = "ahead"   // can be done, after the current one
	stepPassed  stepState = "passed"  // not done, with a later one taken
	stepSkipped stepState = "skipped" // not taken, and no longer to be
	stepLater   stepState = "later"   // comes after one still to be done
)

var stepStateWords = map[stepState]string{
	stepDone: "Done", stepCurrent: "Now", stepBlocked: "Blocked", stepAhead: "To do",
	stepPassed: "Not done", stepSkipped: "Not taken", stepLater: "Later",
}

// A step is one line of a checklist, which ticks itself from state.
type step struct {
	title string
	state stepState
	why   string // why a blocked step cannot be taken yet
	body  templ.Component
}
