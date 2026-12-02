package dashboard

import (
	"bytes"
	"io/fs"
	"path"
)

const (
	cssType    = "text/css; charset=utf-8"
	scriptType = "text/javascript; charset=utf-8"
)

// staticFiles are the files served, by name, with their content types. The
// licences embedded beside them are not served.
var staticFiles = map[string]string{
	"dashboard.css": cssType,
	"icon.svg":      "image/svg+xml",
	"htmx.min.js":   scriptType,
	"sha256.js":     scriptType,
	"live.js":       scriptType,
	"updates.js":    scriptType,
	"kman.js":       scriptType,
	"pages.js":      scriptType,
	"reload.js":     scriptType,
}

// staticFile is one served file. A page's own styles and script go in a file of
// its own under static/pages, which is served as part of dashboard.css or as
// pages.js, so that two pages do not edit one file.
func staticFile(name string) ([]byte, error) {
	var parts [][]byte
	pattern := ""
	switch name {
	case "dashboard.css":
		pattern = "static/pages/*.css"
	case "pages.js":
		pattern = "static/pages/*.js"
	}
	if name != "pages.js" {
		data, err := assets.ReadFile(path.Join("static", name))
		if err != nil {
			return nil, err
		}
		parts = append(parts, data)
	}
	if pattern != "" {
		more, err := fs.Glob(assets, pattern)
		if err != nil {
			return nil, err
		}
		for _, file := range more { // Glob sorts them
			data, err := assets.ReadFile(file)
			if err != nil {
				return nil, err
			}
			parts = append(parts, data)
		}
	}
	return bytes.Join(parts, []byte("\n")), nil
}
