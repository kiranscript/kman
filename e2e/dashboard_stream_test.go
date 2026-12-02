package e2e_test

import (
	"bufio"
	"net/http"
	"net/url"
	"regexp"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"
)

// An open dashboard page holds a live stream, which ends as kman begins to stop
// and does not hold the listener open until the grace runs out.
func TestAnOpenDashboardDoesNotHoldKmanFromStopping(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows cannot send SIGTERM to another process")
	}
	h := installed(t)
	s := h.serve(t)
	h.login(t, s)
	link := dashboardLink(t, h)
	status, cookie, _ := dashboardRequest(t, s.admin, link.Host, "POST", link.RequestURI(), "")
	if status != http.StatusSeeOther {
		t.Fatalf("sign-in: %d", status)
	}
	cookie, _, _ = strings.Cut(cookie, ";")
	get := func(target string) *http.Response {
		t.Helper()
		r, err := http.NewRequestWithContext(t.Context(), "GET", "http://"+s.admin+target, nil)
		if err != nil {
			t.Fatal(err)
		}
		r.Host = link.Host
		r.Header.Set("Cookie", cookie)
		response, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { response.Body.Close() })
		if response.StatusCode != http.StatusOK {
			t.Fatalf("%s: %d", target, response.StatusCode)
		}
		return response
	}
	var id string
	lines := bufio.NewScanner(get("/ui/").Body)
	lines.Buffer(nil, 1<<20)
	for lines.Scan() {
		if m := regexp.MustCompile(`name="kman-page" content="([A-Z2-7]+)"`).FindStringSubmatch(lines.Text()); m != nil {
			id = m[1]
		}
	}
	stream := bufio.NewScanner(get("/ui/stream?path=%2Fui%2F&page=" + url.QueryEscape(id)).Body)
	ready := false
	for !ready && stream.Scan() {
		ready = stream.Text() == "event: ready"
	}
	if !ready {
		t.Fatal("the stream said nothing")
	}
	asked := time.Now()
	if err := s.cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	if code := s.wait(t); code != 0 {
		t.Fatalf("kman serve exited %d:\n%s", code, s.logs)
	}
	// The grace for requests in flight is 10 s.
	if took := time.Since(asked); took > 5*time.Second {
		t.Errorf("kman took %v to stop with a page open", took)
	}
	for stream.Scan() {
	}
	if strings.Contains(s.logs.String(), "level=ERROR") {
		t.Errorf("stopping logged an error:\n%s", s.logs)
	}
}
