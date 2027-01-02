package releasecheck_test

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"
)

type scoopManifest struct {
	Version      string `json:"version"`
	Description  string `json:"description"`
	Homepage     string `json:"homepage"`
	License      string `json:"license"`
	Bin          string `json:"bin"`
	Architecture map[string]struct {
		URL  string `json:"url"`
		Hash string `json:"hash"`
	} `json:"architecture"`
	Checkver struct {
		GitHub string `json:"github"`
	} `json:"checkver"`
	Autoupdate struct {
		Architecture map[string]struct {
			URL string `json:"url"`
		} `json:"architecture"`
		Hash struct {
			URL string `json:"url"`
		} `json:"hash"`
	} `json:"autoupdate"`
}

func scoop(t *testing.T, tag, checksums string) (string, error) {
	t.Helper()
	dir := t.TempDir()
	file := filepath.Join(dir, "checksums.txt")
	writeFile(t, file, checksums)
	return runScript(t, dir, "scoop-manifest.sh", tag, file)
}

func winget(t *testing.T, tag, checksums string) (string, string, error) {
	t.Helper()
	dir := t.TempDir()
	file := filepath.Join(dir, "checksums.txt")
	outDir := filepath.Join(dir, "winget")
	writeFile(t, file, checksums)
	out, err := runScript(t, dir, "winget-manifest.sh", tag, file, outDir)
	return outDir, out, err
}

func TestScoopManifestPinsBothWindowsArchivesByChecksum(t *testing.T) {
	checksums, sums := checksumsFor("1.2.3")
	out, err := scoop(t, "v1.2.3", checksums)
	if err != nil {
		t.Fatalf("scoop-manifest.sh: %v\n%s", err, out)
	}
	var m scoopManifest
	if err := json.Unmarshal([]byte(out), &m); err != nil {
		t.Fatalf("invalid Scoop manifest JSON: %v\n%s", err, out)
	}
	if m.Version != "1.2.3" || m.License != "Apache-2.0" || m.Bin != "kman.exe" || m.Homepage != "https://github.com/kiranscript/kman" {
		t.Errorf("scoop metadata = %+v", m)
	}
	wantArch := map[string]string{
		"64bit": "windows_amd64",
		"arm64": "windows_arm64",
	}
	for scoopArch, tg := range wantArch {
		got := m.Architecture[scoopArch]
		wantURL := fmt.Sprintf("https://github.com/kiranscript/kman/releases/download/v1.2.3/kman_1.2.3_%s.zip", tg)
		if got.URL != wantURL || !strings.EqualFold(got.Hash, sums[tg]) {
			t.Errorf("scoop architecture[%s] = %+v, want url=%s hash=%s", scoopArch, got, wantURL, sums[tg])
		}
	}
	if m.Autoupdate.Hash.URL != "$baseurl/checksums.txt" {
		t.Errorf("autoupdate.hash.url = %q, want $baseurl/checksums.txt", m.Autoupdate.Hash.URL)
	}
}

func TestScoopManifestFailsWithoutEveryWindowsArchiveAndSemverTag(t *testing.T) {
	checksums, _ := checksumsFor("1.2.3")
	for _, drop := range []string{"_windows_amd64.zip", "_windows_arm64.zip"} {
		var kept []string
		for _, l := range strings.Split(checksums, "\n") {
			if !strings.HasSuffix(l, drop) {
				kept = append(kept, l)
			}
		}
		if out, err := scoop(t, "v1.2.3", strings.Join(kept, "\n")); err == nil {
			t.Errorf("rendered Scoop manifest without %s:\n%s", drop, out)
		}
	}
	if out, err := scoop(t, "1.2.3", checksums); err == nil {
		t.Errorf("rendered Scoop manifest without leading v:\n%s", out)
	}
}

func testOwnerAndPkg() (owner, pkgID string) {
	owner, name, _ := strings.Cut("kiranscript/kman", "/")
	return owner, owner + "." + name
}

