package releasecheck_test

import (
	"fmt"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"testing"
)

// The signing identity in SPEC §15 names release.yml at the tag, so the
// workflow must run only for a pushed v* tag.
func TestReleaseRunsOnlyForAPushedVTag(t *testing.T) {
	w := loadWorkflow(t, "release.yml")
	want := map[string]any{"push": map[string]any{"tags": []any{"v*"}}}
	if !reflect.DeepEqual(w.On, want) {
		t.Errorf("release.yml triggers = %#v, want only %#v", w.On, want)
	}
}

var exactVersion = regexp.MustCompile(`^v\d+\.\d+\.\d+$`)

// The release job is the only one that writes, and it gets only the scopes
// publishing needs: the release, the OIDC token for keyless signing, the
// attestations, and the image.
func TestOnlyTheReleaseJobWrites(t *testing.T) {
	w := loadWorkflow(t, "release.yml")
	want := map[string]any{
		"contents":     "write",
		"id-token":     "write",
		"attestations": "write",
		"packages":     "write",
	}
	for id, j := range w.Jobs {
		if id == "release" {
			if !reflect.DeepEqual(j.Permissions, want) {
				t.Errorf("job release permissions = %#v, want %#v", j.Permissions, want)
			}
			continue
		}
		if perms, ok := j.Permissions.(map[string]any); ok {
			for scope, level := range perms {
				if level == "write" && scope != "id-token" && scope != "attestations" {
					t.Errorf("job %s: %s: write, only the release job may write", id, scope)
				}
			}
		}
	}
}

// GoReleaser OSS, at one exact version wherever the repo runs it, so the
// snapshot dry run and the post-release rebuild use the release's tool.
func TestGoReleaserIsOSSAtOneExactVersion(t *testing.T) {
	versions := map[string]bool{}
	for _, name := range workflowFiles(t) {
		for id, j := range loadWorkflow(t, name).Jobs {
			for _, s := range stepsUsing(j, "goreleaser/goreleaser-action") {
				if d := s.With["distribution"]; d != "goreleaser" {
					t.Errorf("%s: job %s: distribution = %q, want goreleaser (OSS)", name, id, d)
				}
				v := s.With["version"]
				if !exactVersion.MatchString(v) {
					t.Errorf("%s: job %s: GoReleaser version = %q, want an exact vX.Y.Z", name, id, v)
				}
				versions[v] = true
			}
		}
	}
	if len(versions) != 1 {
		t.Errorf("GoReleaser versions in use = %v, want exactly one", versions)
	}
	rel := loadWorkflow(t, "release.yml").Jobs["release"]
	if len(stepsUsing(rel, "goreleaser/goreleaser-action")) != 1 {
		t.Error("the release job must run GoReleaser exactly once")
	}
}

// cosign v3 writes the standard Sigstore bundle that install.sh and the
// verify docs expect.
func TestTheReleaseJobInstallsCosignV3(t *testing.T) {
	rel := loadWorkflow(t, "release.yml").Jobs["release"]
	steps := stepsUsing(rel, "sigstore/cosign-installer")
	if len(steps) != 1 {
		t.Fatalf("release job installs cosign %d times, want once", len(steps))
	}
	v := steps[0].With["cosign-release"]
	if !exactVersion.MatchString(v) || !strings.HasPrefix(v, "v3.") {
		t.Errorf("cosign-release = %q, want an exact v3.x.y", v)
	}
}

