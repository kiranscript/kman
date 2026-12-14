package e2e_test

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

func uiMultipartRestore(t *testing.T, client *http.Client, origin string, data []byte) (int, []byte) {
	t.Helper()
	var mp bytes.Buffer
	mw := multipart.NewWriter(&mp)
	part, err := mw.CreateFormFile("file", "kman.backup")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := part.Write(data); err != nil {
		t.Fatal(err)
	}
	if err := mw.Close(); err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, origin+"/ui/api/system/restore", &mp)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set("Origin", origin)
	req.Header.Set("Sec-Fetch-Site", "same-origin")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	return resp.StatusCode, raw
}

func TestBackupAndRestoreRoundTripThroughTheRealBinary(t *testing.T) {
	t.Parallel()
	h, s, api := serveWithAdmin(t)
	api.mustAddOpenAI(t, sentinel)
	file := filepath.Join(t.TempDir(), "kman.backup")

	api.mustBackupToFile(t, file)
	raw, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(raw, []byte(sentinel)) {
		t.Error("the backup holds a credential in the clear")
	}
	if !bytes.HasPrefix(raw, []byte("SQLite format 3\x00")) {
		t.Error("the backup is not a SQLite database")
	}
	mode(t, file, 0o600)

	// Something made after the backup, which an online restore must roll back.
	api.mustCreateAdminToken(t, "after-the-backup")

	uiClient, origin := h.uiDashSession(t, s, defaultTestOperatorPassword)
	status, restoreRaw := uiMultipartRestore(t, uiClient, origin, raw)
	if status != http.StatusOK {
		t.Fatalf("POST /ui/api/system/restore = %d: %s", status, restoreRaw)
	}
	var restored admin.RestoreResult
	if err := json.Unmarshal(restoreRaw, &restored); err != nil || !restored.OK {
		t.Fatalf("restore response = %+v (%v): %s", restored, err, restoreRaw)
	}

	stopServer(t, s)
	restarted := h.serve(t)
	api = h.adminClient(t, restarted)
	if got := api.mustGetUpstream(t, "openai"); len(got.Credentials) != 1 || got.Credentials[0].Last4 != "WXYZ" {
		t.Errorf("after the restore, GetUpstream(openai) = %+v", got)
	}
	tokens, err := api.ListAdminTokens(t.Context())
	if err != nil {
		t.Fatalf("ListAdminTokens: %v", err)
	}
	if slices.ContainsFunc(tokens.Tokens, func(tok admin.AdminToken) bool { return tok.Name == "after-the-backup" }) {
		t.Errorf("the token made after the backup survived the restore: %+v", tokens.Tokens)
	}
	audit := api.mustListAudit(t, admin.AuditQuery{})
	if !slices.ContainsFunc(audit.Entries, func(e admin.AuditEntry) bool {
		return e.Actor == "operator" && e.Action == "data.restore"
	}) {
		t.Errorf("audit lacks data.restore: %+v", audit.Entries)
	}
}

func TestRestoreWithTheWrongMasterKeyChangesNothing(t *testing.T) {
	t.Parallel()
	h, s, api := serveWithAdmin(t)
	api.mustAddOpenAI(t, sentinel)
	file := filepath.Join(t.TempDir(), "kman.backup")
	api.mustBackupToFile(t, file)
	raw, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}

	// Rekey after the backup: the backup needs the key from before it.
	uiClient, origin := h.uiDashSession(t, s, defaultTestOperatorPassword)
	if status, body := uiJSONPost(t, uiClient, origin, "/ui/api/system/rekey", "{}"); status != http.StatusOK {
		t.Fatalf("POST /ui/api/system/rekey = %d: %s", status, body)
	}
	status, restoreRaw := uiMultipartRestore(t, uiClient, origin, raw)
	if status == http.StatusOK || !strings.Contains(string(restoreRaw), "does not open this backup") {
		t.Fatalf("restore with the new key = %d: %s", status, restoreRaw)
	}
	if got := api.mustGetUpstream(t, "openai"); len(got.Credentials) != 1 {
		t.Errorf("after the refusal, GetUpstream(openai) = %+v", got)
	}
}

