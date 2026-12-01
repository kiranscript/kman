package dashboard

import (
	"net/http"

	"github.com/a-h/templ"
)

// A new secret is shown once, in the only modal. It is only ever in the
// response to a POST that htmx made; the page's script takes it away when the
// modal closes and when the page is left.

type shownSecret struct {
	name, value string
	// copyLabel names the copy button, where "the secret for" the name would not
	// do.
	copyLabel string
	// about, when set, says what uses the secret.
	about templ.Component
}

type secretView struct {
	title, note string
	secrets     []shownSecret
}

// respondSecret answers a change that made secrets: the pane as it is now, and
// the modal that shows them. Only a handler of a POST may call it.
func (s *Server) respondSecret(w http.ResponseWriter, r *http.Request, sectionID string, v view, secrets secretView) {
	if r.Method != http.MethodPost || r.Header.Get("HX-Request") != "true" {
		http.Error(w, "A secret is only shown to the dashboard's own page", http.StatusBadRequest)
		return
	}
	f := frame{section: sectionID, view: v, path: returnPath(v.path), command: signInCommand(v.path)}
	addressChanged(w, f.path)
	s.render(w, r, http.StatusOK, secretResponse(f, secrets))
}

func (s shownSecret) copies() string {
	if s.copyLabel != "" {
		return s.copyLabel
	}
	return "Copy the secret for " + visible(s.name)
}
