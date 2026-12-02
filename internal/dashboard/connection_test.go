package dashboard_test

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
	"time"
)

// browse is a signed-in browser's GET of a path under the dashboard.
func (in *install) browse(cookie *http.Cookie, path string) *httptest.ResponseRecorder {
	headers := map[string]string{}
	if cookie != nil {
		headers["Cookie"] = cookie.String()
	}
	return in.request("GET", testOrigin+path, "", headers)
}

var pageMeta = regexp.MustCompile(`<meta name="kman-page" content="([A-Z2-7]{26})" data-key="([A-Za-z0-9_-]{43})"/?>`)

// pageKey reads the id and key a signed-in page was given.
func pageKey(t *testing.T, body string) (id string, key []byte) {
	t.Helper()
	m := pageMeta.FindStringSubmatch(body)
	if m == nil {
		t.Fatalf("the page names no page key:\n%s", body)
	}
	key, err := base64.RawURLEncoding.DecodeString(m[2])
	if err != nil {
		t.Fatal(err)
	}
	return m[1], key
}

func proof(key []byte, nonce string) string {
	m := hmac.New(sha256.New, key)
	m.Write([]byte(nonce))
	return base64.RawURLEncoding.EncodeToString(m.Sum(nil))
}

const nonce = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYX"

func TestTheAliveRouteProvesOnlyThisRun(t *testing.T) {
	in := newInstall(t, testOrigin)
	c := in.signIn(t, in.owner)
	id, key := pageKey(t, in.browse(c, "/ui/").Body.String())
	other, otherKey := pageKey(t, in.browse(c, "/ui/").Body.String())
	if id == other || string(key) == string(otherKey) {
		t.Fatal("two pages share an id or a key")
	}
	// No cookie: the route needs no session.
	path := "/ui/alive?page=" + id + "&nonce=" + nonce
	w := in.browse(nil, path)
	if w.Code != 200 || w.Body.String() != proof(key, nonce) {
		t.Fatalf("alive: %d %q, want the nonce's HMAC under the page's key", w.Code, w.Body)
	}
	if len(w.Result().Cookies()) != 0 {
		t.Error("the aliveness route set a cookie")
	}
	in.serve(t, testOrigin) // a restart
	if w := in.browse(nil, path); w.Code != 200 || w.Body.String() == proof(key, nonce) {
		t.Errorf("a new run proved it is the old one: %d", w.Code)
	}
	for _, bad := range []string{"", "?page=" + id, "?nonce=" + nonce, "?page=" + id + "&nonce=short",
		"?page=" + id + "&nonce=" + strings.Repeat("a", 200), "?page=x&nonce=" + nonce} {
		if w := in.browse(nil, "/ui/alive"+bad); w.Code != 400 {
			t.Errorf("alive%s: %d, want 400", bad, w.Code)
		}
	}
}

func TestTheSessionCheckSaysWhetherTheSessionIsLive(t *testing.T) {
	in := newInstall(t, testOrigin)
	c := in.signIn(t, in.owner)
	if w := in.browse(c, "/ui/session"); w.Code != 204 {
		t.Errorf("live session: %d", w.Code)
	}
	if w := in.browse(nil, "/ui/session"); w.Code != 401 || w.Header().Get("Kman-Session") != "ended" {
		t.Errorf("no session: %d %q", w.Code, w.Header().Get("Kman-Session"))
	}
}

// leaving is a browser that leaves as soon as it has received something.
type leaving struct {
	*httptest.ResponseRecorder
	leave context.CancelFunc
}

func (l leaving) Flush() {
	l.ResponseRecorder.Flush()
	l.leave()
}

// stream opens a page's live stream and leaves at once.
func (in *install) stream(t *testing.T, cookie *http.Cookie, page string) *httptest.ResponseRecorder {
	t.Helper()
	ctx, leave := context.WithCancel(t.Context())
	defer leave()
	r := httptest.NewRequest("GET", testOrigin+"/ui/stream?page="+page+"&path=%2Fui%2F", nil).WithContext(ctx)
	r.Header.Set("Cookie", cookie.String())
	w := httptest.NewRecorder()
	in.h.ServeHTTP(leaving{w, leave}, r)
	return w
}

func TestLiveStreamDoesNotKeepASessionAlive(t *testing.T) {
	in := newInstall(t, testOrigin)
	c := in.signIn(t, in.owner)
	id, _ := pageKey(t, in.browse(c, "/ui/").Body.String())
	for range 11 {
		in.advance(time.Hour)
		if w := in.stream(t, c, id); w.Code != 200 || !strings.HasPrefix(w.Header().Get("Content-Type"), "text/event-stream") {
			t.Fatalf("stream: %d %s", w.Code, w.Header().Get("Content-Type"))
		}
		in.browse(nil, "/ui/alive?page="+id+"&nonce="+nonce)
		if w := in.browse(c, "/ui/session"); w.Code != 204 {
			t.Fatalf("session check: %d", w.Code)
		}
	}
	in.advance(time.Hour) // twelve hours since the operator's own last request
	if w := in.browse(c, "/ui/session"); w.Code != 401 {
		t.Errorf("the page's own requests kept the session alive: %d", w.Code)
	}
}
