package dashboard

import (
	"context"
	"crypto/sha256"
	"fmt"
	"html"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode"
	"unicode/utf8"
)

func drawn(t *testing.T, s string) string {
	t.Helper()
	var b strings.Builder
	if err := untrusted(s).Render(context.Background(), &b); err != nil {
		t.Fatal(err)
	}
	return b.String()
}

func TestTextSomeoneElseChoseIsShownAsItIs(t *testing.T) {
	const open, shut = `<bdi hx-disable class="untrusted">`, `</bdi>`
	number := func(n string) string {
		return `<span class="hidden-char" title="A character that does not show, written as its number">` + n + `</span>`
	}
	for in, want := range map[string]string{
		"ci-deploy":                        "ci-deploy",
		`<script>"a"&'b'</script>`:         "&lt;script&gt;&#34;a&#34;&amp;&#39;b&#39;&lt;/script&gt;",
		"a\u202eb\u202c":                   "a" + number("⟨U+202E⟩") + "b" + number("⟨U+202C⟩"),
		"\u2066x\u2069\u200f":              number("⟨U+2066⟩") + "x" + number("⟨U+2069⟩") + number("⟨U+200F⟩"),
		"a\r\n\tb\x00\x1b\x7f\u0085":       "a" + number("⟨U+000D⟩") + number("⟨U+000A⟩") + number("⟨U+0009⟩") + "b" + number("⟨U+0000⟩") + number("⟨U+001B⟩") + number("⟨U+007F⟩") + number("⟨U+0085⟩"),
		"pay\u200bment\u2028s\ufeff\u3164": "pay" + number("⟨U+200B⟩") + "ment" + number("⟨U+2028⟩") + "s" + number("⟨U+FEFF⟩") + number("⟨U+3164⟩"),
		"tag\U000E0041":                    "tag" + number("⟨U+E0041⟩"),
		"bad\xffbytes":                     "bad" + number("⟨byte FF⟩") + "bytes",
		"two  spaces, é, 日本 and a � typed": "two  spaces, é, 日本 and a � typed",
	} {
		if got := drawn(t, in); got != open+want+shut {
			t.Errorf("%q is drawn as\n%s\nwant\n%s", in, got, open+want+shut)
		}
	}
}

var tags = regexp.MustCompile(`</?(?:bdi|span)[^>]*>`)

func FuzzUntrustedText(f *testing.F) {
	for _, s := range []string{"", "plain", hostile, "\xc3\x28", "<bdi></bdi>", "⟨U+202E⟩"} {
		f.Add(s)
	}
	f.Fuzz(func(t *testing.T, s string) {
		got := drawn(t, s)
		inside := strings.TrimSuffix(strings.TrimPrefix(got, `<bdi hx-disable class="untrusted">`), `</bdi>`)
		if len(inside)+len(`<bdi hx-disable class="untrusted"></bdi>`) != len(got) {
			t.Fatalf("not wrapped: %q", got)
		}
		for _, r := range inside {
			if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) || r == 0x2028 || r == 0x2029 {
				t.Fatalf("%q lets %U through", s, r)
			}
		}
		if !utf8.ValidString(got) {
			t.Fatalf("%q draws invalid text", s)
		}
		// The only elements are the ones the component writes itself: nothing of
		// the text becomes markup, so it cannot end its isolation.
		if strings.ContainsAny(tags.ReplaceAllString(inside, ""), "<>\"'") {
			t.Fatalf("%q leaves markup: %q", s, inside)
		}
		if strings.Contains(inside, "<bdi") || strings.Contains(inside, "</bdi") {
			t.Fatalf("%q ends or opens an isolation: %q", s, inside)
		}
		if visible(s) == s && html.UnescapeString(inside) != s {
			t.Fatalf("%q is shown as %q", s, html.UnescapeString(inside))
		}
	})
}

