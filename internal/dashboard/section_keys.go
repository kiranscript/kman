package dashboard

import (
	"context"
	"net/http"
	"strings"
)

// keysAdmin names the commands the pages of this section use.
type keysAdmin interface {
	newKeyAdmin
	keyPageAdmin
	canaryAdmin
	knownAdmin
}

// keysSection is the virtual keys: the list, a key's page and creating a key.
func (s *Server) keysSection() section {
	home := func(r *http.Request) (view, error) {
		f, err := s.readFleet(r.Context())
		if err != nil {
			return view{}, err
		}
		return view{title: "Keys", pane: keysPane(f)}, nil
	}
	return section{
		id: "keys", title: "Keys", path: "/ui/keys", shortcut: "k", icon: iconKey,
		list: func(ctx context.Context) (listView, error) {
			f, err := s.readFleet(ctx)
			if err != nil {
				return listView{}, err
			}
			return f.list(ctx), nil
		},
		pages: []pageRoute{{path: "/ui/keys", render: home}, {path: newKeyPath, render: s.newKeyView},
			{path: canariesPath, render: s.canariesView}, {path: newCanaryPath, render: s.newCanaryView},
			{path: sourcesPath, render: s.knownView}, {path: newSourcePath, render: s.newSourceView},
			{path: sourcesPath + "/", prefix: true, render: s.knownView},
			{path: "/ui/keys/", prefix: true, render: s.keyView}},
		routes: []route{
			{path: newKeyPath, methods: []string{"POST"}, handle: (*Server).newKeyChange},
			{path: newCanaryPath, methods: []string{"POST"}, handle: (*Server).createCanary},
			{path: newSourcePath, methods: []string{"POST"}, handle: (*Server).addSource},
			{path: sourcesPath + "/", prefix: true, methods: []string{"POST"}, handle: (*Server).removeSource},
			{path: "/ui/keys/", prefix: true, methods: []string{"POST"}, handle: (*Server).keyChange},
		},
		live: s.onChange(s.keysUpdates),
	}
}

// keysUpdates keeps the key list current wherever a row of it may be open, and
// the pane when it is one of this section's.
func (s *Server) keysUpdates(ctx context.Context, path string) ([]update, error) {
	mine := path == "/ui/keys" || strings.HasPrefix(path, "/ui/keys/")
	if !mine && !isIncidentPath(path) {
		return nil, nil
	}
	f, err := s.readFleet(ctx)
	if err != nil {
		return nil, err
	}
	list, err := listUpdate(ctx, "keys", f.rows(ctx))
	if err != nil {
		return nil, err
	}
	updates := []update{list}
	switch {
	case path == "/ui/keys":
		summary, err := regionUpdate(ctx, "keys-summary", keysSummary(f))
		if err != nil {
			return nil, err
		}
		updates = append(updates, summary)
	case path == canariesPath:
		canaries, err := s.readCanaries(ctx)
		if err != nil {
			return nil, err
		}
		region, err := regionUpdate(ctx, "canaries", canaryList(canaries))
		if err != nil {
			return nil, err
		}
		updates = append(updates, region)
	case path == sourcesPath || strings.HasPrefix(path, sourcesPath+"/"):
		if path == newSourcePath {
			break // a form is never drawn again
		}
		p, err := s.readKnown(ctx)
		if err != nil {
			return nil, err
		}
		region, err := regionUpdate(ctx, "known-sources", knownList(p.sources))
		if err != nil {
			return nil, err
		}
		updates = append(updates, region)
	case path == newCanaryPath: // a form is never drawn again
	case mine:
		pane, err := s.keyUpdates(ctx, path)
		if err != nil {
			return nil, err
		}
		updates = append(updates, pane...)
	}
	return updates, nil
}
