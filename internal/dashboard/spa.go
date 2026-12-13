package dashboard

import (
	"errors"
	"html"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"strconv"
	"strings"
)

const spaPlaceholderHTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>Dashboard assets not built · kman</title>
</head>
<body>
<main>
<h1>Dashboard assets are not built</h1>
<p>This kman binary was compiled without built React dashboard assets. Build them with <code>npm --prefix web run build</code> and rebuild kman.</p>
</main>
</body>
</html>
`

func (s *Server) serveSPA(w http.ResponseWriter, r *http.Request) {
	setHeaders(w)
	if !s.origin.matches(r.Host) {
		host, _ := hostPort(r.Host, s.origin.Scheme)
		if !loopbackHost(host) {
			http.Error(w, "Misdirected Request", http.StatusMisdirectedRequest)
		} else if r.Method != http.MethodGet && r.Method != http.MethodHead {
			methodNotAllowed(w, reads)
		} else {
			s.serveSPAOriginNotice(w, r)
		}
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		methodNotAllowed(w, reads)
		return
	}
	site := r.Header.Get("Sec-Fetch-Site")
	navigation := topLevel(r)
	if (site == "same-site" || site == "cross-site") && !navigation {
		http.Error(w, "Cross-origin request refused", http.StatusForbidden)
		return
	}
	if s.crossOrigin.Check(r) != nil {
		http.Error(w, "Cross-origin request refused", http.StatusForbidden)
		return
	}

	reqPath := r.URL.Path
	if isSPAAuthPath(reqPath) && site != "cross-site" && site != "same-site" {
		clearSite(w)
	}

	rel := ""
	if reqPath != "/ui" {
		rel = strings.TrimPrefix(reqPath, "/ui/")
	}
	if strings.Contains(rel, "\\") || strings.Contains(rel, "..") {
		http.NotFound(w, r)
		return
	}

	// Hashed Vite assets under /ui/assets/* must exist; never fall back to index.html.
	if rel == "assets" || strings.HasPrefix(rel, "assets/") {
		clean := path.Clean(rel)
		if clean == "assets" || strings.HasPrefix(clean, "..") || strings.HasPrefix(path.Base(clean), ".") {
			http.NotFound(w, r)
			return
		}
		data, err := readSPAFile(s.spaFS, clean)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		writeSPABytes(w, r, spaContentType(clean), http.StatusOK, data)
		return
	}

	// Hidden files like .keep are never served directly.
	if rel != "" && strings.HasPrefix(path.Base(rel), ".") {
		http.NotFound(w, r)
		return
	}

	// Serve non-HTML static files present at the SPA root (e.g. icon.svg).
	if rel != "" && rel != "index.html" {
		clean := path.Clean(rel)
		if !strings.HasPrefix(clean, "..") {
			if data, err := readSPAFile(s.spaFS, clean); err == nil {
				writeSPABytes(w, r, spaContentType(clean), http.StatusOK, data)
				return
			}
			if clean == "icon.svg" {
				if data, err := assets.ReadFile("static/icon.svg"); err == nil {
					writeSPABytes(w, r, "image/svg+xml", http.StatusOK, data)
					return
				}
			}
		}
	}

	// Client-side SPA route fallback to index.html.
	indexData, err := readSPAFile(s.spaFS, "index.html")
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			writeSPABytes(w, r, "text/html; charset=utf-8", http.StatusServiceUnavailable, []byte(spaPlaceholderHTML))
			return
		}
		s.internalError(w, "/ui/")
		return
	}
	writeSPABytes(w, r, "text/html; charset=utf-8", http.StatusOK, indexData)
}

func (s *Server) serveSPAOriginNotice(w http.ResponseWriter, r *http.Request) {
	target := s.origin.String() + "/ui/"
	escaped := html.EscapeString(target)
	body := []byte("<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\"/>\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"/>\n<title>Open dashboard origin · kman</title>\n</head>\n<body>\n<main>\n<h1>Open kman at its dashboard origin</h1>\n<p>For cookie and origin isolation, open the dashboard at <a href=\"" + escaped + "\">" + escaped + "</a>.</p>\n</main>\n</body>\n</html>\n")
	writeSPABytes(w, r, "text/html; charset=utf-8", http.StatusOK, body)
}

func isSPAAuthPath(p string) bool {
	return p == "/ui/login" || strings.HasPrefix(p, "/ui/login/") || strings.HasPrefix(p, "/ui/setup/")
}

func readSPAFile(fsys fs.FS, name string) ([]byte, error) {
	if fsys == nil {
		return nil, fs.ErrNotExist
	}
	info, err := fs.Stat(fsys, name)
	if err != nil {
		return nil, err
	}
	if info.IsDir() {
		return nil, fs.ErrNotExist
	}
	return fs.ReadFile(fsys, name)
}

func writeSPABytes(w http.ResponseWriter, r *http.Request, contentType string, status int, data []byte) {
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	w.WriteHeader(status)
	if r.Method != http.MethodHead {
		_, _ = w.Write(data)
	}
}

func spaContentType(name string) string {
	switch strings.ToLower(path.Ext(name)) {
	case ".html":
		return "text/html; charset=utf-8"
	case ".js", ".mjs":
		return "text/javascript; charset=utf-8"
	case ".css":
		return "text/css; charset=utf-8"
	case ".svg":
		return "image/svg+xml"
	case ".json":
		return "application/json; charset=utf-8"
	case ".png":
		return "image/png"
	case ".ico":
		return "image/x-icon"
	case ".woff2":
		return "font/woff2"
	case ".woff":
		return "font/woff"
	case ".txt":
		return "text/plain; charset=utf-8"
	default:
		if ct := mime.TypeByExtension(path.Ext(name)); ct != "" {
			return ct
		}
		return "application/octet-stream"
	}
}
