package dashboard

// A change a page asks for: taken by POST from the form of its confirmation,
// done by an admin command, and answered with the page as it then stands, or
// with why it was not done.

import (
	"errors"
	"net/http"
	"net/url"
	"strconv"

	"github.com/kiranscript/kman/internal/admin"
)

// maxChangeForm bounds a change's form. The longest holds a credential, of at
// most 16 KiB, each byte of which a form may write as three.
const maxChangeForm = 64 << 10

// changeForm reads the form of a change. It reports false having answered.
func changeForm(w http.ResponseWriter, r *http.Request) (url.Values, bool) {
	r.Body = http.MaxBytesReader(w, r.Body, maxChangeForm)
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
