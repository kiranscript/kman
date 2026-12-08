package dashboard

import (
	"context"
	"net/http"
	"strings"

	"github.com/a-h/templ"

	"github.com/kiranscript/kman/internal/admin"
)

// attentionAdmin names the commands the pages of this section use.
type attentionAdmin interface {
	ListIncidents(context.Context, admin.IncidentQuery) (admin.IncidentList, error)
	ListKeys(context.Context, admin.KeyQuery) (admin.KeyList, error)
	ListCanaries(context.Context) (admin.CanaryList, error)
	ListUpstreams(context.Context) (admin.UpstreamList, error)
	Events(context.Context, admin.EventQuery) (admin.EventPage, error)
	GetIncident(context.Context, admin.IncidentRef) (admin.IncidentDetail, error)
	GetKey(context.Context, admin.KeyRef) (admin.Key, error)
	GetCanary(context.Context, admin.CanaryRef) (admin.Canary, error)
	incidentActionsAdmin
	keyActionsAdmin
	compromiseAdmin
	ListPrices(context.Context, admin.PriceQuery) (admin.PriceList, error)
	PriceDataStatus(context.Context) (admin.PriceDataStatus, error)
	alertsAdmin
}

// attentionSection is Needs attention, the home page, and the incidents under
// it.
func (s *Server) attentionSection() section {
	home := func(r *http.Request) (view, error) {
		a, err := s.readAttention(r.Context())
		if err != nil {
			return view{}, err
		}
		return view{title: "Needs attention", pane: attentionPane(a)}, nil
	}
	return section{
		id: "attention", title: "Needs attention", path: "/ui/", shortcut: "n", icon: iconAttention,
		list: func(ctx context.Context) (listView, error) {
			a, err := s.readAttention(ctx)
			if err != nil {
				return listView{}, err
			}
			return listView{id: "attention", title: "Needs attention", note: "Most severe first", actions: alertsButton(), rows: a.rows(ctx)}, nil
		},
		pages: []pageRoute{{path: "/ui", render: home}, {path: "/ui/", render: home}, {path: "/ui/incidents/", prefix: true, render: s.incidentView},
			{path: pricesPath, render: s.pricesView},
			{path: alertsPath, render: s.alertsView}, {path: newChannelPath, render: s.newChannelView},
			{path: alertsPath + "/", prefix: true, render: s.alertsView}},
		routes: []route{{path: "/ui/incidents/", prefix: true, methods: []string{"POST"}, handle: (*Server).incidentChange},
			{path: newChannelPath, methods: []string{"POST"}, handle: (*Server).addChannel},
			{path: alertsPath + "/", prefix: true, methods: []string{"POST"}, handle: (*Server).channelChange}},
		live: s.onChange(s.attentionUpdates),
	}
}

// attentionUpdates is what keeps an open page current: the rail's count and the
// list, on every page, since a row of the list opens panes of other sections;
// and the pane, when it is one of this section's.
func (s *Server) attentionUpdates(ctx context.Context, path string) ([]update, error) {
	a, err := s.readAttention(ctx)
	if err != nil {
		return nil, err
	}
	list, err := listUpdate(ctx, "attention", a.rows(ctx))
	if err != nil {
		return nil, err
	}
	updates := []update{countUpdate("attention", len(a.open)), list}
	if isIncidentPath(path) {
		pane, err := s.incidentUpdates(ctx, path)
		if err != nil {
			return nil, err
		}
		updates = append(updates, pane...)
	}
	if path == pricesPath {
		region, err := regionUpdate(ctx, "prices", pricesBody(a.unpriced))
		if err != nil {
			return nil, err
		}
		updates = append(updates, region)
	}
	if path == alertsPath || strings.HasPrefix(path, alertsPath+"/") && path != newChannelPath {
		p, err := s.readAlerts(ctx)
		if err != nil {
			return nil, err
		}
		region, err := regionUpdate(ctx, "channels", channelList(p.channels))
		if err != nil {
			return nil, err
		}
		updates = append(updates, region)
	}
	if path == "/ui" || path == "/ui/" {
		summary, err := regionUpdate(ctx, "attention-summary", attentionHome(a))
		if err != nil {
			return nil, err
		}
		updates = append(updates, summary)
	}
	return updates, nil
}

func (s *Server) pricesView(r *http.Request) (view, error) {
	a, err := s.readAttention(r.Context())
	if err != nil {
		return view{}, err
	}
	return view{title: "Models without a price", pane: pricesPane(a.unpriced)}, nil
}

// isIncidentPath says whether path is under an incident's page.
func isIncidentPath(path string) bool { return strings.HasPrefix(path, "/ui/incidents/") }

func (s *Server) incidentView(r *http.Request) (view, error) {
	id, action, option, ok := parseIncidentPath(r.URL.Path)
	if !ok {
		return missingIncident(), nil
	}
	p, err := s.readIncident(r.Context(), id)
	if isNotFound(err) {
		return missingIncident(), nil
	} else if err != nil {
		return view{}, err
	}
	if s.demo != nil {
		s.demoOpened.Store(true) // the demo's first step has done its work
	}
	p.open, p.option = action, option
	return p.view(incidentPane(p)), nil
}

// incidentUpdates are the parts of an incident's pane, kept current. The
// confirmation the page's path opens stays open in them.
func (s *Server) incidentUpdates(ctx context.Context, path string) ([]update, error) {
	id, action, option, ok := parseIncidentPath(path)
	if !ok {
		return nil, nil
	}
	p, err := s.readIncident(ctx, id)
	if isNotFound(err) {
		return nil, nil
	} else if err != nil {
		return nil, err
	}
	p.open, p.option = action, option
	var updates []update
	for _, region := range []struct {
		id      string
		content templ.Component
	}{
		{"incident-head", incidentHead(p)}, {"incident-steps", incidentSteps(p)},
		{"incident-evidence", incidentEvidence(p)}, {"incident-timeline", incidentTimeline(p)},
	} {
		u, err := regionUpdate(ctx, region.id, region.content)
		if err != nil {
			return nil, err
		}
		updates = append(updates, u)
	}
	return updates, nil
}
