package dashboard

// Known sources, under Keys: the places the operator has said are legitimate,
// to see, add to and remove from. "This was me" on an incident adds them too.

import (
	"context"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

const sourcesPath = "/ui/keys/known-sources"

// knownAdmin names the commands the pages of known sources use.
type knownAdmin interface {
	ListKeys(context.Context, admin.KeyQuery) (admin.KeyList, error)
	ListKnownSources(context.Context, admin.KnownSourceQuery) (admin.KnownSourceList, error)
	AddKnownSource(context.Context, admin.AddKnownSourceRequest) (admin.KnownSource, error)
	RemoveKnownSource(context.Context, admin.KnownSourceRef) (admin.KnownSource, error)
}

// A knownSource is one as the templates name it, so that none of them holds the
// module's path.
type knownSource = admin.KnownSource

type knownPage struct {
	sources []knownSource // the ones for every key first
	// removing is the id of the source whose removal is being confirmed, 0 for
	// none.
	removing int64
	// refused says why the change just asked for was not made.
	refused *failure
	now     time.Time
}

func (s *Server) readKnown(ctx context.Context) (*knownPage, error) {
	list, err := s.auth.ListKnownSources(ctx, admin.KnownSourceQuery{})
	if err != nil {
		return nil, err
	}
	return &knownPage{sources: list.KnownSources, now: clock(ctx)}, nil
}

func (p *knownPage) source(id int64) (knownSource, bool) {
	i := slices.IndexFunc(p.sources, func(k knownSource) bool { return k.ID == id })
	if i < 0 {
		return knownSource{}, false
	}
	return p.sources[i], true
}

func (p *knownPage) view() view {
	return view{title: "Known sources", pane: knownPane(p), path: sourcesPath}
}

// sourcePath opens the removal of a known source, and takes it by POST.
func sourcePath(id int64) string {
	return sourcesPath + "/" + strconv.FormatInt(id, 10) + "/remove"
}

// parseSourcePath reads the path of a known source's removal.
func parseSourcePath(path string) (int64, bool) {
	rest, ok := strings.CutPrefix(path, sourcesPath+"/")
	number, action, found := strings.Cut(rest, "/")
	id, err := strconv.ParseInt(number, 10, 64)
	return id, ok && found && action == "remove" && err == nil && id > 0 && number == strconv.FormatInt(id, 10)
}

// sourceFor is the keys a known source applies to, in a few words.
func sourceFor(k knownSource) string {
	if k.Scope == "" {
		return "every key"
	}
	return "the key " + admin.KeyLabel(k.KeyName, "", k.Scope)
}

func removeSourceConfirmation(k knownSource) confirmation {
	return confirmation{id: "remove-source", title: "Remove the known source " + k.Label + "?", submit: "Remove known source",
		action: sourcePath(k.ID), cancel: sourcesPath, asked: true,
		does: []string{"Use from " + sourceWhat(k) + " counts as new again, for " + sourceFor(k) + ": the first time a key turns up there, kman can open an incident."},
		spares: []string{"A place a key has already been used from stays in its history, so it does not count as new.",
			"No key is blocked or unblocked, and no incident is changed.", "Other known sources stay."},
		undoable: true, undo: "Add it again, with the same kind, value and label.",
		command: cmdRemoveKnownSource(k.ID)}
}

func missingSource() view {
	return view{title: "No such known source", status: http.StatusNotFound, pane: errorState(failure{
		title:    "No such known source",
		happened: "There is no known source at this address.",
		next:     "It may have been removed already. Look at the ones there are.",
		command:  cmdListKnownSources(),
		home:     true,
	})}
}

func (s *Server) knownView(r *http.Request) (view, error) {
	p, err := s.readKnown(r.Context())
	if err != nil {
		return view{}, err
	}
	if r.URL.Path != sourcesPath {
		id, ok := parseSourcePath(r.URL.Path)
		if _, there := p.source(id); !ok || !there {
			return missingSource(), nil
		}
		p.removing = id
	}
	return p.view(), nil
}

// removeSource takes the confirmation of a known source's removal.
func (s *Server) removeSource(w http.ResponseWriter, r *http.Request, _ admin.DashboardSession) {
	id, ok := parseSourcePath(r.URL.Path)
	if !ok {
		s.respond(w, r, "keys", missingSource())
		return
	}
	takeChange(s, w, r, change[*knownPage]{
		section: "keys", missing: missingSource, read: s.readKnown,
		do: func(ctx context.Context, _ *knownPage, _ url.Values) (outcome, error) {
			_, err := s.auth.RemoveKnownSource(ctx, admin.KnownSourceRef{ID: id})
			return outcome{toast: "Known source removed."}, err
		},
		show: func(p *knownPage, refused *failure) view {
			p.refused = refused
			return p.view()
		},
	})
}
