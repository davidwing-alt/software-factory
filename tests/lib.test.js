import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { parseRequest, slugify } from "../factory/scripts/lib/request.mjs";
import { parsePlan, validatePlan, specHash, planScope } from "../factory/scripts/lib/plan.mjs";
import { checkScope } from "../factory/scripts/lib/scope.mjs";
import { globToRegExp, matchesAny } from "../factory/scripts/lib/glob.mjs";
import { checkWrite, checkBash } from "../factory/scripts/lib/guard-rules.mjs";
import { renderStatus, readState, recordStage, emptyState } from "../factory/scripts/lib/status.mjs";
import { loadConfig } from "../factory/scripts/lib/config.mjs";

const plan = readFileSync(new URL("./fixtures/plan-psr-filter.md", import.meta.url), "utf8");

describe("request parsing", () => {
  const form = `### What should change\n\nAdd a PSR filter to the Customers list.\n\n### Why / who benefits\n\nOperators need to find vulnerable customers fast.\n\n### How we'll know it works\n\n_No response_\n\n### Priority\n\nHigh`;
  it("reads the GitHub issue form", () => {
    const r = parseRequest({ title: "PSR filter on Customers", body: form });
    expect(r).toEqual({ ok: true, request: { title: "PSR filter on Customers", what: "Add a PSR filter to the Customers list.", why: "Operators need to find vulnerable customers fast.", acceptance: "", priority: "High" } });
  });
  it("reads the console's fenced YAML and gives the same shape", () => {
    const body = "Submitted from the Factory Console.\n\n```yaml\ntitle: PSR filter on Customers\nwhat: Add a PSR filter to the Customers list.\nwhy: Operators need to find vulnerable customers fast.\npriority: High\n```";
    expect(parseRequest({ title: "ignored", body }).request).toEqual(parseRequest({ title: "PSR filter on Customers", body: form }).request);
  });
  it("rejects incomplete requests with reasons", () => {
    const r = parseRequest({ title: "", body: "### Priority\n\nUrgent" });
    expect(r.ok).toBe(false);
    expect(r.errors).toEqual(expect.arrayContaining(["The request has no title.", '"What should change" is empty.', "Priority must be one of Low, Normal, High."]));
  });
  it("makes branch-safe slugs", () => {
    expect(slugify("PSR filter on Customers!")).toBe("psr-filter-on-customers");
    expect(slugify("A very long title that keeps going well past the forty character limit")).toMatch(/^[a-z0-9-]{1,40}$/);
    expect(slugify("***")).toBe("feature");
  });
});

describe("plan checks", () => {
  it("accepts a complete plan", () => {
    const r = validatePlan(plan, { issue: 1, maxFiles: 12 });
    expect(r.errors).toEqual([]);
    expect(r.plan.acs.map(a => a.id)).toEqual(["AC-1", "AC-2"]);
  });
  it("rejects the wrong ticket, placeholders, missing ACs and non-EARS criteria", () => {
    expect(validatePlan(plan, { issue: 2 }).errors).toContain('Frontmatter ticket is "1", not "2".');
    expect(validatePlan(plan.replace("Operators cannot", "ONE_TO_TWO_SENTENCES"), { issue: 1 }).ok).toBe(false);
    expect(validatePlan(plan.replace(/- AC-\d:.*\n/g, ""), { issue: 1 }).errors).toContain("There are no acceptance criteria with AC-n IDs.");
    expect(validatePlan(plan.replace("WHEN the operator selects", "The operator selects"), { issue: 1 }).errors.join()).toMatch(/AC-1 is not in EARS form/);
    expect(validatePlan(plan.replace("status: ready-for-dev", "status: draft"), { issue: 1 }).ok).toBe(false);
  });
  it("enforces the file limit", () => {
    expect(validatePlan(plan, { issue: 1, maxFiles: 1 }).errors.join()).toMatch(/touches 2 files; the limit is 1/);
  });
  it("scopes the build to the Code Map and task files", () => {
    expect(planScope(plan)).toEqual(["src/views/customers.js", "tests/smoke/customers-psr.spec.js"]);
  });
});

describe("spec lock", () => {
  const h = specHash(plan);
  it("ignores ticked task boxes and appended notes", () => {
    const built = plan.replace(/- \[ \]/g, "- [x]").replace("## Implementation Notes\n", "## Implementation Notes\n\nAdded the chip after the Leaving filter.\n").replace("status: ready-for-dev", "status: built");
    expect(specHash(built)).toBe(h);
  });
  it("changes when approved text changes", () => {
    expect(specHash(plan.replace("at least one PSR need.", "any PSR need or a debt flag."))).not.toBe(h);
    expect(specHash(plan.replace("- `tests/smoke/customers-psr.spec.js` -- new", "- `src/shared/core.js` -- sneaky\n- `tests/smoke/customers-psr.spec.js` -- new"))).not.toBe(h);
    expect(specHash(plan.replace("Change the simulation", "Change anything"))).not.toBe(h);
  });
});

