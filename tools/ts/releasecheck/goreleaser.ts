// .goreleaser.yaml, as far as the checks read it.
import assert from "node:assert/strict";
import { readYAML } from "./repo.ts";

export type FileInfo = { mode?: number; owner?: string; group?: string; mtime?: string };

export type Goreleaser = {
  version: number;
  before?: { hooks?: string[] };
  builds: { tool?: string; no_main_check?: boolean; goos: string[]; goarch: string[]; ignore?: { goos: string; goarch: string }[]; mod_timestamp: string }[];
  archives: {
    formats: string[];
    format_overrides?: { goos: string; formats: string[] }[];
    name_template: string;
    builds_info: FileInfo;
    files: { src: string; dst?: string; info?: FileInfo }[];
  }[];
  source: { enabled: boolean; name_template: string };
  checksum: { name_template: string; algorithm: string };
  sboms: { artifacts: string; documents: string[]; cmd?: string; args: string[] }[];
  signs: { cmd: string; artifacts: string; signature: string; args: string[] }[];
  dockers_v2: { dockerfile?: string; extra_files?: string[]; images: string[]; tags: string[]; platforms: string[]; annotations: Record<string, string> }[];
  docker_digest: { name_template: string };
  docker_signs: { cmd: string; args: string[] }[];
  nfpms: Nfpm[];
  release: { draft: boolean; prerelease: string };
};

export type Nfpm = {
  ids: string[];
  package_name: string;
  file_name_template: string;
  formats: string[];
  bindir: string;
  mtime: string;
  contents: { src: string; dst: string; type?: string; file_info?: FileInfo }[];
  scripts?: object;
  overrides?: Record<string, Record<string, unknown>>;
  rpm?: { buildhost?: string; scripts?: object };
  deb?: { scripts?: object; triggers?: object };
};

export function readGoreleaser(): Goreleaser {
  const config = readYAML(".goreleaser.yaml") as Goreleaser;
  assert.equal(config.version, 2);
  return config;
}

// The one item of a list that must have exactly one.
export function only<T>(items: T[], what: string): T {
  assert.equal(items.length, 1, `${items.length} ${what}, want one`);
  return items[0];
}

// The targets a release is built for.
export function buildTargets(config: Goreleaser): string[] {
  const build = only(config.builds, "builds");
  const ignored = (goos: string, goarch: string): boolean => (build.ignore ?? []).some((i) => i.goos === goos && i.goarch === goarch);
  return build.goos.flatMap((goos) => build.goarch.filter((goarch) => !ignored(goos, goarch)).map((goarch) => `${goos}_${goarch}`)).sort();
}