func TestACommandIsQuotedForAShell(t *testing.T) {
	for _, tc := range []struct {
		words    []string
		want     string
		copyable bool
	}{
		{[]string{"kman", "dashboard", "--next", "/ui/keys/k1"}, "kman dashboard --next /ui/keys/k1", true},
		{[]string{"kman", "key", "disable", "my key"}, "kman key disable 'my key'", true},
		{[]string{"kman", "x", "a;rm -rf ~", "$(id)", "`id`", "a|b", "*", "~", ""}, "kman x 'a;rm -rf ~' '$(id)' '`id`' 'a|b' '*' '~' ''", true},
		{[]string{"kman", "x", "Bob's"}, `kman x 'Bob'\''s'`, true},
		{[]string{"kman", "x", "a\nkman key revoke b"}, "kman x 'a⟨U+000A⟩kman key revoke b'", false},
		{[]string{"kman", "x", "a\u202eb"}, "kman x 'a⟨U+202E⟩b'", false},
	} {
		line, copyable := commandText(tc.words)
		if line != tc.want || copyable != tc.copyable {
			t.Errorf("%q: %q, copyable %v; want %q, %v", tc.words, line, copyable, tc.want, tc.copyable)
		}
	}
}

func TestRelativeTime(t *testing.T) {
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	for ago, want := range map[time.Duration]string{
		0: "just now", 44 * time.Second: "just now", 45 * time.Second: "1 min ago", 119 * time.Second: "1 min ago",
		59 * time.Minute: "59 min ago", time.Hour: "1 h ago", 47 * time.Hour: "47 h ago", 48 * time.Hour: "2 days ago",
		59 * 24 * time.Hour: "59 days ago", 60 * 24 * time.Hour: "2 Oct 2026", -time.Minute: "in 1 min", -23 * 24 * time.Hour: "in 23 days",
	} {
		if got := relative(now, now.Add(-ago)); got != want {
			t.Errorf("%s before now: %q, want %q", ago, got, want)
		}
	}
}

func TestEveryHintIsATermOfTheGlossary(t *testing.T) {
	raw, err := os.ReadFile("../../GLOSSARY.md")
	if err != nil {
		t.Fatal(err)
	}
	for term := range glossary {
		if !strings.Contains(string(raw), "**"+term+"**:") {
			t.Errorf("GLOSSARY.md defines no %q", term)
		}
	}
}

// tokens are the colours the stylesheet names.
func tokens(t *testing.T) (map[string]string, string) {
	t.Helper()
	raw, err := assets.ReadFile("static/dashboard.css")
	if err != nil {
		t.Fatal(err)
	}
	_, rest, found := strings.Cut(string(raw), ":root {")
	block, rules, closed := strings.Cut(rest, "\n}")
	if !found || !closed {
		t.Fatal("no token block")
	}
	out := map[string]string{}
	for _, m := range regexp.MustCompile(`--([a-z0-9-]+):\s*(#[0-9a-f]{6});`).FindAllStringSubmatch(block, -1) {
		out[m[1]] = m[2]
	}
	return out, rules
}

// contrast is the WCAG contrast ratio of two colours.
func contrast(a, b string) float64 {
	luminance := func(hex string) float64 {
		var parts [3]float64
		for i := range parts {
			v, _ := strconv.ParseUint(hex[1+2*i:3+2*i], 16, 8)
			c := float64(v) / 255
			if c <= 0.04045 {
				parts[i] = c / 12.92
			} else {
				parts[i] = math.Pow((c+0.055)/1.055, 2.4)
			}
		}
		return 0.2126*parts[0] + 0.7152*parts[1] + 0.0722*parts[2]
	}
	l1, l2 := luminance(a), luminance(b)
	return (max(l1, l2) + 0.05) / (min(l1, l2) + 0.05)
}

// Every pair of colours the stylesheet puts together meets WCAG AA: 4.5 for
// text, 3 for the edges and marks that carry meaning.
func TestDesignTokensMeetContrast(t *testing.T) {
	colour, rules := tokens(t)
	check := func(ratio float64, fore string, backs ...string) {
		t.Helper()
		for _, back := range backs {
			if colour[fore] == "" || colour[back] == "" {
				t.Errorf("no colour token %s or %s", fore, back)
			} else if got := contrast(colour[fore], colour[back]); got < ratio {
				t.Errorf("%s on %s: %.2f, want %.1f", fore, back, got, ratio)
			}
		}
	}
	surfaces := []string{"canvas", "surface", "sunken", "hover", "selected"}
	check(4.5, "text", surfaces...)
	check(4.5, "muted", surfaces...)
	check(4.5, "accent", "canvas", "surface", "selected")
	check(4.5, "accent-deep", "surface", "selected", "sunken")
	check(4.5, "on-accent", "accent", "accent-deep", "critical", "good", "text")
	for _, tone := range []string{"critical", "high", "medium", "low", "good", "warn"} {
		check(4.5, tone, "surface", tone+"-soft")
		check(4.5, "text", tone+"-soft")
	}
	check(4.5, "code-text", "code-surface")
	check(4.5, "code-muted", "code-surface")
	check(3, "line-strong", "surface", "canvas")
	check(3, "accent", "sunken", "track")
	check(3, "good", "track")
	check(3, "warn", "track")
	check(3, "critical", "track")
	check(3, "code-focus", "code-surface")
	if named := regexp.MustCompile(`#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(`).FindString(rules); named != "" {
		t.Errorf("a colour outside the tokens: %s", named)
	}
	if !strings.Contains(rules, "@media (prefers-reduced-motion: reduce)") {
		t.Error("motion is not turned off when less is asked for")
	}
}

