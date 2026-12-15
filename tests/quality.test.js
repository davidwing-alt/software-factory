import { describe, it, expect } from "vitest";
import { selectChecks, conformance, decide, renderFindings, acTag } from "../factory/scripts/lib/quality.mjs";
import { checkBash, splitOutsideQuotes } from "../factory/scripts/lib/guard-rules.mjs";

const cfg = {
  commands: { install: "npm ci", lint: "npm run lint", unit: "npm test", e2e_smoke: "npm run test:smoke", build: "npm run build",
    e2e_smoke_view: 'npx playwright test --grep "{grep}"' },
  paths: { tests: ["tests/**"] },
  qa_tiers: [
    { when: ["src/views/**"], run: ["lint", "unit", "e2e_smoke_view"] },
    { when: ["src/shared/**"], run: ["lint", "unit", "e2e_smoke"] },
    { when: ["*.md"], run: ["lint", "build"] },
  ],
  views: { "src/views/customers.js": ["customers", "journeys"] },
};

describe("right-sized checks", () => {
  it("runs one view's smoke tests plus the feature's AC tests for a view change", () => {
    const s = selectChecks(["src/views/customers.js", "tests/smoke/x.spec.js", "specs/2-x/plan-x.md"], cfg, { issue: 2 });
    expect(s.commands.map(c => c.key)).toEqual(["lint", "unit", "e2e_smoke_view"]);
    expect(s.commands[2].command).toBe('npx playwright test --grep "@smoke view (customers|journeys) |#2 AC-"');
  });
  it("runs the full smoke suite for shared code, and never both smoke commands", () => {
    const s = selectChecks(["src/views/customers.js", "src/shared/core.js"], cfg, { issue: 2 });
    expect(s.commands.map(c => c.key)).toEqual(["lint", "unit", "e2e_smoke"]);
  });
  it("runs everything for a file no tier covers", () => {
    expect(selectChecks(["scripts/build.mjs"], cfg, { issue: 2 }).keys).toEqual(expect.arrayContaining(["lint", "unit", "e2e_smoke"]));
  });
  it("still proves the AC tests when only tests changed", () => {
    const s = selectChecks(["tests/smoke/x.spec.js"], cfg, { issue: 7 });
    expect(s.commands.find(c => c.key === "e2e_smoke_view").command).toBe('npx playwright test --grep "#7 AC-"');
  });
  it("falls back to the full smoke command when the repo has no per-view command", () => {
    const { e2e_smoke_view, ...commands } = cfg.commands;
    const s = selectChecks(["src/views/customers.js"], { ...cfg, commands }, { issue: 2 });
    expect(s.commands.find(c => c.key === "e2e_smoke_view").command).toBe("npm run test:smoke");
  });
});

describe("spec conformance", () => {
  const acs = [{ id: "AC-1" }, { id: "AC-2" }];
  it("maps each AC to the test files that carry its tag", () => {
    const r = conformance(acs, { "tests/a.spec.js": `test("@smoke ${acTag(3, "AC-1")} shows it")`, "tests/b.spec.js": `test("${acTag(3, "AC-2")} hides it")` }, 3);
    expect(r).toEqual({ ok: true, missing: [], map: [{ ac: "AC-1", files: ["tests/a.spec.js"] }, { ac: "AC-2", files: ["tests/b.spec.js"] }] });
  });
  it("does not count another feature's AC tags", () => {
    const r = conformance(acs, { "tests/a.spec.js": `test("#9 AC-1: other feature")`, "tests/b.spec.js": `test("#3 AC-2: ok")` }, 3);
    expect(r.missing).toEqual(["AC-1"]);
  });
});

