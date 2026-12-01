package dashboard

import (
	"context"
	"net/http"
)

// stubSection is a section whose pages are not built yet: an empty list and
// pane that name the command which shows the same from a terminal. It goes
// once every section has its pages.
func stubSection(sec section, command []string, more ...string) section {
	sec.list = func(context.Context) (listView, error) {
		return listView{id: sec.id, title: sec.title, content: emptyState(empty{
			icon: sec.icon, title: "Not on the dashboard yet", text: "See them from a terminal.", command: command,
		})}, nil
	}
	render := func(*http.Request) (view, error) {
		return view{title: sec.title, pane: stubPane(sec.title, sec.icon)}, nil
	}
	sec.pages = append(sec.pages, pageRoute{path: sec.path, render: render})
	for _, path := range more {
		sec.pages = append(sec.pages, pageRoute{path: path, prefix: path[len(path)-1] == '/', render: render})
	}
	return sec
}
