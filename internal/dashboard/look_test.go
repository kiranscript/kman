package dashboard

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/chromedp/chromedp"
)

// atTabletWidth are the states axe also reads at 1024 px, where the layout
// stacks: the main state of every page, and of each page's failed read. The
// other states differ from these by what they show, not by how they are laid
// out, and are read wide and narrow.
var atTabletWidth = []string{"gallery", "attention", "incident", "keys", "key", "key-canary", "key-edit", "new-key", "canaries", "canary-armed", "canary-new",
	"known-sources", "known-source-new", "prices", "upstreams", "upstream", "new-upstream", "setup-key", "feed", "audit", "first-run", "demo-first-screen", "alerts", "alert-channel-new", "failed-alerts",
	"failed-attention", "failed-incident", "failed-prices", "failed-keys", "failed-key", "failed-edit-form", "failed-canary", "failed-new-key", "failed-canaries",
	"failed-known-sources", "failed-upstreams", "failed-upstream", "failed-connect-a-provider", "failed-feed", "failed-audit"}

// TestAccessibilityIsReadAtTabletWidthOfEveryPage holds the list above to the
// states there are.
func TestAccessibilityIsReadAtTabletWidthOfEveryPage(t *testing.T) {
	for _, name := range atTabletWidth {
		if !slices.ContainsFunc(pageStates, func(s pageState) bool { return s.name == name }) {
			t.Errorf("no page state %q", name)
		}
	}
}

// TestDashboardAccessibility runs axe-core, which is vendored as test data, on
// the gallery and on every page state, wide and narrow, and at 1024 px on the
// main state of every page, and fails on any violation of WCAG 2.2 AA, or of
// the rules for landmarks and headings.
func TestDashboardAccessibility(t *testing.T) {
	open := browserCases(t)
	axe, err := os.ReadFile("testdata/axe/axe.min.js")
	if err != nil {
		t.Fatal(err)
	}
	for _, state := range pageStates {
		t.Run(state.name, func(t *testing.T) {
			b := open(t)
			b.do(chromedp.EmulateViewport(1440, 900))
			state.reach(b)
			b.run(string(axe))
			widths := []int64{1440, 768}
			if slices.Contains(atTabletWidth, state.name) {
				widths = append(widths, 1024)
			}
			for _, width := range widths {
				b.do(chromedp.EmulateViewport(width, 900))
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
	open := browserCases(t)
	directory := os.Getenv("KMAN_SCREENSHOTS")
	if directory != "" {
		if err := os.MkdirAll(directory, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	sizes := []struct{ width, height int64 }{{1440, 900}, {1024, 768}, {768, 1024}}
	for _, state := range pageStates {
		t.Run(state.name, func(t *testing.T) {
			b := open(t)
			b.do(chromedp.EmulateViewport(sizes[0].width, sizes[0].height))
			state.reach(b)
			for _, size := range sizes {
				b.do(chromedp.EmulateViewport(size.width, size.height))
				if over := eval[int64](b, `document.documentElement.scrollWidth`) - size.width; over > 0 {
					t.Errorf("at %d px the page is %d px too wide: %s", size.width, over, eval[string](b, widest))
				}
				if slices.Contains(opensOnItsNextStep, state.name) {
					if got := eval[string](b, nextStepOutOfSight); got != "" {
						t.Errorf("at %d x %d the incident's next step is out of sight: %s", size.width, size.height, got)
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

// opensOnItsNextStep lists the incident states whose first button of the
// response checklist shows without scrolling, at every size.
var opensOnItsNextStep = []string{"incident", "incident-canary", "demo-incident"}

const nextStepOutOfSight = `(() => {
  const button = document.querySelector('.checklist .step-current a.button');
  if (!button) return 'there is no button on the current step';
  const r = button.getBoundingClientRect();
  return r.top >= 0 && r.bottom <= innerHeight ? '' : 'top ' + Math.round(r.top) + ', bottom ' + Math.round(r.bottom) + ' of ' + innerHeight;
})()`

const widest = `[...document.querySelectorAll('body *')].filter((e) => e.getBoundingClientRect().right > innerWidth + 1).slice(0, 5).map((e) => e.tagName + '.' + e.getAttribute('class')).join(', ')`
