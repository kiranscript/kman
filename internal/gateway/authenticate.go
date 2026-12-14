package gateway

import (
	"encoding/base64"
	"net/http"
	"strings"
	"time"

	"github.com/kiranscript/kman/internal/registry"
	"github.com/kiranscript/kman/internal/token"
)

// authenticate finds the request's key. A token's checksum is checked before
// anything looks it up, and a key's state is told only to who holds its secret.
// Whether a key id exists, and whether a secret was rotated out, is told to
// nobody: only the event knows.
func (g *Gateway) authenticate(x *exchange) *refusal {
	presented := presentedKey(x.r.Header)
	tok, err := token.Parse(presented)
	if err != nil || tok.Kind != token.VirtualKey {
		return &refusal{code: codeInvalidKey, message: noKmanKey(x.r.Header, presented)}
	}
	route, ok := g.opts.Routes.Lookup(string(tok.ID))
	if !ok {
		return &refusal{code: codeInvalidKey}
	}
	now := g.opts.Now()
	if !secretWorks(route.Key.Secrets, tok.Hash, now) {
		attribute(x, route.Key, tok.Hash, now)
		return &refusal{code: codeInvalidKey} // the same answer as for no such key
	}
	x.keyID = route.Key.ID // the secret is right, so the key is the one to name
	switch {
	case route.Key.Status == registry.KeyRevoked:
		return &refusal{code: codeKeyRevoked}
	case route.Key.Status == registry.KeyDisabled:
		x.priority = true
		return &refusal{code: codeKeyDisabled}
	case route.Key.Status != registry.KeyActive:
		return &refusal{code: codeInvalidKey} // fail closed on a status this kman doesn't know
	case !route.Key.ExpiresAt.IsZero() && !now.Before(route.Key.ExpiresAt):
		return &refusal{code: codeKeyExpired}
	case route.Key.CredentialID == "":
		x.priority, x.canary = true, true     // a canary: a key with no credential on purpose
		return &refusal{code: codeInvalidKey} // a canary forwards nothing, and looks like any other bad key
	case route.Credential == nil || route.Upstream == nil:
		return &refusal{code: codeInvalidKey} // its credential or upstream is gone: nothing to forward to, but no canary
	}
	x.route = route
	return nil
}

// credentialHeaders are where SDKs put an API key: the presets' headers, and
// the other common names.
var credentialHeaders = [...]string{"Authorization", "X-Api-Key", "Api-Key", "X-Goog-Api-Key", "Xi-Api-Key", "X-Postmark-Server-Token"}

// noKmanKey is what to say of a request that carries no kman key at all: none was
// sent, or something else was, such as the provider's own key. It is empty, for
// the usual message, when anything sent looks like a kman key, however wrong.
// It reads only the request, so it tells nothing of which keys kman has.
func noKmanKey(h http.Header, presented string) string {
	if token.IsKeyShaped(presented) {
		return ""
	}
	sent := false
	for _, name := range credentialHeaders {
		v := strings.TrimSpace(h.Get(name))
		switch {
		case strings.Contains(v, "kmn_"):
			return "" // a key in quotes, or behind a second "Bearer"
		case v == "", strings.EqualFold(v, "bearer"), strings.EqualFold(v, "token"):
			// nothing, or the scheme an app sends when its key is empty
		default:
			sent = true
		}
	}
	if !sent {
		return msgNoKeySent
	}
	return msgNotAKmanKey
}

// The two fixed messages of noKmanKey. They are constants so that the answer to
// a wrong key is encoded once (fixedBodies).
const (
	msgNoKeySent   = "No key was sent. Create a virtual key in the dashboard or via /admin/v1/keys and send its kmn_ secret as a Bearer token."
	msgNotAKmanKey = "This is not a kman key. kman takes a kmn_ virtual key created in the dashboard or via /admin/v1/keys, not the upstream credential."
)

// attribute records a refused secret against the key whose id it came with. The
// id proves nothing, so the request is marked unproven, and nothing about the
// answer changes. A canary is left out: its events say it was used, which takes
// its secret.
func attribute(x *exchange, k *registry.Key, hash token.Hash, now time.Time) {
	if k.CredentialID == "" {
		return
	}
	x.keyID, x.unproven = k.ID, true
	x.rotatedAt = rotatedOut(k.Retired, hash, now)
}

// rotatedOut is when the secret of this hash was replaced, if it is one the key
// has retired, and else zero. Like secretWorks it looks at every secret.
func rotatedOut(retired []registry.RetiredSecret, hash token.Hash, now time.Time) time.Time {
	var at time.Time
	for i := range retired {
		s := &retired[i]
		if s.Hash.Equal(hash) && !now.Before(s.From) && now.Before(s.Until) {
			at = s.ReplacedAt
		}
	}
	return at
}

// secretWorks reports whether hash is a secret of the key, still in its
// validity. It compares in constant time and looks at every secret, so timing
// tells nothing about which one matched.
func secretWorks(secrets []registry.KeySecret, hash token.Hash, now time.Time) bool {
	found := false
	for i := range secrets {
		s := &secrets[i]
		if s.Hash.Equal(hash) && (s.ValidUntil.IsZero() || now.Before(s.ValidUntil)) {
			found = true
		}
	}
	return found
}

// looksLikeKey reports whether a header value holds a key, alone or as a bearer
// token. It is how the key is found in a provider's own header, and how it is
// kept from going any further.
func looksLikeKey(v string) bool {
	v = withoutBearer(v)
	return token.IsKeyShaped(v)
}

func withoutBearer(v string) string {
	v = strings.TrimSpace(v)
	if len(v) >= 7 && strings.EqualFold(v[:7], "bearer ") {
		return strings.TrimSpace(v[7:])
	}
	return v
}

// presentedKey finds the virtual key where an app's SDK puts it: in
// Authorization as Bearer, GitHub's token scheme, bare, or Basic with the key as
// the username or the password; in x-api-key; or, for SDKs that send their key in
// a provider's header such as X-Postmark-Server-Token, in any header by its
// prefix. With several, the first in that order wins, and any ties go to the
// lowest header name, so the answer never depends on map order.
func presentedKey(h http.Header) string {
	authorization := fromAuthorization(h.Get("Authorization"))
	if looksLikeKey(authorization) {
		return authorization
	}
	if v := withoutBearer(h.Get("X-Api-Key")); looksLikeKey(v) {
		return v
	}
	lowest, found := "", ""
	for name, values := range h {
		if len(values) > 0 && looksLikeKey(values[0]) && (found == "" || name < lowest) {
			lowest, found = name, withoutBearer(values[0])
		}
	}
	if found != "" {
		return found
	}
	return authorization // whatever it is, for token.Parse to refuse
}

func fromAuthorization(v string) string {
	v = strings.TrimSpace(v)
	scheme, rest, ok := strings.Cut(v, " ")
	if !ok {
		return v
	}
	rest = strings.TrimSpace(rest)
	switch {
	case strings.EqualFold(scheme, "bearer"), strings.EqualFold(scheme, "token"):
		return rest
	case strings.EqualFold(scheme, "basic"):
		raw, err := base64.StdEncoding.DecodeString(rest)
		if err != nil {
			return ""
		}
		user, password, _ := strings.Cut(string(raw), ":")
		if looksLikeKey(password) {
			return password
		}
		return user
	}
	return v
}
