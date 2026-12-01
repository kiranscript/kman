package dashboard

import (
	"context"

	"github.com/kiranscript/kman/internal/admin"
)

// feedAdmin names the commands the pages of this section use.
type feedAdmin interface {
	Events(context.Context, admin.EventQuery) (admin.EventPage, error)
	WatchEvents(context.Context, admin.EventStreamQuery) (admin.EventStream, error)
	ListKeys(context.Context, admin.KeyQuery) (admin.KeyList, error)
	ListCanaries(context.Context) (admin.CanaryList, error)
	ListIncidents(context.Context, admin.IncidentQuery) (admin.IncidentList, error)
	GetIncident(context.Context, admin.IncidentRef) (admin.IncidentDetail, error)
}

const feedPath = "/ui/feed"

// feedSection is the live feed, as kman events --follow shows it: a pane of the
// full width, with no list beside it.
func (s *Server) feedSection() section {
	return section{
		id: "feed", title: "Live feed", path: feedPath, shortcut: "f", icon: iconFeed,
		pages: []pageRoute{{path: feedPath, render: s.feedView}, {path: feedPath + "/", prefix: true, render: s.feedView}},
		live:  s.feedLive,
	}
}
