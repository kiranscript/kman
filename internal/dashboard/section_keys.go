package dashboard

// keysAdmin names the commands the pages of this section use.
type keysAdmin interface{}

// keysSection is the virtual keys, canaries among them. Its pages are not built
// yet: it shows how to see them from a terminal.
func (s *Server) keysSection() section {
	return stubSection(section{id: "keys", title: "Keys", path: "/ui/keys", shortcut: "k", icon: iconKey},
		[]string{"kman", "key", "list"}, "/ui/keys/")
}
