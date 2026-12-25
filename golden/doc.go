// Package golden records what the Go code answers for the calculations with too
// many cases to test through a running kman: tokens, policy decisions, prices,
// usage reading, charges, the calling client and detection. Each case holds its
// input and Go's exact output, in data/<topic>.json, so the TypeScript versions
// can be held to the same answers (#297, #304). README.md documents the files.
//
// The package has only tests. They compute every answer again and fail when it
// differs from the recorded one; -update rewrites the files.
package golden