// Every part and every state the design system promises is in the gallery.
func TestTheGalleryShowsEveryPart(t *testing.T) {
	page, err := galleryText(shellForGate(t))
	if err != nil {
		t.Fatal(err)
	}
	for part, marks := range map[string][]string{
		"rail item with count badge": {`class="rail-item"`, `aria-current="page"`, `class="count"`, "99+", "data-zero"},
		"list row":                   {`class="row"`, `class="row is-unread"`, `aria-current="page"`, `class="row is-new"`, "is-gone", "data-new-pill"},
		"pane header":                {`class="pane-head"`},
		"severity and state badges":  {"badge-severity tone-critical", "badge-severity tone-high", "badge-severity tone-medium", "badge-severity tone-low", "badge-state"},
		"gauge":                      {`role="meter"`, "Within the limit", "Near the limit", "Limit reached", "On course to pass the limit", "No limit set", "gauge-tick"},
		"checklist step":             {"step step-done", "step step-current", "step step-blocked", "step step-ahead"},
		"inline confirm":             {"What this does", "What it does not touch", "Can it be undone?", `method="dialog"`},
		"typed-name confirm":         {`data-confirm-name="ci-deploy"`},
		"show-once secret modal":     {`class="secret-dialog"`, sampleSecret, "data-secret-done"},
		"text someone else chose":    {"hx-disable", "⟨U+202E⟩"},
		"command chip":               {`class="cli"`, "data-copy", "Not copyable"},
		"empty state":                {`class="empty"`},
		"skeleton":                   {"skeleton-list", "skeleton-pane"},
		"error with next step":       {`class="failure"`, "What to do:"},
		"toast":                      {"toast tone-good", "toast tone-info", "toast tone-warn"},
		"relative time":              {"data-relative", "UTC"},
		"glossary hint":              {`class="hint-term"`, "hint-body"},
		"page states":                {`data-notice="unreachable"`, `data-notice="restarted"`, `data-notice="ended"`, `data-notice="off"`, `data-notice="lost"`, "Live updates resumed."},
		"shortcut sheet":             {"gallery-shortcuts"},
	} {
		for _, mark := range marks {
			if !strings.Contains(page, mark) {
				t.Errorf("%s: no %q in the gallery", part, mark)
			}
		}
	}
}

// The gallery is built by tests and served by tests alone.
func TestOnlyATestServesTheGallery(t *testing.T) {
	if slices.ContainsFunc(shellForGate(t).routes, func(rt route) bool { return strings.Contains(rt.path, "gallery") }) {
		t.Error("the dashboard serves a gallery")
	}
}

func TestVendoredAxeChecksum(t *testing.T) {
	raw, err := os.ReadFile("testdata/axe/axe.min.js")
	if err != nil {
		t.Fatal(err)
	}
	// axe-core 4.14.1, as its package on the npm registry holds it.
	if got := fmt.Sprintf("%x", sha256.Sum256(raw)); got != "29348999450cdf2849a8e70b7912fc2da85a849da39c0d0d5394f51d4a9ed95c" {
		t.Errorf("testdata/axe/axe.min.js SHA-256 = %s", got)
	}
}

func TestPageFilesJoinTheStylesheetAndTheScript(t *testing.T) {
	s := shellForGate(t)
	h := s.Wrap(http.NotFoundHandler())
	for name := range staticFiles {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", "http://kman.localhost:8081"+s.static+name, nil))
		if w.Code != 200 {
			t.Errorf("%s: %d", name, w.Code)
		}
	}
}
