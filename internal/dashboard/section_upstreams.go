package dashboard

// upstreamsAdmin names the commands the pages of this section use.
type upstreamsAdmin interface{}

// upstreamsSection is the upstreams and their credentials. Its pages are not
// built yet: it shows how to see them from a terminal.
func (s *Server) upstreamsSection() section {
	return stubSection(section{id: "upstreams", title: "Upstreams", path: "/ui/upstreams", shortcut: "u", icon: iconUpstream},
		[]string{"kman", "upstream", "list"}, "/ui/upstreams/")
}
