package dashboard

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/chromedp/chromedp"
)

// TestDashboardAccessibility runs axe-core, which is vendored as test data, on
// the gallery and on every page state, wide and narrow, and fails on any
// violation of WCAG 2.2 AA, or of the rules for landmarks and headings.
func TestDashboardAccessibility(t *testing.T) {
	axe, err := os.ReadFile("testdata/axe/axe.min.js")
	if err != nil {
		t.Fatal(err)
	}
	for _, state := range pageStates {
		t.Run(state.name, func(t *testing.T) {
			b := openBrowser(t)
			state.reach(b)
			if state.name == "signin-reload" {
				return // scripts are off there, axe among them
			}
			for _, width := range []int64{1440, 768} {
				b.do(chromedp.EmulateViewport(width, 900))
				b.run(string(axe))
				// A pass needs at least some rules to have run.
				report := eval[struct {
					Passes     int
					Violations []string
				}](b, auditScript)
				if report.Passes < 5 {
					t.Fatalf("axe ran only %d rules that passed", report.Passes)
				}
				for _, violation := range report.Violations {
					t.Errorf("at %d px: %s", width, violation)
				}
			}
		})
	}
}

const auditScript = `(async () => {
  const wcag = await axe.run(document, {runOnly: {type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']}, rules: {'target-size': {enabled: true}}});
  const structure = await axe.run(document, {runOnly: {type: 'rule', values: ['landmark-one-main', 'landmark-unique', 'landmark-no-duplicate-banner', 'landmark-banner-is-top-level', 'landmark-main-is-top-level', 'page-has-heading-one', 'heading-order', 'empty-heading', 'region', 'aria-allowed-role', 'tabindex', 'accesskeys']}});
  const say = (v) => v.id + ' (' + v.impact + '): ' + v.help + ' ' + v.nodes.slice(0, 4).map((n) => n.target.join(' ') + ' [' + n.failureSummary.replace(/\s+/g, ' ') + ']').join('; ');
  return {Passes: wcag.passes.length, Violations: [...wcag.violations, ...structure.violations].map(say)};
})()`

// TestDashboardScreenshots draws every page state at the three designed widths,
// into the directory KMAN_SCREENSHOTS names, and fails on a page wider than its
// window.
func TestDashboardScreenshots(t *testing.T) {
	directory := os.Getenv("KMAN_SCREENSHOTS")
	if directory != "" {
		if err := os.MkdirAll(directory, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	sizes := []struct{ width, height int64 }{{1440, 900}, {1024, 768}, {768, 1024}}
	for _, state := range pageStates {
		t.Run(state.name, func(t *testing.T) {
			b := openBrowser(t)
			b.do(chromedp.EmulateViewport(sizes[0].width, sizes[0].height))
			state.reach(b)
			for _, size := range sizes {
				b.do(chromedp.EmulateViewport(size.width, size.height))
				if state.name != "signin-reload" {
					if over := eval[int64](b, `document.documentElement.scrollWidth`) - size.width; over > 0 {
						t.Errorf("at %d px the page is %d px too wide: %s", size.width, over, eval[string](b, widest))
					}
				}
				if directory == "" {
					continue
				}
				shot, err := chromedp.Run(b.ctx, chromedp.FullScreenshot(100))
				if err != nil {
					t.Fatal(err)
				}
				name := state.name + "-" + strings.TrimSpace(count(size.width)) + ".png"
				if err := os.WriteFile(filepath.Join(directory, name), shot, 0o644); err != nil {
					t.Fatal(err)
				}
			}
		})
	}
}

const widest = `[...document.querySelectorAll('body *')].filter((e) => e.getBoundingClientRect().right > innerWidth + 1).slice(0, 5).map((e) => e.tagName + '.' + e.getAttribute('class')).join(', ')`
