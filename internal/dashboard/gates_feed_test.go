package dashboard

// What the live feed's pages may call (ADR 0016): reads alone.
func init() {
	allowedCommands = append(allowedCommands, "Events", "GetIncident", "ListCanaries", "ListIncidents", "ListKeys", "WatchEvents")
}
