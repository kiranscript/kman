package dashboard

// A change a page asks for: taken by POST from the form of its confirmation,
// done by an admin command, and answered with the page as it then stands, or
// with why it was not done.

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strconv"

	"github.com/a-h/templ"

	"github.com/kiranscript/kman/internal/admin"
)

// An outcome is what to show after a change: the secrets it made, once, or a
// word that it was done.
type outcome struct {
	secrets *secretView
	toast   string
}

// A change is what a page's POST asks for, for takeChange.
type change[P any] struct {
	section string
	// secret says the change makes or takes a secret.
	secret bool
	// read reads the page the change is asked from, and missing is what to show
	// when it is not there.
	read    func(context.Context) (P, error)
	missing func() view
	// do makes the change the form asks for.
	do func(context.Context, P, url.Values) (outcome, error)
	// show draws the page, saying why a change was refused. Its view names the
	// page's own path.
	show func(page P, refused *failure) view
}

// takeChange reads a change's form, makes the change and answers with the page
// as it then stands: with the secrets it made, shown once, with a word that it
// was done, or with why it was not.
func takeChange[P any](s *Server, w http.ResponseWriter, r *http.Request, c change[P]) {
	form, ok := changeForm(w, r)
	if !ok || (c.secret && !onlyFromThePage(w, r)) {
		return
	}
	// unreadable answers for a page that cannot be shown.
	unreadable := func(err error) {
		if isNotFound(err) {
			s.respond(w, r, c.section, c.missing())
		} else {
			s.respond(w, r, c.section, s.errorView(r, err))
		}
	}
	before, err := c.read(r.Context())
	if err != nil {
		unreadable(err)
		return
	}
	made, err := c.do(r.Context(), before, form)
	after, readErr := c.read(r.Context())
	if readErr != nil {
		// A secret that was made is shown whatever else fails: it is not to be
		// had again. It goes over the page as it stood.
		if made.secrets == nil {
			unreadable(readErr)
			return
		}
		s.log.Error("dashboard request failed", "route", s.match(r.Method, r.URL.Path).path)
		after = before
	}
	switch {
	case err != nil:
		refused, status := s.notDone(s.match(r.Method, r.URL.Path).path, err)
		v := c.show(after, &refused)
		v.status = status
		s.respond(w, r, c.section, v)
	case made.secrets != nil:
		s.respondSecret(w, r, c.section, c.show(after, nil), *made.secrets)
	default:
		v := c.show(after, nil)
		v.pane = templ.Join(v.pane, done(made.toast))
		s.respond(w, r, c.section, v)
	}
}

// maxChangeForm bounds a change's form. The longest holds a credential, of at
// most 16 KiB, each byte of which a form may write as three.
const maxChangeForm = 64 << 10

// changeForm reads the form of a change. It reports false having answered.
func changeForm(w http.ResponseWriter, r *http.Request) (url.Values, bool) {
	return limitedForm(w, r, maxChangeForm)
}

// limitedForm is changeForm for a form of at most limit bytes.
func limitedForm(w http.ResponseWriter, r *http.Request, limit int64) (url.Values, bool) {
	r.Body = http.MaxBytesReader(w, r.Body, limit)
	// The query of the address is not part of what was confirmed.
	r.URL.RawQuery = ""
	if err := r.ParseForm(); err != nil {
		http.Error(w, "Invalid form", http.StatusBadRequest)
		return nil, false
	}
	return r.PostForm, true
}

// onlyFromThePage refuses a change that makes a secret unless the page's script
// asked for it, before anything is changed: only the script can show the secret.
func onlyFromThePage(w http.ResponseWriter, r *http.Request) bool {
	if r.Header.Get("HX-Request") == "true" {
		return true
	}
	http.Error(w, "A secret is only shown to the dashboard's own page", http.StatusBadRequest)
	return false
}

func isNotFound(err error) bool {
	var ae *admin.Error
	return errors.As(err, &ae) && ae.Code == admin.CodeNotFound
}

// A formError is what is wrong with a form, for the operator to read.
type formError string

func (e formError) Error() string { return string(e) }

// typedName checks that the operator typed name to confirm, as the page shows
// it: a character that cannot be typed is typed as the number it is shown as.
func typedName(form url.Values, name string) error {
	if form.Get("confirm_name") != visible(name) {
		return formError("Type " + visible(name) + " exactly, to confirm. Nothing was changed.")
	}
	return nil
}

// incidentField is the incident a confirmed command is done for, as its form
// names it: the page's own, or none when the confirmation named none. A form
// naming another is refused.
func incidentField(form url.Values, page int64) (int64, error) {
	switch form.Get("for_incident") {
	case "":
		return 0, nil
	case strconv.FormatInt(page, 10):
		return page, nil
	}
	return 0, formError("The form names another incident than this page does. Open the confirmation again.")
}

// notDone says why a change was not made, and the status of the answer. An error
// kman did not foresee may have come after the change was made.
func (s *Server) notDone(route string, err error) (failure, int) {
	f := failure{title: "That was not done", next: "This page shows how things stand now. Check it before you try again."}
	var form formError
	var ae *admin.Error
	switch {
	case errors.As(err, &form):
		f.happened = form.Error()
		return f, http.StatusBadRequest
	case errors.As(err, &ae):
		f.happened = ae.Message
		status := map[admin.Code]int{admin.CodeInvalid: http.StatusBadRequest, admin.CodeNotFound: http.StatusNotFound, admin.CodeConflict: http.StatusConflict}[ae.Code]
		if status != 0 {
			return f, status
		}
	}
	s.log.Error("dashboard change failed", "route", route)
	return failure{title: "kman could not finish that", happened: "Something went wrong while kman made the change, which may or may not have been made.",
		next: "Check below how things stand, and the log of kman serve, before you try again."}, http.StatusInternalServerError
}
