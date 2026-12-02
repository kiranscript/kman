package dashboard

import (
	"context"

	"github.com/kiranscript/kman/internal/admin"
)

// auditAdmin names the commands the pages of this section use.
type auditAdmin interface {
	Audit(context.Context, admin.AuditQuery) (admin.AuditPage, error)
	AuditNames(context.Context) (admin.AuditNames, error)
	ListKeys(context.Context, admin.KeyQuery) (admin.KeyList, error)
	ListCanaries(context.Context) (admin.CanaryList, error)
	ListUpstreams(context.Context) (admin.UpstreamList, error)
}

const auditPath = "/ui/audit"

// auditSection is the audit log, as kman audit --follow shows it: a pane of
// the full width, with no list beside it.
func (s *Server) auditSection() section {
	return section{
		id: "audit", title: "Audit log", path: auditPath, shortcut: "a", icon: iconAudit,
		pages: []pageRoute{{path: auditPath, render: s.auditView}, {path: auditPath + "/", prefix: true, render: s.auditView}},
		live:  s.auditLive,
	}
}