// A pull request that touches release config gets a GoReleaser snapshot run:
// the same config, unsigned and unpublished.
func TestPullRequestsTouchingReleaseConfigGetASnapshotDryRun(t *testing.T) {
	w := loadWorkflow(t, "release-node.yml")
	pr, ok := w.On["pull_request"].(map[string]any)
	if !ok || len(w.On) != 1 {
		t.Fatalf("release-node.yml triggers = %#v, want only pull_request", w.On)
	}
	paths := map[string]bool{}
	for _, p := range pr["paths"].([]any) {
		paths[p.(string)] = true
	}
	for _, want := range []string{
		".goreleaser.yaml", "Dockerfile", "install.sh", "install.ps1", "scripts/**",
		".github/workflows/release.yml", ".github/workflows/release-node.yml",
	} {
		if !paths[want] {
			t.Errorf("release-node.yml paths lack %s", want)
		}
	}
	runs := 0
	for id, j := range w.Jobs {
		if j.Permissions != nil {
			t.Errorf("job %s sets permissions; the dry run needs only the read-only default", id)
		}
		for _, s := range stepsUsing(j, "goreleaser/goreleaser-action") {
			runs++
			args := strings.Fields(s.With["args"])
			for _, want := range []string{"release", "--snapshot", "--clean"} {
				if !slices.Contains(args, want) {
					t.Errorf("dry-run args %v lack %s", args, want)
				}
			}
			if !slices.ContainsFunc(args, func(a string) bool {
				return strings.HasPrefix(a, "--skip=") && slices.Contains(strings.Split(strings.TrimPrefix(a, "--skip="), ","), "sign")
			}) {
				t.Errorf("dry-run args %v must skip signing: a PR has no signing identity", args)
			}
		}
	}
	if runs != 2 {
		t.Errorf("release-node.yml runs GoReleaser %d times, want 2 (package and rebuild)", runs)
	}
	var pkgScript string
	for _, s := range w.Jobs["package"].Steps {
		pkgScript += s.Run + "\n"
	}
	for _, tg := range targets {
		if !strings.Contains(pkgScript, tg+".") {
			t.Errorf("release-node.yml package job lacks check for %s", tg)
		}
	}
}

// After publishing, release.yml checks its own release: the documented
// verify commands, a rebuild compared by checksum, and install.sh with each
// verifier, all read-only.
func TestThePostReleaseJobsCheckThePublishedRelease(t *testing.T) {
	w := loadWorkflow(t, "release.yml")
	runs := func(j job, want string) bool {
		return slices.ContainsFunc(j.Steps, func(s step) bool { return strings.Contains(s.Run, want) })
	}
	direct := map[string]string{
		"verify":  "sh scripts/verify-release.sh",
		"install": "sh install.sh",
	}
	for id, want := range direct {
		j, ok := w.Jobs[id]
		if !ok {
			t.Errorf("release.yml has no %s job", id)
			continue
		}
		if needs, _ := j.Needs.(string); needs != "release" {
			t.Errorf("job %s needs %v, want release", id, j.Needs)
		}
		if !runs(j, want) {
			t.Errorf("job %s does not run %q", id, want)
		}
	}
	if got := needsOf(w.Jobs["rebuild-dashboard"]); !slices.Equal(got, []string{"release"}) {
		t.Errorf("job rebuild-dashboard needs %v, want [release]", got)
	}
	if got := needsOf(w.Jobs["rebuild-build"]); !slices.Equal(got, []string{"rebuild-dashboard"}) {
		t.Errorf("job rebuild-build needs %v, want [rebuild-dashboard]", got)
	}
	rebuild, ok := w.Jobs["rebuild"]
	if !ok {
		t.Fatal("release.yml has no rebuild job")
	}
	if got := needsOf(rebuild); !slices.Equal(got, []string{"release", "rebuild-build"}) {
		t.Errorf("job rebuild needs %v, want [release rebuild-build]", got)
	}
	if !runs(rebuild, "sh scripts/compare-checksums.sh") {
		t.Error("job rebuild does not run sh scripts/compare-checksums.sh")
	}
	for _, s := range stepsUsing(rebuild, "goreleaser/goreleaser-action") {
		if !strings.Contains(s.With["args"], "--skip=publish,sign,sbom,docker,announce,validate") {
			t.Errorf("rebuild args %q, want the documented rebuild", s.With["args"])
		}
	}
	install := w.Jobs["install"]
	if !strings.Contains(fmt.Sprint(install.Strategy), "macos") {
		t.Errorf("job install strategy = %v, want Linux and macOS", install.Strategy)
	}
	if !runs(install, "KMAN_REQUIRE_SIGNATURE=1") {
		t.Error("job install must run install.sh with KMAN_REQUIRE_SIGNATURE=1")
	}
	gh, cosign := -1, -1
	for i, s := range install.Steps {
		if actionPath(s.Uses) == "sigstore/cosign-installer" {
			cosign = i
		}
		if strings.Contains(s.Run, "sh install.sh") && gh < 0 && cosign < 0 {
			gh = i
		}
	}
	if gh < 0 || cosign < 0 || !slices.ContainsFunc(install.Steps[cosign:], func(s step) bool { return strings.Contains(s.Run, "sh install.sh") }) {
		t.Error("job install must run install.sh once with gh only, then again after installing cosign")
	}
	win, ok := w.Jobs["install-windows"]
	if !ok {
		t.Fatal("release.yml has no install-windows job")
	}
	if needs, _ := win.Needs.(string); needs != "release" {
		t.Errorf("job install-windows needs %v, want release", win.Needs)
	}
	if fmt.Sprint(win.RunsOn) != "windows-latest" {
		t.Errorf("job install-windows runs-on = %v, want windows-latest", win.RunsOn)
	}
	if !runs(win, "KMAN_REQUIRE_SIGNATURE") {
		t.Error("job install-windows must run install.ps1 with KMAN_REQUIRE_SIGNATURE=1")
	}
	winGh, winCosign := -1, -1
	for i, s := range win.Steps {
		if actionPath(s.Uses) == "sigstore/cosign-installer" {
			winCosign = i
		}
		if strings.Contains(s.Run, "install.ps1") && winGh < 0 && winCosign < 0 {
			winGh = i
		}
	}
	if winGh < 0 || winCosign < 0 || !slices.ContainsFunc(win.Steps[winCosign:], func(s step) bool { return strings.Contains(s.Run, "install.ps1") }) {
		t.Error("job install-windows must run install.ps1 once with gh only, then again after installing cosign")
	}
}