func TestWingetManifestPinsBothWindowsArchivesByChecksum(t *testing.T) {
	owner, pkgID := testOwnerAndPkg()
	checksums, sums := checksumsFor("1.2.3")
	outDir, out, err := winget(t, "v1.2.3", checksums)
	if err != nil {
		t.Fatalf("winget-manifest.sh: %v\n%s", err, out)
	}

	var ver struct {
		PackageIdentifier string `yaml:"PackageIdentifier"`
		PackageVersion    string `yaml:"PackageVersion"`
		DefaultLocale     string `yaml:"DefaultLocale"`
		ManifestType      string `yaml:"ManifestType"`
		ManifestVersion   string `yaml:"ManifestVersion"`
	}
	b, err := os.ReadFile(filepath.Join(outDir, pkgID+".yaml"))
	if err != nil {
		t.Fatalf("read version yaml: %v", err)
	}
	if err := yaml.Unmarshal(b, &ver); err != nil {
		t.Fatalf("parse version yaml: %v\n%s", err, b)
	}
	if ver.PackageIdentifier != pkgID || ver.PackageVersion != "1.2.3" || ver.DefaultLocale != "en-US" || ver.ManifestType != "version" {
		t.Errorf("version manifest = %+v", ver)
	}

	var loc struct {
		PackageIdentifier string `yaml:"PackageIdentifier"`
		PackageVersion    string `yaml:"PackageVersion"`
		PackageLocale     string `yaml:"PackageLocale"`
		Publisher         string `yaml:"Publisher"`
		PackageName       string `yaml:"PackageName"`
		License           string `yaml:"License"`
		ManifestType      string `yaml:"ManifestType"`
	}
	b, err = os.ReadFile(filepath.Join(outDir, pkgID+".locale.en-US.yaml"))
	if err != nil {
		t.Fatalf("read locale yaml: %v", err)
	}
	if err := yaml.Unmarshal(b, &loc); err != nil {
		t.Fatalf("parse locale yaml: %v\n%s", err, b)
	}
	if loc.PackageIdentifier != pkgID || loc.PackageVersion != "1.2.3" || loc.Publisher != owner ||
		loc.PackageName != "kman" || loc.License != "Apache-2.0" || loc.ManifestType != "defaultLocale" {
		t.Errorf("locale manifest = %+v", loc)
	}

	var inst struct {
		PackageIdentifier    string `yaml:"PackageIdentifier"`
		PackageVersion       string `yaml:"PackageVersion"`
		InstallerType        string `yaml:"InstallerType"`
		NestedInstallerType  string `yaml:"NestedInstallerType"`
		NestedInstallerFiles []struct {
			RelativeFilePath     string `yaml:"RelativeFilePath"`
			PortableCommandAlias string `yaml:"PortableCommandAlias"`
		} `yaml:"NestedInstallerFiles"`
		Installers []struct {
			Architecture    string `yaml:"Architecture"`
			InstallerURL    string `yaml:"InstallerUrl"`
			InstallerSha256 string `yaml:"InstallerSha256"`
		} `yaml:"Installers"`
		ManifestType string `yaml:"ManifestType"`
	}
	b, err = os.ReadFile(filepath.Join(outDir, pkgID+".installer.yaml"))
	if err != nil {
		t.Fatalf("read installer yaml: %v", err)
	}
	if err := yaml.Unmarshal(b, &inst); err != nil {
		t.Fatalf("parse installer yaml: %v\n%s", err, b)
	}
	if inst.PackageIdentifier != pkgID || inst.PackageVersion != "1.2.3" ||
		inst.InstallerType != "zip" || inst.NestedInstallerType != "portable" || inst.ManifestType != "installer" {
		t.Errorf("installer header = %+v", inst)
	}
	if len(inst.NestedInstallerFiles) != 1 || inst.NestedInstallerFiles[0].RelativeFilePath != "kman.exe" ||
		inst.NestedInstallerFiles[0].PortableCommandAlias != "kman" {
		t.Errorf("NestedInstallerFiles = %+v", inst.NestedInstallerFiles)
	}
	byArch := map[string]struct{ url, sha string }{}
	for _, i := range inst.Installers {
		byArch[i.Architecture] = struct{ url, sha string }{i.InstallerURL, i.InstallerSha256}
	}
	for wingetArch, tg := range map[string]string{"x64": "windows_amd64", "arm64": "windows_arm64"} {
		got, ok := byArch[wingetArch]
		wantURL := fmt.Sprintf("https://github.com/kiranscript/kman/releases/download/v1.2.3/kman_1.2.3_%s.zip", tg)
		if !ok || got.url != wantURL || !strings.EqualFold(got.sha, sums[tg]) {
			t.Errorf("winget installer[%s] = %+v (ok=%v), want url=%s sha=%s", wingetArch, got, ok, wantURL, sums[tg])
		}
	}
}

func TestWingetManifestFailsWithoutEveryWindowsArchiveAndSemverTag(t *testing.T) {
	checksums, _ := checksumsFor("1.2.3")
	for _, drop := range []string{"_windows_amd64.zip", "_windows_arm64.zip"} {
		var kept []string
		for _, l := range strings.Split(checksums, "\n") {
			if !strings.HasSuffix(l, drop) {
				kept = append(kept, l)
			}
		}
		if _, out, err := winget(t, "v1.2.3", strings.Join(kept, "\n")); err == nil {
			t.Errorf("rendered winget manifest without %s:\n%s", drop, out)
		}
	}
	if _, out, err := winget(t, "1.2.3", checksums); err == nil {
		t.Errorf("rendered winget manifest without leading v:\n%s", out)
	}
}

func TestTheReleaseRendersAndValidatesWindowsPackageManifestsOnceVerified(t *testing.T) {
	w := loadWorkflow(t, "release.yml")
	j, ok := w.Jobs["windows-packages"]
	if !ok {
		t.Fatal("release.yml has no windows-packages job")
	}
	if n := needsOf(j); !slices.Contains(n, "release") || !slices.Contains(n, "verify") {
		t.Errorf("job windows-packages needs %v, want release and verify", n)
	}
	if j.If != stableOnly {
		t.Errorf("job windows-packages if = %q, want %s", j.If, stableOnly)
	}
	if !reflect.DeepEqual(j.Permissions, map[string]any{"contents": "read"}) {
		t.Errorf("job windows-packages permissions = %#v, want contents: read", j.Permissions)
	}
	var script string
	for _, s := range j.Steps {
		script += s.Run + "\n"
	}
	for _, want := range []string{
		"sh scripts/scoop-manifest.sh",
		"jq empty",
		"sh scripts/winget-manifest.sh",
	} {
		if !strings.Contains(script, want) {
			t.Errorf("job windows-packages does not run %q", want)
		}
	}
	if len(stepsUsing(j, "actions/upload-artifact")) == 0 {
		t.Error("job windows-packages should upload generated Scoop/winget manifests as an artifact")
	}
}

func TestTheSnapshotRendersWindowsPackageManifests(t *testing.T) {
	w := loadWorkflow(t, "release-node.yml")
	var script string
	for _, s := range w.Jobs["package"].Steps {
		script += s.Run + "\n"
	}
	for _, want := range []string{
		"sh scripts/scoop-manifest.sh",
		"jq empty",
		"sh scripts/winget-manifest.sh",
	} {
		if !strings.Contains(script, want) {
			t.Errorf("release-node.yml package job does not run %q", want)
		}
	}
}
