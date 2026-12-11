package dashboard

// What a change of policy would refuse of what a key has been sending, for the
// review before it is saved. The proxy's own rules judged it (admin's preview),
// so the page never says something the proxy would not do.

import (
	"strconv"

	"github.com/kiranscript/kman/internal/admin"
)

// refusedShown is how many kinds of refused request the review names.
const refusedShown = 5

// A refusedLine is the requests that would be refused for one reason.
type refusedLine struct {
	requests string
	// before and name say what they asked for. name is the app's to choose.
	before, name string
	why          string
	// command, when set, is what lets them through again.
	command []string
}

func refusedLineOf(r admin.RefusedRequests, upstream string) refusedLine {
	l := refusedLine{requests: strconv.FormatInt(r.Requests, 10) + " ×", name: r.Operation}
	if r.Model != "" {
		l.before, l.name = "model", r.Model
	}
	switch r.Code {
	case admin.RefusedUnmetered:
		l.why = "kman cannot meter them (403 unmetered_request)."
	case unpricedCode:
		l.why = "kman has no price for it (403 unknown_model_price). Give it one:"
		if m := (unpricedModel{model: r.Model}); m.settable() {
			l.command = cmdSetPrice(r.Model, upstream)
		} else {
			l.why = "kman has no price for it (403 unknown_model_price)."
		}
	case admin.RefusedModel:
		l.why = "it is not in the list of models (403 model_not_allowed)."
	case admin.RefusedPath:
		l.why = "the key may not use this path (403 path_not_allowed)."
	}
	if r.Model == "" && r.Operation == "" {
		l.name = "requests naming a model kman does not keep"
	}
	return l
}

// refusedWarning is the warning for what saving would refuse, if it would refuse
// any of what the key has been sending.
func refusedWarning(preview admin.PolicyPreview, upstream string) (editWarning, bool) {
	if preview.Requests == 0 {
		return editWarning{}, false
	}
	made := counted(preview.Requests, "request")
	if preview.Partial {
		made = "at least " + made
	}
	w := editWarning{title: "This key made " + made + " in the last 7 days that this change would refuse"}
	var rest int64
	for i, r := range preview.Refused {
		if i < refusedShown {
			w.refused = append(w.refused, refusedLineOf(r, upstream))
		} else {
			rest += r.Requests
		}
	}
	if rest > 0 {
		w.after = "And " + counted(rest, "other request") + ". kman key show and kman events list what the key sends."
	}
	return w, true
}
