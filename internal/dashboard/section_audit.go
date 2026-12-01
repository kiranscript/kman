package dashboard

// auditAdmin names the commands the pages of this section use.
type auditAdmin interface{}

// auditSection is the audit log. Its page is not built yet: it shows how to
// read the log from a terminal.
func (s *Server) auditSection() section {
	return stubSection(section{id: "audit", title: "Audit log", path: "/ui/audit", shortcut: "a", icon: iconAudit},
		[]string{"kman", "audit"})
}
