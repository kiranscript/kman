// The errors kman answers with itself: the table of SPEC §6.
export type Code =
  | "invalid_key"
  | "key_expired"
  | "key_revoked"
  | "key_disabled"
  | "path_not_allowed"
  | "model_not_allowed"
  | "address_not_allowed"
  | "unmetered_request"
  | "unknown_model_price"
  | "spend_cap_reached"
  | "request_too_large"
  | "rate_limited"
  | "upstream_unavailable"
  | "store_unavailable";

// Why a stage stopped a request, before any of an answer was written. A message replaces the code's usual one, and
// repeats nothing from the request.
export type Refusal = { code: Code; message?: string; retryAfterMs?: number };

// For each code its status, the error's type, which SDKs branch on, and its usual message.
const meanings: Record<Code, readonly [status: number, type: string, message: string]> = {
  invalid_key: [401, "authentication_error", "This is not a valid kman virtual key."],
  key_expired: [401, "authentication_error", "This virtual key has expired."],
  key_revoked: [401, "authentication_error", "This virtual key has been revoked."],
  key_disabled: [403, "permission_error", "This virtual key is disabled."],
  path_not_allowed: [403, "permission_error", "This virtual key may not use this method and path."],
  model_not_allowed: [403, "permission_error", "This virtual key may not use this model."],
  address_not_allowed: [403, "permission_error", "This virtual key may not be used from this address."],
  unmetered_request: [403, "permission_error", "This virtual key may send only requests kman can meter."],
  unknown_model_price: [403, "permission_error", "kman has no price for this model."],
  spend_cap_reached: [403, "permission_error", "This request would take the virtual key over its spend cap."],
  request_too_large: [413, "invalid_request_error", "The request body is over kman's limit."],
  rate_limited: [429, "rate_limit_error", "This virtual key is over its rate limit."],
  upstream_unavailable: [502, "api_error", "kman could not get an answer from the upstream."],
  store_unavailable: [503, "api_error", "kman cannot record spend for this key right now."],
};

export const statusOf = (code: Code): number => meanings[code][0];

// The body of a code's error, in the shape of OpenAI's, which every SDK kman fronts can read.
export function errorBody(code: Code, message?: string): Buffer {
  const [, type, usual] = meanings[code];
  return Buffer.from(`${JSON.stringify({ error: { message: message ?? usual, type, param: null, code } })}\n`);
}
