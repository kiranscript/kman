package dashboard

// attentionAdmin names the commands the pages of this section use.
type attentionAdmin interface{}

// attentionSection is Needs attention, the home page, and the incidents under
// it. Its pages are not built yet: it shows how to see them from a terminal.
func (s *Server) attentionSection() section {
	return stubSection(section{id: "attention", title: "Needs attention", path: "/ui/", shortcut: "n", icon: iconAttention},
		[]string{"kman", "incidents"}, "/ui", "/ui/incidents/")
}