func TestPruneThroughTheRealBinaryIsAudited(t *testing.T) {
	t.Parallel()
	_, _, api := serveWithAdmin(t)
	before := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	res := api.mustPrune(t, admin.PruneRequest{Before: before})
	if res.Events != 0 || res.HourlyUsage != 0 || res.DeliveredAlerts != 0 || res.AuditEntries != 0 {
		t.Errorf("prune = %+v, want all zeros", res)
	}
	api.mustPrune(t, admin.PruneRequest{Before: before, AuditLog: true})
	audit := api.mustListAudit(t, admin.AuditQuery{})
	prunes := 0
	for _, e := range audit.Entries {
		if e.Action == "data.prune" {
			prunes++
		}
	}
	if prunes != 2 {
		t.Errorf("audit should hold both prunes, and they are kept: %+v", audit.Entries)
	}
	_, err := api.Prune(t.Context(), admin.PruneRequest{Before: time.Date(2999, 1, 1, 0, 0, 0, 0, time.UTC)})
	var ae *admin.Error
	if !errors.As(err, &ae) || ae.Code != admin.CodeInvalid || !strings.Contains(ae.Message, "future") {
		t.Errorf("a prune to the future: err = %v, want invalid future", err)
	}
}

// proxyRecorder is a listener standing in for the operator's HTTPS proxy: what
// kman reaches for through HTTPS_PROXY arrives here, as the CONNECT line naming
// where it was going, and goes no further. Nothing leaves the machine.
type proxyRecorder struct {
	addr string
	mu   sync.Mutex
	got  []string
}

func newProxyRecorder(t *testing.T) *proxyRecorder {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	p := &proxyRecorder{addr: l.Addr().String()}
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				c.SetReadDeadline(time.Now().Add(5 * time.Second))
				line, _ := bufio.NewReader(c).ReadString('\n')
				p.mu.Lock()
				p.got = append(p.got, strings.TrimSpace(line))
				p.mu.Unlock()
				c.Write([]byte("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"))
			}()
		}
	}()
	return p
}

func (p *proxyRecorder) calls() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string(nil), p.got...)
}

func (p *proxyRecorder) env() []string {
	u := "http://" + p.addr
	return []string{"HTTPS_PROXY=" + u, "HTTP_PROXY=" + u, "ALL_PROXY=" + u, "https_proxy=" + u, "http_proxy=" + u, "NO_PROXY="}
}

// Nothing in kman contacts GitHub unless the operator runs version --check or
// turns update_check on (ADR 0008).
func TestNothingContactsGitHubUnlessTheOperatorRunsTheCheckOrOptsIn(t *testing.T) {
	t.Parallel()
	p := newProxyRecorder(t)
	h := installed(t).with(p.env()...)
	s := h.serve(t)
	api := h.adminClient(t, s)
	file := filepath.Join(t.TempDir(), "kman.backup")
	h.mustRun(t, "version")
	h.with("KMAN_ADMIN_URL=http://" + s.admin).mustRun(t)
	api.mustBackupToFile(t, file)
	api.mustPrune(t, admin.PruneRequest{Before: time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)})
	api.mustListAudit(t, admin.AuditQuery{})
	time.Sleep(300 * time.Millisecond)
	if got := p.calls(); len(got) != 0 {
		t.Fatalf("kman reached out without being asked: %v", got)
	}

	// The operator runs the check: that, and only that, asks GitHub.
	_, stderr, code := h.run(t, "version", "--check")
	if code != 1 {
		t.Errorf("version --check through a proxy that refuses exited %d, want 1: %s", code, stderr)
	}
	got := p.calls()
	if len(got) != 1 || !strings.HasPrefix(got[0], "CONNECT api.github.com:443") {
		t.Errorf("version --check reached %v, want exactly api.github.com:443", got)
	}
}

func TestUpdateCheckTrueMakesServeAskGitHubAtStartupAndNothingElse(t *testing.T) {
	t.Parallel()
	p := newProxyRecorder(t)
	h := installed(t).with(p.env()...)
	h.appendConfig(t, "update_check: true\n")
	s := h.serve(t)
	api := h.adminClient(t, s)
	deadline := time.Now().Add(10 * time.Second)
	for len(p.calls()) == 0 && time.Now().Before(deadline) {
		time.Sleep(50 * time.Millisecond)
	}
	got := p.calls()
	if len(got) != 1 || !strings.HasPrefix(got[0], "CONNECT api.github.com:443") {
		t.Fatalf("with update_check on, serve reached %v, want api.github.com:443 once", got)
	}
	if st, err := api.UpdateStatus(t.Context()); err != nil || !st.Enabled {
		t.Errorf("UpdateStatus = %+v, %v", st, err)
	}
	// The failed check does not stop kman: the launcher still opens the dashboard URL.
	if out, _ := h.with("KMAN_ADMIN_URL=http://" + s.admin).mustRun(t); !strings.Contains(out, "kman.localhost") || !strings.Contains(out, "/ui/") {
		t.Errorf("plain kman after a failed update check:\n%s", out)
	}
}
