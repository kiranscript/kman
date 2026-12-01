package dashboard

// feedAdmin names the commands the pages of this section use.
type feedAdmin interface{}

// feedSection is the live feed. Its page is not built yet: it shows how to
// follow the events from a terminal.
func (s *Server) feedSection() section {
	return stubSection(section{id: "feed", title: "Live feed", path: "/ui/feed", shortcut: "f", icon: iconFeed},
		[]string{"kman", "events", "--follow"})
}
