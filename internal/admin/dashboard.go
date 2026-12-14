package admin

import (
	"crypto/sha256"
	"encoding/base64"
	"io"
	"strings"

	"github.com/kiranscript/kman/internal/token"
)

// dashboardCookieLimit bounds how many session cookies a request can try.
const dashboardCookieLimit = 8

func triedCookies(cookies []string) []string {
	return cookies[:min(dashboardCookieLimit, len(cookies))]
}

// dashboardServed says serve has bound a dashboard to sign in to.
func (s *Service) dashboardServed() bool {
	if s.dashboardOrigin == nil {
		return false
	}
	origin, _ := s.dashboardOrigin()
	return origin != ""
}

func (s *Service) dashboardSecret() (string, token.Hash, error) {
	var raw [32]byte
	if _, err := io.ReadFull(s.rand, raw[:]); err != nil {
		return "", token.Hash{}, err
	}
	return base64.RawURLEncoding.EncodeToString(raw[:]), sha256.Sum256(raw[:]), nil
}

func dashboardSecretHash(value string) (token.Hash, bool) {
	if len(value) != 43 || strings.ContainsAny(value, "\r\n") {
		return token.Hash{}, false
	}
	var raw [32]byte
	n, err := base64.RawURLEncoding.Strict().Decode(raw[:], []byte(value))
	if err != nil || n != len(raw) {
		return token.Hash{}, false
	}
	return sha256.Sum256(raw[:]), true
}
