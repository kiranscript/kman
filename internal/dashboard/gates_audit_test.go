package dashboard

// What the audit log's pages may call (ADR 0016): reads alone.
func init() {
	allowedCommands = append(allowedCommands, "Audit", "AuditNames", "ListCanaries", "ListKeys", "ListUpstreams")
}
