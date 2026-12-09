package gateway

import (
	"bytes"
	"encoding/json"
	"net/http"
)

// code is an error code of SPEC §6. An app sees it in the error's code field
// and in the X-Kman-Error header.
type code string

const (
	codeInvalidKey          code = "invalid_key"
	codeKeyExpired          code = "key_expired"
	codeKeyRevoked          code = "key_revoked"
	codeKeyDisabled         code = "key_disabled"
	codePathNotAllowed      code = "path_not_allowed"
	codeModelNotAllowed     code = "model_not_allowed"
	codeAddressNotAllowed   code = "address_not_allowed"
	codeUnmeteredRequest    code = "unmetered_request"
	codeUnknownModelPrice   code = "unknown_model_price"
	codeSpendCapReached     code = "spend_cap_reached"
	codeRequestTooLarge     code = "request_too_large"
	codeRateLimited         code = "rate_limited"
	codeUpstreamUnavailable code = "upstream_unavailable"
	codeStoreUnavailable    code = "store_unavailable"
)

// meaning is what a code tells an app. A stage with more to say passes its own
// message.
type meaning struct {
	status  int
	kind    string // the error's type field, which SDKs branch on
	message string
}

const (
	kindAuthentication = "authentication_error"
	kindPermission     = "permission_error"
	kindInvalidRequest = "invalid_request_error"
	kindRateLimit      = "rate_limit_error"
	kindServer         = "api_error"
)

// meanings is the error table of SPEC §6. A message never repeats anything from
// the request.
var meanings = map[code]meaning{
	codeInvalidKey:          {http.StatusUnauthorized, kindAuthentication, "This is not a valid kman virtual key."},
	codeKeyExpired:          {http.StatusUnauthorized, kindAuthentication, "This virtual key has expired."},
	codeKeyRevoked:          {http.StatusUnauthorized, kindAuthentication, "This virtual key has been revoked."},
	codeKeyDisabled:         {http.StatusForbidden, kindPermission, "This virtual key is disabled."},
	codePathNotAllowed:      {http.StatusForbidden, kindPermission, "This virtual key may not use this method and path."},
	codeModelNotAllowed:     {http.StatusForbidden, kindPermission, "This virtual key may not use this model."},
	codeAddressNotAllowed:   {http.StatusForbidden, kindPermission, "This virtual key may not be used from this address."},
	codeUnmeteredRequest:    {http.StatusForbidden, kindPermission, "This virtual key may send only requests kman can meter."},
	codeUnknownModelPrice:   {http.StatusForbidden, kindPermission, "kman has no price for this model."},
	codeSpendCapReached:     {http.StatusForbidden, kindPermission, "This request would take the virtual key over its spend cap."},
	codeRequestTooLarge:     {http.StatusRequestEntityTooLarge, kindInvalidRequest, "The request body is over kman's limit."},
	codeRateLimited:         {http.StatusTooManyRequests, kindRateLimit, "This virtual key is over its rate limit."},
	codeUpstreamUnavailable: {http.StatusBadGateway, kindServer, "kman could not get an answer from the upstream."},
	codeStoreUnavailable:    {http.StatusServiceUnavailable, kindServer, "kman cannot record spend for this key right now."},
}

// wireError is the OpenAI error shape, which every SDK kman fronts can read.
type wireError struct {
	Error wireErrorBody `json:"error"`
}

type wireErrorBody struct {
	Message string  `json:"message"`
	Type    string  `json:"type"`
	Param   *string `json:"param"`
	Code    code    `json:"code"`
}

// errorKey names a body that never changes: a code with its usual message, or
// with one of the few fixed messages that replace it.
type errorKey struct {
	c       code
	message string
}

// fixedBodies holds the bodies of errorKey, encoded once: the answer to a wrong
// key is the hot path of a flood, and costs nothing to build this way.
var fixedBodies = func() map[errorKey][]byte {
	m := make(map[errorKey][]byte, len(meanings)+3)
	for c := range meanings {
		m[errorKey{c, ""}] = errorBody(c, "")
	}
	m[errorKey{codeInvalidKey, msgNoKeySent}] = errorBody(codeInvalidKey, msgNoKeySent)
	m[errorKey{codeInvalidKey, msgNotAKmanKey}] = errorBody(codeInvalidKey, msgNotAKmanKey)
	m[errorKey{codeRateLimited, msgTooManyInvalid}] = errorBody(codeRateLimited, msgTooManyInvalid)
	return m
}()

// errorBody is the body of c's error. An empty message means c's usual one.
func errorBody(c code, message string) []byte {
	m := meanings[c]
	if message == "" {
		message = m.message
	}
	// The body is not HTML, and a message may hold a command with <placeholders>
	// that someone reads in curl, so <, > and & are not escaped. A message
	// repeats nothing of the request's that holds one (safeModel).
	var body bytes.Buffer
	enc := json.NewEncoder(&body)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(wireError{wireErrorBody{Message: message, Type: m.kind, Code: c}}); err != nil {
		panic(err) // a struct of strings always marshals
	}
	return body.Bytes()
}

// writeError answers with c's error. An empty message means c's usual one.
func writeError(w http.ResponseWriter, c code, message string) {
	m := meanings[c]
	body, ok := fixedBodies[errorKey{c, message}]
	if !ok {
		body = errorBody(c, message)
	}
	h := w.Header()
	h.Set("Content-Type", "application/json")
	h.Set("X-Kman-Error", string(c))
	w.WriteHeader(m.status)
	w.Write(body)
}
