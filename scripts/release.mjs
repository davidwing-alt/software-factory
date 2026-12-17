#!/usr/bin/env node
// Cuts a factory release: a commit off main in which every link from one factory workflow to another, and the
// version of the factory's scripts the workflows download, names the release tag instead of main. GitHub does not
// allow a variable in `uses:`, so a tag of main alone would still call main's workflows and scripts.
// The release commit is reachable only through its tag; main keeps pointing at @main for development.
//
//   node scripts/release.mjs v1.0            make the release commit and tag locally, and print what changed
//   node scripts/release.mjs v1.0 --push     also push the tag
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, readdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

class ReleaseError extends Error {}

process.on("uncaughtException", e => { console.error(e instanceof ReleaseError ? e.message : e.stack); process.exit(1); });
const [version, ...rest] = process.argv.slice(2);
const push = rest.includes("--push");
if (!/^v\d+\.\d+(\.\d+)?$/.test(version ?? "")) fail("Usage: node scripts/release.mjs vMAJOR.MINOR[.PATCH] [--push]");

process.chdir(git(["rev-parse", "--show-toplevel"]).trim());
const REPO = "davidwing-alt/software-factory";
const DIRS = [".github/workflows", "templates/target/.github/workflows"];

if (git(["status", "--porcelain"]).trim()) fail("The working tree has uncommitted changes.");
if (git(["rev-parse", "--abbrev-ref", "HEAD"]).trim() !== "main") fail("Release from main.");
if (git(["tag", "--list", version]).trim()) fail(`Tag ${version} already exists.`);

/** The edits a release makes to one workflow file. */
function pin(text, tag) {
  return text
    .replaceAll(new RegExp(`(${REPO.replace("/", "\\/")}/\\.github/workflows/[\\w.-]+\\.yml)@main\\b`, "g"), `$1@${tag}`)
    .replace(/(factory_ref:\s*\{[^}]*default:\s*)main(\s*\})/g, `$1${tag}$2`);
}

const work = mkdtempSync(join(tmpdir(), "factory-release-"));
try {
  git(["worktree", "add", "--detach", work, "HEAD"]);
  const changed = [];
  for (const dir of DIRS) {
    for (const f of readdirSync(join(work, dir)).filter(n => n.endsWith(".yml"))) {
      const p = join(work, dir, f), before = readFileSync(p, "utf8"), after = pin(before, version);
      if (after !== before) { writeFileSync(p, after); changed.push(`${dir}/${f}`); }
    }
  }
  const left = git(["-C", work, "grep", "-nE", `${REPO}/\\.github/workflows/[^ ]+@main|factory_ref:.*default: main`, "--", ...DIRS], { allowFail: true }).trim();
  if (left) fail(`Still pointing at main after pinning:\n${left}`);
  git(["-C", work, "add", "-A"]);
  git(["-C", work, "commit", "-q", "-m", `Release ${version}\n\nPins the factory's workflow links and factory_ref to ${version}.`]);
  git(["-C", work, "tag", "-a", version, "-m", `Software factory ${version}`]);
  console.log(`Tagged ${version} at ${git(["rev-parse", "--short", `${version}^{commit}`]).trim()} (off main at ${git(["rev-parse", "--short", "HEAD"]).trim()}).`);
  console.log(`Pinned ${changed.length} files:\n  ${changed.join("\n  ")}`);
  if (push) { git(["push", "origin", `refs/tags/${version}`]); console.log(`Pushed ${version}.`); }
  else console.log(`Not pushed. Push with: git push origin refs/tags/${version}`);
} finally {
  git(["worktree", "remove", "--force", work], { allowFail: true });
  rmSync(work, { recursive: true, force: true });
}

function git(args, { allowFail = false } = {}) {
  try { return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); }
  catch (e) { if (allowFail) return e.stdout ?? ""; fail(`git ${args.join(" ")}: ${e.stderr || e.message}`); }
}
function fail(msg) { throw new ReleaseError(msg); }