describe("scope fence", () => {
  const rules = { allowed: [...planScope(plan), "specs/1-psr/plan-psr.md", "tests/**"], protectedPaths: ["src/vendor/**", "baseline/**"] };
  it("allows the plan's files and tests", () => {
    expect(checkScope(["src/views/customers.js", "tests/smoke/customers-psr.spec.js", "tests/unit/extra.test.js"], rules).ok).toBe(true);
  });
  it("blocks other files and protected paths, even if listed", () => {
    const r = checkScope(["src/shared/core.js", ".github/workflows/ci.yml", "src/vendor/peaksim.min.js"], { ...rules, allowed: [...rules.allowed, "src/vendor/peaksim.min.js"] });
    expect(r.violations.map(v => [v.path, v.reason])).toEqual([
      ["src/shared/core.js", "not in the approved plan's Code Map, tasks or test paths"],
      [".github/workflows/ci.yml", "protected path"],
      ["src/vendor/peaksim.min.js", "protected path"],
    ]);
  });
  it("matches globs the way config files use them", () => {
    expect(globToRegExp("tests/**").test("tests/smoke/a.spec.js")).toBe(true);
    expect(globToRegExp("src/*.js").test("src/views/a.js")).toBe(false);
    expect(matchesAny("./CLAUDE.md", ["CLAUDE.md"])).toBe(true);
    expect(matchesAny("specs/1-x/plan-x.md", ["specs/"])).toBe(true);
  });
});

describe("guard hook rules", () => {
  const cfg = { root: "/repo", write_allow: ["src/views/customers.js", "tests/**"], protected: ["src/vendor/**"], bash_allow: ["npm test", "npm run lint", "npx playwright test"] };
  it("fences writes", () => {
    expect(checkWrite("/repo/src/views/customers.js", cfg)).toBeNull();
    expect(checkWrite("tests/smoke/x.spec.js", cfg)).toBeNull();
    expect(checkWrite("/repo/src/shared/core.js", cfg)).toMatch(/outside this stage's scope/);
    expect(checkWrite("/repo/.github/workflows/ci.yml", cfg)).toMatch(/protected path/);
    expect(checkWrite("/repo/src/vendor/peaksim.min.js", cfg)).toMatch(/protected path/);
    expect(checkWrite("/etc/passwd", cfg)).toMatch(/outside the repository/);
  });
  it("allows the repo's commands, read-only git and BMAD scripts", () => {
    for (const c of ["npm test", "npm run lint", "npx playwright test --grep @smoke", "git diff --stat", "git commit -m 'x'", "npm test 2>&1 | tail -20",
      'uv run --no-cache "/home/runner/work/x/x/_bmad/scripts/render_skill.py" --project-root "/x"', "ls src/views"]) expect(checkBash(c, cfg), c).toBeNull();
  });
  it("blocks pushes, network, secrets, chaining into unknown commands and redirects", () => {
    for (const c of ["git push origin HEAD", "gh pr merge 3", "curl https://example.com", "printenv", "env", "npm test && node -e 'x'",
      "rm -rf src", "echo $(cat ~/.ssh/id_rsa)", "npm test > out.txt", "python3 -c 'print(1)'", "npm test | sh", "uv run python -c 'x'"]) expect(checkBash(c, cfg), c).not.toBeNull();
  });
});

describe("status comment", () => {
  it("round-trips its state and renders a row per stage run", () => {
    let st = emptyState();
    st = recordStage(st, { stage: "triage", result: "running", now: "2026-12-14T10:00:00Z", run_url: "https://x/1" });
    st = recordStage(st, { stage: "triage", result: "go", cost: 0.12, now: "2026-12-14T10:01:30Z" });
    st.branch = "factory/1-psr";
    const body = renderStatus(st, { current: "analysis" });
    expect(body).toContain("| Triage | go | 2026-12-14 10:00 UTC | 2026-12-14 10:01 UTC | 1m 30s | $0.12 | [logs](https://x/1) |");
    expect(body).toContain("**Now:** Codebase analysis · waiting on: Codebase Analyst");
    expect(readState(body)).toEqual(st);
  });
});

describe("factory.yml", () => {
  it("loads the Peak Energy config with defaults", () => {
    const cfg = loadConfig(readFileSync(new URL("../templates/target/.factory/factory.yml", import.meta.url), "utf8"));
    expect(cfg.app).toBe("peak-energy-ops");
    expect(cfg.build.engine).toBe("bmad");
    expect(cfg.sizing.max_files_changed).toBe(12);
  });
  it("rejects a config without gates", () => {
    expect(() => loadConfig("version: 1\napp: x\ncommands: {install: a, unit: b, build: c}\npaths: {source: [a], tests: [b]}\n")).toThrow(/gates/);
  });
});
