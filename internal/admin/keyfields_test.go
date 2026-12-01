package admin_test

import (
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
)

// A form says what is wrong next to each field, by the rules CreateKey itself
// keeps.
func TestCheckKeyRequestSaysWhatIsWrongWithEachField(t *testing.T) {
	if got := admin.CheckKeyRequest(admin.CreateKeyRequest{Name: "my-app", Note: "ours", Tags: []string{"team:ml"}}); len(got) != 0 {
		t.Errorf("a good request: %v", got)
	}
	got := admin.CheckKeyRequest(admin.CreateKeyRequest{Name: "My App", Note: "two\nlines", Tags: []string{"ok", "ok"}})
	want := map[string]string{"name": "use 1 to 63", "note": "control character", "tags": "given twice"}
	if len(got) != len(want) {
		t.Fatalf("problems = %v", got)
	}
	in, _ := withCredential(t)
	for _, p := range got {
		if !strings.Contains(p.Message, want[p.Field]) {
			t.Errorf("%s: %q", p.Field, p.Message)
		}
	}
	if _, err := in.svc.CreateKey(as("owner"), admin.CreateKeyRequest{Name: "My App", Upstream: "openai"}); err == nil || err.Error() != got[0].Message {
		t.Errorf("CreateKey says %v, the check %q", err, got[0].Message)
	}
}
