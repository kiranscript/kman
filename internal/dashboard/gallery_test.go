package dashboard

// The component gallery: every part of the design system in every state, on one
// page that only a test build serves. The accessibility test and the
// screenshots read it.
//
// A page's ticket adds the states of its parts in a gallery_<section>_test.go
// of its own: it appends to exhibits and to pageStates from an init function.

import (
	"context"
	"io"
	"net/http"
	"strings"

	"github.com/a-h/templ"

	"github.com/kiranscript/kman/internal/admin"
)

// An exhibit is one part of the design system, in its states.
type exhibit struct {
	title     string
	specimens []specimen
}

type specimen struct {
	name string
	show func(s *Server) templ.Component
}

var exhibits []exhibit

func exhibitOf(title string, specimens ...specimen) {
	exhibits = append(exhibits, exhibit{title, specimens})
}

func part(name string, c templ.Component) specimen {
	return specimen{name, func(*Server) templ.Component { return c }}
}

const galleryStyle = `
body { height: auto; }
.gallery { max-width: 76rem; margin: 0 auto; padding: var(--space-5) var(--space-4) var(--space-7); display: flex; flex-direction: column; gap: var(--space-6); }
.exhibit { display: flex; flex-direction: column; gap: var(--space-3); }
.exhibit > h2 { padding-bottom: var(--space-2); font-size: var(--text-xl); border-bottom: 2px solid var(--text); }
.specimens { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(26rem, 100%), 1fr)); gap: var(--space-4); align-items: start; }
.specimen { display: flex; flex-direction: column; gap: var(--space-2); min-width: 0; margin: 0; padding: var(--space-3); background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius-m); }
.specimen > figcaption { font: 600 var(--text-xs) var(--mono); color: var(--muted); }
.specimen .list { height: auto; border: 1px solid var(--line); }
.specimen:has(.entries-frame) { grid-column: 1 / -1; }
.specimen .entries-bar { position: static; }
.specimen .list-scroll { max-height: none; }
.specimen .rail { border: 1px solid var(--line); }
.specimen .pane-center { min-height: 8rem; }
.specimen .link-notice, .specimen .toasts { position: static; width: auto; transform: none; }
.specimen .pane-changed { position: static; align-self: flex-start; }
.specimen .loading { position: static; }
.specimen .sheet { display: flex; flex-direction: column; gap: var(--space-4); position: static; width: auto; max-height: none; margin: 0; }
.specimen .new-pill { position: static; transform: none; margin: var(--space-2); }
.specimen .row.is-new { animation: none; }
.specimen .card { margin: 0; width: auto; }
.demo-focus { outline: 3px solid var(--accent); outline-offset: 2px; }
`

// withGallery serves the gallery besides the dashboard's own pages.
func withGallery(s *Server) {
	s.routes = append(s.routes,
		route{path: "/ui/gallery", methods: reads, handle: func(s *Server, w http.ResponseWriter, r *http.Request, _ admin.DashboardSession) {
			s.render(w, r, http.StatusOK, galleryPage(s, s.shell("", "Component gallery")))
		}},
		route{path: "/ui/gallery.css", methods: reads, handle: func(_ *Server, w http.ResponseWriter, _ *http.Request, _ admin.DashboardSession) {
			w.Header().Set("Content-Type", cssType)
			io.WriteString(w, galleryStyle)
		}})
}

func galleryPage(s *Server, sh shell) templ.Component {
	return templ.ComponentFunc(func(ctx context.Context, w io.Writer) error {
		var sections []templ.Component
		for i, e := range exhibits {
			var shown []templ.Component
			for _, sp := range e.specimens {
				shown = append(shown, markup(`<figure class="specimen" data-specimen="`+templ.EscapeString(e.title+": "+sp.name)+`"><figcaption>`+
					templ.EscapeString(sp.name)+`</figcaption>`, `</figure>`, sp.show(s)))
			}
			id := "exhibit-" + count(int64(i))
			sections = append(sections, markup(`<section class="exhibit" aria-labelledby="`+id+`"><h2 id="`+id+`">`+templ.EscapeString(e.title)+
				`</h2><div class="specimens">`, `</div></section>`, shown...))
		}
		body := templ.Join(
			markup(`<link rel="stylesheet" href="/ui/gallery.css">`, ""),
			markup(`<main class="gallery" id="pane"><h1>Component gallery</h1>`, `</main>`, sections...),
			overlays(s.sections, []string{"kman", "dashboard"}),
		)
		return document(sh.assets, "Component gallery · kman", &sh).Render(templ.WithChildren(ctx, body), w)
	})
}

// galleryText is the text of the gallery, for the test that holds it to the
// list of parts.
func galleryText(s *Server) (string, error) {
	var b strings.Builder
	err := galleryPage(s, s.shell("", "Component gallery")).Render(withClock(context.Background(), s.now), &b)
	return b.String(), err
}
