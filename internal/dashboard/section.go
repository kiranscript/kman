package dashboard

import (
	"context"
	"errors"
	"net/http"

	"github.com/a-h/templ"

	"github.com/kiranscript/kman/internal/admin"
)

// A section is one item of the rail and everything under it. Each is built in a
// file of its own (section_<name>.go), so that building one page touches no
// other. To build a section's pages, replace its stub there:
//
//   - name the admin commands it uses in the file's interface (keysAdmin and
//     its like), and list them in the file's gate test;
//   - give list what the list shows, built of listPanel and listRow;
//   - give pages what the pane shows at each path;
//   - give routes its changes, each taken by POST, answered with s.respond (or
//     s.respondSecret when the change makes a secret) and limited with
//     http.MaxBytesReader;
//   - give live what keeps an open page current, with s.onChange: the rail
//     count on every page, and its list and regions when the path is its own;
//   - add its states to the gallery in a gallery_<name>_test.go file.
type section struct {
	id    string // names its rail item, its list and its count
	title string
	path  string // where its rail item leads
	// shortcut is the letter that follows g to jump here.
	shortcut string
	icon     iconName
	// list is the list beside every page of the section.
	list func(ctx context.Context) (listView, error)
	// pages are what the pane shows, by path.
	pages []pageRoute
	// routes are the section's other routes: its changes, which take POST alone
	// and may share a pane's path.
	routes []route
	live   liveFeed
}

// A pageRoute is a path the pane shows. One ending in a prefix covers every
// path under it.
type pageRoute struct {
	path   string
	prefix bool
	render func(r *http.Request) (view, error)
}

// A view is what the pane shows at a path.
type view struct {
	title string // the document's title
	pane  templ.Component
	// status is 200 unless set.
	status int
	// path is the pane's own, which a response to a POST must set: the page
	// returns to it after signing in again. A GET's is the request's.
	path string
	// push is the address a GET of a form is answered with: the page the form
	// asked for, which the browser shows and a reload reaches again.
	push string
}

// register adds a section to the rail and its routes to the mux.
func (s *Server) register(sec section) {
	s.sections = append(s.sections, sec)
	for _, page := range sec.pages {
		s.routes = append(s.routes, route{path: page.path, prefix: page.prefix, methods: reads, handle: show(sec.id, page.render)})
	}
	s.routes = append(s.routes, sec.routes...)
}

func (s *Server) section(id string) (section, bool) {
	for _, sec := range s.sections {
		if sec.id == id {
			return sec, true
		}
	}
	return section{}, false
}

// The fragments htmx asks for, by the id of what it swaps.
const (
	paneTarget      = "pane"      // a row was opened: the pane alone
	workspaceTarget = "workspace" // a rail item was chosen: the list and the pane
)

// show serves one page of a section: the whole page, or the part htmx asked
// for, so that every pane has a URL that reloads.
func show(sectionID string, render func(*http.Request) (view, error)) func(*Server, http.ResponseWriter, *http.Request, admin.DashboardSession) {
	return func(s *Server, w http.ResponseWriter, r *http.Request, _ admin.DashboardSession) {
		v, err := render(r)
		if err != nil {
			v = s.errorView(r, err)
		}
		s.respond(w, r, sectionID, v)
	}
}

// respond writes a view in the section it belongs to. A handler that changed
// something calls it with what the pane shows next, and the path of that pane:
// htmx swaps it in, and a plain form is sent there, so that a reload does not
// make the change again.
func (s *Server) respond(w http.ResponseWriter, r *http.Request, sectionID string, v view) {
	if r.Method == http.MethodPost && r.Header.Get("HX-Request") != "true" && v.status < 400 {
		w.Header().Set("Location", returnPath(v.path))
		w.WriteHeader(http.StatusSeeOther)
		return
	}
	if r.Method == http.MethodPost && v.path != "" {
		addressChanged(w, v.path)
	}
	if v.push != "" && v.status < 400 {
		v.path = returnPath(v.push)
		if r.Header.Get("HX-Request") != "true" {
			w.Header().Set("Location", v.path)
			w.WriteHeader(http.StatusSeeOther)
			return
		}
		w.Header().Set("HX-Push-Url", v.path)
	}
	if v.status == 0 {
		v.status = http.StatusOK
	}
	target := ""
	if r.Header.Get("HX-Request") == "true" {
		target = r.Header.Get("HX-Target")
	}
	if v.status >= 400 {
		w.Header().Set("Kman-Fragment", "error") // the script shows it where the page would be
	}
	if v.path == "" {
		v.path = r.URL.Path
	}
	f := frame{section: sectionID, view: v, path: v.path, command: signInCommand(v.path)}
	var page templ.Component
	switch target {
	case paneTarget:
		page = paneFragment(f)
	default:
		sec, ok := s.section(sectionID)
		if ok && sec.list != nil {
			list, err := sec.list(r.Context())
			if err != nil {
				s.log.Error("dashboard request failed", "route", sec.path)
				list = listView{title: sec.title, id: sec.id, content: listFailed(sec.path)}
			}
			f.list = &list
		}
		if target == workspaceTarget {
			page = workspaceFragment(f)
		} else {
			f.sections = s.sections
			page = appPage(s.shell(sectionID, v.title), f)
		}
	}
	s.render(w, r, v.status, page)
}

func (s *Server) render(w http.ResponseWriter, r *http.Request, status int, page templ.Component) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(status)
	if r.Method != http.MethodHead {
		if err := page.Render(r.Context(), w); err != nil {
			s.log.Debug("dashboard page response interrupted")
		}
	}
}

// shell is what the document of a signed-in page holds besides its frame.
func (s *Server) shell(sectionID, title string) shell {
	return shell{assets: s.static, title: title, section: sectionID, page: s.newPage(), now: s.now()}
}

// errorView says what went wrong and what to do next, never the raw error of
// something unforeseen.
func (s *Server) errorView(r *http.Request, err error) view {
	var ae *admin.Error
	if errors.As(err, &ae) && ae.Code == admin.CodeNotFound {
		return notFoundView()
	}
	s.log.Error("dashboard request failed", "route", s.match(r.Method, r.URL.Path).path)
	return view{title: "Something went wrong", status: http.StatusInternalServerError, pane: errorState(failure{
		title:    "This page could not be loaded",
		happened: "kman could not read what it shows. Nothing was changed.",
		next:     "Look at the log of kman serve for the reason, then try again.",
		retry:    r.URL.Path,
	})}
}

func notFoundView() view {
	return view{title: "Page not found", status: http.StatusNotFound, pane: errorState(failure{
		title:    "Page not found",
		happened: "There is nothing at this address.",
		next:     "It may have been removed, or the link may be mistyped.",
		home:     true,
	})}
}

// missing is every signed-in path no section serves.
func (s *Server) missing(w http.ResponseWriter, r *http.Request, _ admin.DashboardSession) {
	s.respond(w, r, "", notFoundView())
}

// addressChanged has the page that made a change show the address of the pane
// it is answered with, not that of the confirmation it sent.
func addressChanged(w http.ResponseWriter, path string) {
	w.Header().Set("HX-Replace-Url", returnPath(path))
}

// signInCommand is the command a page prints to sign in again and return to
// path. It names a path only if kman dashboard --next would take it.
func signInCommand(path string) []string {
	if next := returnPath(path); next != "/ui/" {
		return []string{"kman", "dashboard", "--next", next}
	}
	return []string{"kman", "dashboard"}
}
