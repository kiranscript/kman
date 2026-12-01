package dashboard

// A change that is typed into a form is reviewed before it is made: the form,
// then a confirmation of what it says, with the command, and then the change
// itself, taken as any other (takeChange).

import (
	"context"
	"net/http"
	"net/url"

	"github.com/a-h/templ"
)

// A formFlow is a form of one page, whose address is path.
type formFlow[F any] struct {
	section, path string
	// page draws the page around the flow's current part.
	page func(body templ.Component) view
	// read reads what was typed, and the choices the form offers; nil is the
	// empty form.
	read func(context.Context, url.Values) (F, error)
	// check finds what is wrong, which body then says, and reports whether
	// nothing is.
	check   func(context.Context, F) (bool, error)
	body    func(F) templ.Component
	confirm func(F) confirmation
}

// show answers with the flow's form, as it stands.
func (fl formFlow[F]) show(ctx context.Context, typed url.Values) (view, error) {
	f, err := fl.read(ctx, typed)
	if err != nil {
		return view{}, err
	}
	v := fl.page(fl.body(f))
	v.path = fl.path
	return v, nil
}

// review takes a POST of the flow that does not make the change yet: the review
// of what was typed, or the form again for a change of mind. It reports false
// for the POST that confirms, which it leaves unanswered.
func review[F any](s *Server, w http.ResponseWriter, r *http.Request, form url.Values, fl formFlow[F]) bool {
	changing := form.Get("change") != ""
	if !changing && form.Get("step") == "create" {
		return false
	}
	f, err := fl.read(r.Context(), form)
	valid := true
	if err == nil && !changing {
		valid, err = fl.check(r.Context(), f)
	}
	if err != nil {
		s.respond(w, r, fl.section, s.errorView(r, err))
		return true
	}
	status, body := http.StatusOK, fl.body(f)
	switch {
	case !valid:
		status = http.StatusBadRequest
	case !changing:
		body = inlineConfirm(fl.confirm(f))
	}
	v := fl.page(body)
	v.status, v.path = status, fl.path
	s.respond(w, r, fl.section, v)
	return true
}