describe("quality verdict", () => {
  const green = { checks: [{ command: "npm test", passed: true }], conformance: { ok: true, missing: [], map: [] }, dependency_review: "success" };
  const code = (findings = [], plan_alignment = []) => ({ summary: "", findings, plan_alignment });
  const sec = (findings = []) => ({ summary: "", findings });
  const f = (severity, confidence = 90) => ({ severity, confidence, category: "bug", file: "a.js", line: 1, title: `${severity} thing`, detail: "d", fix: "x" });

  it("passes with green checks and no blocking findings", () => {
    const q = decide({ verify: green, code: code([f("P2"), f("P3")]), security: sec([f("medium"), f("low")]), pass: 0 });
    expect(q.verdict).toBe("pass");
    expect(q.medium.map(m => m.severity)).toEqual(["P2", "medium"]);
    expect(q.low.map(m => m.severity)).toEqual(["P3", "low"]);
  });
  it("loops on a failed check, a missing AC test or a dependency problem", () => {
    expect(decide({ verify: { ...green, checks: [{ command: "npm test", passed: false, tail: "1 failed" }] }, pass: 0 }).verdict).toBe("fix");
    expect(decide({ verify: { ...green, conformance: { ok: false, missing: ["AC-2"], map: [] } }, pass: 0 }).blocking[0].title).toBe("AC-2 has no test");
    expect(decide({ verify: { ...green, dependency_review: "failure" }, code: code(), security: sec(), pass: 0 }).verdict).toBe("fix");
  });
  it("reports a dependency review that could not run without blocking", () => {
    const q = decide({ verify: { ...green, dependency_review: "error" }, code: code(), security: sec(), pass: 0 });
    expect(q.verdict).toBe("pass");
    expect(q.medium[0].title).toBe("Dependency review could not run");
  });
  it("loops on a confident P0/P1, an unimplemented AC or a high security finding", () => {
    expect(decide({ verify: green, code: code([f("P1", 85)]), security: sec(), pass: 0 }).verdict).toBe("fix");
    expect(decide({ verify: green, code: code([], [{ ac: "AC-1", implemented: false, evidence: "no handler" }]), security: sec(), pass: 0 }).verdict).toBe("fix");
    expect(decide({ verify: green, code: code(), security: sec([f("high")]), pass: 0 }).verdict).toBe("fix");
  });
  it("does not loop on a P1 the reviewer is unsure of; it goes to the human instead", () => {
    const q = decide({ verify: green, code: code([f("P1", 60)]), security: sec(), pass: 0 });
    expect(q.verdict).toBe("pass");
    expect(q.medium).toHaveLength(1);
  });
  it("blocks when the last fix pass still has blocking items", () => {
    expect(decide({ verify: green, code: code(), security: sec([f("high")]), pass: 2, maxPass: 2 }).verdict).toBe("blocked");
  });
  it("renders a PR summary with the verdict and the findings", () => {
    const q = { ...decide({ verify: green, code: code([f("P2")]), security: sec([f("high")]), pass: 1 }), checks: green.checks };
    const md = renderFindings(q, { runUrl: "https://x/run" });
    expect(md).toContain("Factory quality pass 2: 🔁 Sent back");
    expect(md).toContain("| security | high | `a.js:1` | high thing: d |");
    expect(md).toContain("**For the human reviewer**");
  });
});

describe("guard: shell parsing", () => {
  const g = { bash_allow: ["npx playwright test", "npm run build", "npx vitest run"] };
  it("keeps quoted pipes and separators inside one command", () => {
    expect(splitOutsideQuotes('a --grep "x|y" | head', ["|"])).toEqual(['a --grep "x|y"', "head"]);
    expect(checkBash('npm run build && npx playwright test --grep "@smoke view (a|b) |#2 AC-"', g)).toBeNull();
  });
  it("still blocks chained, backgrounded and redirected commands", () => {
    expect(checkBash("npx vitest run & node evil.js", g)).toMatch(/not on this repo's command allowlist/);
    expect(checkBash("npx vitest run &> out.txt", g)).toMatch(/Redirecting/);
    expect(checkBash("npx vitest run | sh", g)).toMatch(/may follow a pipe/);
    expect(checkBash("git merge main", g)).toMatch(/not allowed/);
  });
  it("allows stderr merging and read-only git for reviewers", () => {
    expect(checkBash("npx vitest run 2>&1 | tail -5", g)).toBeNull();
    expect(checkBash("git merge-base origin/main HEAD", { bash_allow: [] })).toBeNull();
    expect(checkBash("git diff HEAD --stat", { bash_allow: [] })).toBeNull();
  });
});
