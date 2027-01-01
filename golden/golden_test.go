package golden

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/kiranscript/kman/internal/token"
)

var update = flag.Bool("update", false, "rewrite the recorded results in golden/data from what the Go code answers now")

// pinnedTable is the price table the prices are recorded against: a copy, so that
// a price refresh changes no recorded result.
const pinnedTable = "price-table.json"

// topics are the recorded files, each by the function that computes it.
var topics = map[string]func(*testing.T) []section{
	"tokens.json":       tokens,
	"policy.json":       policies,
	"geoip.json":        geoips,
	"pricing.json":      prices,
	"pricing-rows.json": priceRows,
	"usage.json":        usages,
	"charges.json":      charges,
	"clients.json":      clients,
	"detections.json":   detections,
}

// section is one named list of cases in a file.
type section struct {
	name  string
	cases []any
}

func TestGoStillGivesTheRecordedResults(t *testing.T) {
	for file, compute := range topics {
		t.Run(file, func(t *testing.T) {
			got := encode(t, compute(t))
			path := filepath.Join("data", file)
			if *update {
				if err := os.WriteFile(path, got, 0o644); err != nil {
					t.Fatal(err)
				}
				return
			}
			want, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(got, want) {
				t.Errorf("Go no longer gives the results recorded in golden/data/%s.\n%s\nIf the change is meant, rerun with -update and make the TypeScript code match.", file, firstDifferences(got, want))
			}
		})
	}
}

func TestEveryDataFileIsCheckedOrPinned(t *testing.T) {
	entries, err := os.ReadDir("data")
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if _, ok := topics[e.Name()]; !ok && e.Name() != pinnedTable {
			t.Errorf("golden/data/%s is recorded by no topic, so nothing checks it", e.Name())
		}
	}
}

// keyShaped is any kman token, or the start of a well-known provider key, written
// out whole. The files split them (see text), so that no secret scanner reports one.
var keyShaped = regexp.MustCompile(token.ScanPattern + `|\bkma_[0-9A-Za-z]{49}\b|\bsk-[0-9A-Za-z_-]{16,}`)

func TestTheDataHoldsNothingThatLooksLikeAKey(t *testing.T) {
	files, err := filepath.Glob("data/*")
	if err != nil || len(files) == 0 {
		t.Fatalf("no data: %v", err)
	}
	for _, file := range files {
		raw, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		if found := keyShaped.Find(raw); found != nil {
			t.Errorf("%s holds %q", file, found)
		}
	}
}

// firstDifferences shows the first few lines that differ. A file has one case on
// a line, so these are the cases.
func firstDifferences(got, want []byte) string {
	g, w := strings.Split(string(got), "\n"), strings.Split(string(want), "\n")
	var out strings.Builder
	shown := 0
	for i := 0; i < max(len(g), len(w)) && shown < 5; i++ {
		a, b := "(no line)", "(no line)"
		if i < len(g) {
			a = g[i]
		}
		if i < len(w) {
			b = w[i]
		}
		if a != b {
			shown++
			out.WriteString("line " + strconv.Itoa(i+1) + "\n  now      " + cut(a) + "\n  recorded " + cut(b) + "\n")
		}
	}
	return out.String()
}

func cut(s string) string {
	if len(s) > 1200 {
		return s[:1200] + "…"
	}
	return s
}

// encode writes sections as a JSON object with one case on a line, so that a diff
// shows the cases that changed.
func encode(t *testing.T, sections []section) []byte {
	t.Helper()
	var buf bytes.Buffer
	buf.WriteString("{")
	for i, s := range sections {
		if i > 0 {
			buf.WriteString(",")
		}
		buf.WriteString("\n" + strconv.Quote(s.name) + ": [")
		for j, c := range s.cases {
			if j > 0 {
				buf.WriteString(",")
			}
			line, err := plainJSON(c)
			if err != nil {
				t.Fatalf("%s case %d: %v", s.name, j, err)
			}
			buf.WriteString("\n")
			buf.Write(line)
		}
		buf.WriteString("\n]")
	}
	buf.WriteString("\n}\n")
	if !json.Valid(buf.Bytes()) {
		t.Fatal("the recorded file would not be JSON")
	}
	return buf.Bytes()
}

// plainJSON is json.Marshal without its escaping of <, > and &.
func plainJSON(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

// num is an integer that may pass 2^53, written as a decimal string.
type num int64

func (n num) MarshalJSON() ([]byte, error) {
	return []byte(`"` + strconv.FormatInt(int64(n), 10) + `"`), nil
}

// text is a string of bytes in the form README.md calls Text: a JSON string, or
// where that can't hold it, or would be long or look like a key, another form.
type text struct {
	s    string
	form any // how it is written, when not by s alone
}

func str(s string) text { return text{s: s} }

// rep is s, n times over.
func rep(s string, n int) text {
	return text{strings.Repeat(s, n), map[string]any{"repeat": s, "times": n}}
}

// cat is its parts, one after another: strings and texts.
func cat(parts ...any) text {
	var s strings.Builder
	forms := []any{}
	for _, p := range parts {
		t, ok := p.(text)
		if !ok {
			t = str(p.(string))
		}
		s.WriteString(t.s)
		forms = append(forms, t)
	}
	return text{s.String(), forms}
}

func (t text) IsZero() bool { return t.s == "" }

func (t text) MarshalJSON() ([]byte, error) {
	if t.form != nil {
		return plainJSON(t.form)
	}
	if !utf8.ValidString(t.s) {
		return plainJSON(map[string]string{"base64": base64.StdEncoding.EncodeToString([]byte(t.s))})
	}
	if parts := splitKeys(t.s); len(parts) > 1 {
		return plainJSON(parts)
	}
	return plainJSON(t.s)
}

var (
	keyPrefix = regexp.MustCompile(`(?i)(kmn_|kma_|sk-(ant-|proj-)?)`)
	tokenRun  = regexp.MustCompile(`[0-9A-Za-z]{20,}`)
)

// splitKeys cuts s after each key prefix and inside each long token that follows
// one, and returns s whole when it has none.
func splitKeys(s string) []string {
	var cuts []int
	for _, m := range keyPrefix.FindAllStringIndex(s, -1) {
		cuts = append(cuts, m[1])
	}
	if len(cuts) == 0 {
		return []string{s}
	}
	for _, m := range tokenRun.FindAllStringIndex(s, -1) {
		for i := m[0] + 12; i < m[1]; i += 12 {
			cuts = append(cuts, i)
		}
	}
	slices.Sort(cuts)
	var out []string
	from := 0
	for _, c := range cuts {
		if c > from {
			out = append(out, s[from:c])
			from = c
		}
	}
	if from < len(s) {
		out = append(out, s[from:])
	}
	return out
}

// refusal is the output of a case whose input is refused.
type refusal struct {
	Error text `json:"error"`
	// Decoder says the text is encoding/json's own, which describes Go's types and
	// reading, and not one kman wrote.
	Decoder bool `json:"go_json_error,omitzero"`
}

func refused(err error) refusal {
	return refusal{Error: str(err.Error()), Decoder: fromDecoder(err)}
}

func fromDecoder(err error) bool {
	for ; err != nil; err = errors.Unwrap(err) {
		var syntax *json.SyntaxError
		var kind *json.UnmarshalTypeError
		if errors.As(err, &syntax) || errors.As(err, &kind) || errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, io.EOF) || strings.HasPrefix(err.Error(), "json: ") {
			return true
		}
	}
	return false
}
