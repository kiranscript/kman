package golden

import (
	"bytes"
	"encoding/hex"
	"errors"
	"hash/crc32"
	"math/big"
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/token"
)

// The secrets of the example tokens: patterns, so that nobody takes one for a key.
var (
	counting = func() (b [32]byte) {
		for i := range b {
			b[i] = byte(i)
		}
		return b
	}()
	zeros [32]byte
	ones  = [32]byte(bytes.Repeat([]byte{0xff}, 32))
	words = [32]byte([]byte("kman-example-not-a-real-secret!!"))
)

func mintVirtual(t *testing.T, id string, secret [32]byte) string {
	t.Helper()
	m, err := token.MintVirtualKeyFrom(token.KeyID(id), bytes.NewReader(secret[:]))
	if err != nil {
		t.Fatal(err)
	}
	return m.Reveal()
}

func mintAdmin(t *testing.T, secret [32]byte) string {
	t.Helper()
	m, err := token.MintAdminTokenFrom(bytes.NewReader(secret[:]))
	if err != nil {
		t.Fatal(err)
	}
	return m.Reveal()
}

// base62 writes n in at least width base62 digits, in the order of the format.
func base62(n *big.Int, width int) string {
	const digits = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
	var out []byte
	rest, base, digit := new(big.Int).Set(n), big.NewInt(62), new(big.Int)
	for rest.Sign() > 0 || len(out) < width {
		rest.DivMod(rest, base, digit)
		out = append([]byte{digits[digit.Int64()]}, out...)
	}
	return string(out)
}

// checksummed is body with its checksum, plus extra added to the checksum's value.
func checksummed(body string, extra int64) string {
	sum := big.NewInt(int64(crc32.ChecksumIEEE([]byte(body))) + extra)
	return body + base62(sum, 6)
}

// childOf is the child key with the id and secret. The token package mints one
// only from a random secret, so this writes the format, and Parse checks it.
func childOf(t *testing.T, id string, secret [32]byte) string {
	t.Helper()
	s := checksummed("ek_kmn_"+id+"_"+base62(new(big.Int).SetBytes(secret[:]), 43), 0)
	if got, err := token.Parse(s); err != nil || got.Kind != token.ChildKey {
		t.Fatalf("the child key does not parse: %v, %v", got.Kind, err)
	}
	return s
}