// GoReleaser takes the version from git describe, which picks one tag at
// random when several point at the same commit. v0.3.0 was tagged on the
// commit v0.3.0-rc.1 had proved, and its release job tried to publish
// v0.3.0-rc.1 again (immutable, so it failed). Every GoReleaser run in the
// release workflow is told which tag it is building.
func TestEveryGoreleaserRunBuildsThePushedTag(t *testing.T) {
	w := loadWorkflow(t, "release.yml")
	runs := 0
	for name, j := range w.Jobs {
		for _, s := range stepsUsing(j, "goreleaser/goreleaser-action") {
			runs++
			if got := s.Env["GORELEASER_CURRENT_TAG"]; got != "${{ github.ref_name }}" {
				t.Errorf("job %s: GoReleaser's GORELEASER_CURRENT_TAG = %q, want ${{ github.ref_name }}", name, got)
			}
		}
	}
	if runs < 2 {
		t.Errorf("found %d GoReleaser runs, want the release and the rebuild", runs)
	}
}

func TestCrossCompileJobBuildsAllReleaseTargets(t *testing.T) {
	ci := loadWorkflow(t, "ci.yml")
	j, ok := ci.Jobs["cross-compile"]
	if !ok {
		t.Fatal("ci.yml has no cross-compile job")
	}
	var script string
	for _, s := range j.Steps {
		script += s.Run + "\n"
	}
	for _, tg := range targets {
		want := strings.ReplaceAll(tg, "_", "/")
		if !strings.Contains(script, want) {
			t.Errorf("cross-compile job does not build %s", want)
		}
	}
}

