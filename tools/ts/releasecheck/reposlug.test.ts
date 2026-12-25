// The repository's owner and name are written in many files: URLs, the signing identity operators verify against, the Go
// module path. They change together, with scripts/set-repo.sh. These checks hold it to its word, and hold
// docs/releasing.md's list of places to the tree.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { owner, read, root, runScript, slug, tempDir, trackedFiles } from "./repo.ts";

// The tracked files that are text, with their contents.
function trackedText(): Map<string, Buffer> | undefined {
  const files = trackedFiles()?.filter((file) => fs.existsSync(path.join(root, file))); // one may be deleted in the working tree
  return files && new Map(files.map((file) => [file, fs.readFileSync(path.join(root, file))] as const).filter(([, content]) => !content.includes(0)));
}

// Writes the files into a new git repository, because the script works on the files git tracks.
function copyTree(t: TestContext, files: Map<string, Buffer>): string {
  const dir = tempDir(t);
  for (const [file, content] of files) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }
  execFileSync("git", ["-C", dir, "init", "-q"]);
  execFileSync("git", ["-C", dir, "add", "-A"], { stdio: "pipe" });
  return dir;
}

test("set repo moves every place the repo is named", (t) => {
  const files = trackedText();
  if (!files) return t.skip("not a git checkout");
  const moved = "example-owner/kman"; // a name the tree never uses
  const dir = copyTree(t, files);
  const move = (): Map<string, string> => {
    const ran = runScript(dir, "set-repo.sh", [moved]);
    assert.ok(ran.ok, ran.all);
    return new Map([...files.keys()].map((file) => [file, fs.readFileSync(path.join(dir, file), "utf8")]));
  };
  const after = move();
  const left = [...after].flatMap(([file, text]) =>
    // The Go check names the old owner to say what it checks.
    file === "tools/releasecheck/reposlug_test.go" || !text.includes(owner)
      ? []
      : text.split("\n").flatMap((line, i) => {
          // keman is the old project's repository, not this one.
          const named = line.includes(owner) && !line.includes(`${owner}/keman`) && !line.includes("noreply.github.com");
          return named ? [`${file}:${i + 1}: ${line.trim()}`] : [];
        }),
  );
  assert.deepEqual(left, [], "the old owner is still named after set-repo");
  assert.ok(after.get("tools/ts/releasecheck/repo.ts")?.includes(`"${moved}"`), "nothing was moved");
  assert.deepEqual(move(), after, "a second set-repo with the same name changed files");
});

test("set repo refuses a slug that is not owner slash name", (t) => {
  const dir = copyTree(t, new Map([["go.mod", Buffer.from(`module github.com/${slug}\n`)]]));
  for (const bad of ["", "kman", "a/b/c", "Owner/Kman", "owner/kman extra", "owner/../kman", "own er/kman"]) {
    assert.ok(!runScript(dir, "set-repo.sh", [bad]).ok, `set-repo "${bad}" succeeded`);
  }
});

// So that the maintainer who renames the repository can check the command's work. Go files are one line in the list:
// each imports the module path.
test("the releasing guide lists every file that names the repo", (t) => {
  const files = trackedText();
  if (!files) return t.skip("not a git checkout");
  const guide = read("docs/releasing.md");
  const unlisted = [...files].filter(([file, content]) => !file.endsWith(".go") && content.includes(owner) && !guide.includes(`\`${file}\``));
  assert.deepEqual(unlisted.map(([file]) => file), []);
});
