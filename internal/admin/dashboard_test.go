package admin

import (
	"crypto/sha256"
	"encoding/base64"
	"regexp"
	"testing"
)

var canonicalDashboardSecret = regexp.MustCompile(`^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$`)

func fuzzDashboardSecret(f *testing.F) {
	f.Helper()
	for _, value := range []string{"", "bad", base64.RawURLEncoding.EncodeToString(make([]byte, 32)), "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n"} {
		f.Add(value)
	}
	f.Fuzz(func(t *testing.T, value string) {
		id, valid := dashboardSecretHash(value)
		if valid != canonicalDashboardSecret.MatchString(value) {
			t.Fatalf("incorrect validity for %q: %v", value, valid)
		}
		if valid {
			raw, _ := base64.RawURLEncoding.DecodeString(value)
			if id != sha256.Sum256(raw) {
				t.Error("incorrect credential hash")
			}
		}
	})
}

func FuzzLoginToken(f *testing.F)    { fuzzDashboardSecret(f) }
func FuzzSessionCookie(f *testing.F) { fuzzDashboardSecret(f) }