func TestReleaseRebuildAndSnapshotBuildFrontendWithPinnedNode(t *testing.T) {
	type checkJob struct {
		workflow string
		jobName  string
	}
	for _, tc := range []checkJob{
		{workflow: "release.yml", jobName: "dashboard"},
		{workflow: "release.yml", jobName: "rebuild-dashboard"},
		{workflow: "release-node.yml", jobName: "dashboard"},
	} {
		w := loadWorkflow(t, tc.workflow)
		j, ok := w.Jobs[tc.jobName]
		if !ok {
			t.Fatalf("%s has no %s job", tc.workflow, tc.jobName)
		}
		nodeIdx, buildIdx, uploadIdx := -1, -1, -1
		hasCI, hasBuild := false, false
		for i, s := range j.Steps {
			if actionPath(s.Uses) == "actions/setup-node" {
				nodeIdx = i
				if got := s.With["node-version-file"]; got != "server/package.json" {
					t.Errorf("%s: job %s: setup-node node-version-file = %q, want server/package.json", tc.workflow, tc.jobName, got)
				}
				if got := s.With["package-manager-cache"]; got != "false" {
					t.Errorf("%s: job %s: release builds must disable npm cache (package-manager-cache=%q)", tc.workflow, tc.jobName, got)
				}
			}
			if strings.Contains(s.Run, "npm --prefix web ci") {
				hasCI = true
			}
			if strings.Contains(s.Run, "npm --prefix web run build") {
				hasBuild = true
				buildIdx = i
			}
			if actionPath(s.Uses) == "actions/upload-artifact" {
				uploadIdx = i
			}
		}
		if nodeIdx < 0 {
			t.Errorf("%s: job %s: missing actions/setup-node step", tc.workflow, tc.jobName)
		}
		if !hasCI || !hasBuild {
			t.Errorf("%s: job %s: must run npm --prefix web ci and npm --prefix web run build", tc.workflow, tc.jobName)
		}
		if uploadIdx < 0 || nodeIdx > buildIdx || buildIdx > uploadIdx {
			t.Errorf("%s: job %s: setup-node (%d) and web build (%d) must run before artifact upload (%d)", tc.workflow, tc.jobName, nodeIdx, buildIdx, uploadIdx)
		}
	}
}

func TestCIWorkflowBuildsWebAndRunsPlaywrightWithoutLegacyTemplOrMatrix(t *testing.T) {
	ci := loadWorkflow(t, "ci.yml")
	for _, s := range ci.Jobs["lint"].Steps {
		if strings.Contains(s.Name+s.Run, "templ") {
			t.Errorf("ci.yml lint job still mentions templ in step %q", s.Name)
		}
	}

	testJob := ci.Jobs["test"]
	testScript := ""
	hasNode := false
	for _, s := range testJob.Steps {
		if actionPath(s.Uses) == "actions/setup-node" && s.With["node-version"] == "24" {
			hasNode = true
		}
		testScript += s.Run + "\n"
	}
	if !hasNode || !strings.Contains(testScript, "npm --prefix web ci") || !strings.Contains(testScript, "npm --prefix web run build") {
		t.Error("ci.yml test job must install pinned Node 24 and build web before running Go tests")
	}

	browser := ci.Jobs["dashboard-browser"]
	if browser.Strategy != nil {
		t.Errorf("ci.yml dashboard-browser should no longer use legacy chromedp matrix strategy, got %#v", browser.Strategy)
	}
	browserScript := ""
	hasBrowserNode := false
	for _, s := range browser.Steps {
		if actionPath(s.Uses) == "actions/setup-node" && s.With["node-version"] == "24" {
			hasBrowserNode = true
		}
		browserScript += s.Run + "\n"
	}
	if !hasBrowserNode {
		t.Error("ci.yml dashboard-browser must use pinned Node 24")
	}
	for _, want := range []string{
		"npm --prefix web ci",
		"npm --prefix web run check:api",
		"npm --prefix web run typecheck",
		"npm --prefix web run test",
		"npm --prefix web run build",
		"npm --prefix web run test:e2e",
	} {
		if !strings.Contains(browserScript, want) {
			t.Errorf("ci.yml dashboard-browser lacks %q", want)
		}
	}
}