func tokens(t *testing.T) []section {
	type mintCase struct {
		Name string `json:"name"`
		Kind string `json:"kind"`
		ID   string `json:"id"`
		Bits string `json:"bits"`
		Want any    `json:"want"`
	}
	type parsed struct {
		Kind   string `json:"kind"`
		ID     string `json:"id,omitzero"`
		SHA256 string `json:"sha256"`
	}
	type parseCase struct {
		Name string `json:"name"`
		Text text   `json:"text"`
		Want any    `json:"want"`
	}
	type shapedCase struct {
		Text text `json:"text"`
		Want bool `json:"want"`
	}
	type scanCase struct {
		Name string `json:"name"`
		Text text   `json:"text"`
		Want []text `json:"want"`
	}
	type idCase struct {
		Name  string `json:"name"`
		Bytes string `json:"bytes"`
		Want  string `json:"want"`
	}

	var mints []any
	for _, c := range []struct {
		name, id string
		secret   [32]byte
	}{
		{"counting bytes", "Ab3dE6gH", counting}, {"all zero", "00000000", zeros}, {"all ones", "zzzzzzzz", ones}, {"words", "EXAMPLE0", words},
	} {
		bits := hex.EncodeToString(c.secret[:])
		mints = append(mints,
			mintCase{c.name, "virtual key", c.id, bits, str(mintVirtual(t, c.id, c.secret))},
			mintCase{c.name, "child key", c.id, bits, str(childOf(t, c.id, c.secret))},
			mintCase{c.name, "admin token", "", bits, str(mintAdmin(t, c.secret))})
	}
	for _, id := range []string{"", "Ab3dE6g", "Ab3dE6gH0", "Ab3dE6g_", "Ab3dE6g!"} {
		_, err := token.MintVirtualKeyFrom(token.KeyID(id), bytes.NewReader(zeros[:]))
		if err == nil {
			t.Fatalf("a key id of %q was minted", id)
		}
		mints = append(mints, mintCase{"a bad key id", "virtual key", id, hex.EncodeToString(zeros[:]), refused(err)})
		if _, err = token.MintChildKey(token.KeyID(id)); err == nil {
			t.Fatalf("a key id of %q was minted", id)
		}
		mints = append(mints, mintCase{"a bad key id", "child key", id, hex.EncodeToString(zeros[:]), refused(err)})
	}

	vk, ck, at := mintVirtual(t, "Ab3dE6gH", counting), childOf(t, "Ab3dE6gH", counting), mintAdmin(t, counting)
	var parses []any
	for _, c := range []struct{ name, in string }{
		{"a virtual key", vk}, {"a child key", ck}, {"an admin token", at},
		{"a zero secret", mintVirtual(t, "00000000", zeros)}, {"an admin token of zeros", mintAdmin(t, zeros)}, {"the largest secret", mintAdmin(t, ones)}, {"a secret of words", mintVirtual(t, "EXAMPLE0", words)},
		{"empty", ""},
		{"unknown prefix", "sk-proj-" + vk[4:]},
		{"truncated", vk[:len(vk)-1]},
		{"one character too many", vk + "0"},
		{"short key id", "kmn_Ab3dE6g_" + vk[13:] + "0"},
		{"non-base62 in the secret", at[:10] + "-" + at[11:]},
		{"non-base62 in the key id", "kmn_Ab3dE6g!" + vk[12:]},
		{"non-base62 in the checksum", vk[:len(vk)-1] + "-"},
		{"keman key without checksum", vk[:len(vk)-6]},
		{"mistyped secret", vk[:20] + "x" + vk[21:]},
		{"mistyped key id", "kmn_" + "Ab3dE6gh" + vk[12:]},
		{"mistyped checksum", at[:len(at)-1] + "B"},
		{"ek_ added to a virtual key", "ek_" + vk},
		{"child key without ek_", ck[len("ek_"):]},
		{"virtual key as an admin token", "kma_" + vk[len("kmn_Ab3dE6gH_"):]},
		{"admin token as a virtual key", "kmn_zzzzzzzz_" + at[4:]},
		{"cut in the secret", vk[:30]},
		{"only a virtual key's prefix", "kmn_"}, {"only a child key's prefix", "ek_kmn_"}, {"only an admin token's prefix", "kma_"}, {"no secret", vk[:13]},
		{"a prefix in capitals", "KMN_" + vk[4:]},
		{"a space before", " " + vk}, {"a newline after", vk + "\n"},
		{"a letter outside ASCII", vk[:20] + "é" + vk[22:]},
		{"bytes that are not UTF-8", vk[:20] + "\xff" + vk[21:]},
		{"a separator that is not _", vk[:12] + "0" + vk[13:]},
		// The checksum is compared as a number that can pass 32 bits, and must not wrap.
		{"a checksum past 32 bits that wraps to the right one", checksummed(vk[:len(vk)-6], 1<<32)},
		{"the largest checksum", vk[:len(vk)-6] + "zzzzzz"},
		// Parse reads the secret as text, so it takes one no 256 bits encode to.
		{"a secret past 256 bits with a good checksum", checksummed("kma_"+strings.Repeat("z", 43), 0)},
	} {
		pc := parseCase{Name: c.name, Text: str(c.in)}
		got, err := token.Parse(c.in)
		switch {
		case errors.Is(err, token.ErrMalformed), errors.Is(err, token.ErrChecksum):
			pc.Want = refused(err)
		case err != nil:
			t.Fatal(err)
		default:
			pc.Want = parsed{got.Kind.String(), string(got.ID), hex.EncodeToString(got.Hash[:])}
		}
		parses = append(parses, pc)
	}

	var shaped []any
	for _, s := range []string{vk, ck, "kmn_", "ek_kmn_x", at, "ek_other", "sk-proj-abc", "", " " + vk, "KMN_x", "ek_", "kmn"} {
		shaped = append(shaped, shapedCase{str(s), token.IsKeyShaped(s)})
	}

	var scans []any
	for _, c := range []struct{ name, in string }{
		{"a virtual key alone", vk}, {"a child key alone", ck}, {"an admin token alone", at},
		{"an environment file", "OPENAI_API_KEY=" + vk + "\n"}, {"a child key in an environment file", "OPENAI_API_KEY=" + ck + "\n"},
		{"an admin token in an environment file", "KMAN_TOKEN=" + at + "\n"},
		{"JSON", `{"apiKey": "` + vk + `"}`}, {"quotes", "export KMAN_KEY='" + ck + "'"},
		{"both kinds", "a " + ck + " b " + vk},
		{"a word before", "x" + vk}, {"a word after", vk + "x"}, {"an underscore before", "_" + vk}, {"a letter outside ASCII before", "é" + vk},
		{"a bad checksum still matches", vk[:len(vk)-1] + "0"},
		{"two on a line, and one on the next", vk + "," + vk + "\n" + ck}, {"none", "nothing here"},
	} {
		want := []text{}
		for _, m := range token.Scanner.FindAllString(c.in, -1) {
			want = append(want, str(m))
		}
		scans = append(scans, scanCase{c.name, str(c.in), want})
	}

	var ids []any
	for _, c := range []struct {
		name string
		in   []byte
	}{
		{"counting bytes", append(append([]byte{}, counting[:]...), counting[:]...)},
		{"248 and over are passed over", append(bytes.Repeat([]byte{248, 255, 247, 0, 61, 62}, 10), 1, 2, 3, 4)},
	} {
		id, err := token.NewKeyIDFrom(bytes.NewReader(c.in))
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, idCase{c.name, hex.EncodeToString(c.in), string(id)})
	}

	return []section{{"scan_pattern", []any{token.ScanPattern}}, {"mint", mints}, {"parse", parses}, {"key_shaped", shaped}, {"scan", scans}, {"key_ids", ids}}
}
