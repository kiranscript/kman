package dashboard

import (
	"context"
	"net/http"
	"strings"

	"github.com/kiranscript/kman/internal/admin"
)

// upstreamsAdmin names the commands the pages of this section use.
type upstreamsAdmin interface {
	ListUpstreams(context.Context) (admin.UpstreamList, error)
	GetUpstream(context.Context, admin.UpstreamRef) (admin.Upstream, error)
	ListPresets(context.Context) (admin.PresetList, error)
	ListKeys(context.Context, admin.KeyQuery) (admin.KeyList, error)
	AddUpstream(context.Context, admin.AddUpstreamRequest) (admin.Upstream, error)
	AddCredential(context.Context, admin.AddCredentialRequest) (admin.Credential, error)
	Events(context.Context, admin.EventQuery) (admin.EventPage, error)
	newKeyAdmin
	compromiseAdmin
}

// upstreamsSection is the upstreams and their credentials: the list, a page for
// each, and connecting a provider.
func (s *Server) upstreamsSection() section {
	home := func(r *http.Request) (view, error) {
		p, err := s.readProviders(r.Context())
		if err != nil {
			return view{}, err
		}
		return view{title: "Upstreams", pane: upstreamsPane(p)}, nil
	}
	return section{
		id: "upstreams", title: "Upstreams", path: upstreamsPath, shortcut: "u", icon: iconUpstream,
		list: func(ctx context.Context) (listView, error) {
			p, err := s.readProviders(ctx)
			if err != nil {
				return listView{}, err
			}
			return p.list(), nil
		},
		pages: []pageRoute{{path: upstreamsPath, render: home}, {path: newUpstreamPath, render: s.newUpstreamView},
			{path: newUpstreamPath + "/", prefix: true, render: s.setupView}, {path: upstreamsPath + "/", prefix: true, render: s.upstreamView}},
		routes: []route{
			{path: newUpstreamPath, methods: []string{"POST"}, handle: (*Server).addUpstreamChange},
			{path: newUpstreamPath + "/", prefix: true, methods: []string{"POST"}, handle: (*Server).setupChange},
			{path: upstreamsPath + "/", prefix: true, methods: []string{"POST"}, handle: (*Server).upstreamChange},
		},
		live: s.onChange(s.upstreamsUpdates),
	}
}

// setupUpdates keeps the wait for a key's first request current. Nothing else
// of the page changes: its forms are being typed in.
func (s *Server) setupUpdates(ctx context.Context, id, key string) ([]update, error) {
	p, err := s.readSetup(ctx, id, key)
	if isNotFound(err) || (err == nil && p.key == nil) {
		return nil, nil
	} else if err != nil {
		return nil, err
	}
	status, err := regionUpdate(ctx, "first-request", firstStatus(p))
	if err != nil {
		return nil, err
	}
	return []update{status}, nil
}

// upstreamsUpdates keeps the list current, and the pane when it is one of this
// section's.
func (s *Server) upstreamsUpdates(ctx context.Context, path string) ([]update, error) {
	if path != upstreamsPath && !strings.HasPrefix(path, upstreamsPath+"/") {
		return nil, nil
	}
	p, err := s.readProviders(ctx)
	if err != nil {
		return nil, err
	}
	list, err := listUpdate(ctx, "upstreams", p.rows())
	if err != nil {
		return nil, err
	}
	updates := []update{list}
	if path == upstreamsPath {
		summary, err := regionUpdate(ctx, "upstreams-summary", upstreamsSummary(p))
		if err != nil {
			return nil, err
		}
		return append(updates, summary), nil
	}
	var pane []update
	if id, key, ok := parseSetupPath(path); ok {
		pane, err = s.setupUpdates(ctx, id, key)
	} else {
		pane, err = s.upstreamUpdates(ctx, path)
	}
	if err != nil {
		return nil, err
	}
	return append(updates, pane...), nil
}
