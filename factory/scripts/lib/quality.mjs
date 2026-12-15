// Phase 2 quality gates, as pure functions: which checks a change needs (right-sized QA), whether every acceptance
// criterion has a test (spec conformance), and what the review findings mean (pass, fix or blocked).
import { matchesAny } from "./glob.mjs";

const FULL = ["lint", "unit", "e2e_smoke"];

/** A test title must carry this tag for an acceptance criterion to count as tested, e.g. "@smoke #12 AC-3: ...". */
export const acTag = (issue, acId) => `#${issue} ${acId}:`;

/**
 * Chooses the checks for a change from factory.yml's qa_tiers. Each changed file picks the first tier whose `when`
 * globs match; a file no tier covers runs everything. Test files and the factory's spec folder never escalate the
 * tier: the feature's own tests always run through the AC grep.
 * @returns {{ keys: string[], commands: {key: string, command: string}[], grep: string }}
 */
export function selectChecks(changed, cfg, { issue }) {
  const tiers = cfg.qa_tiers ?? [];
  const keys = new Set(["lint"]);
  const views = new Set();
  for (const f of changed) {
    if (f.startsWith("specs/") || matchesAny(f, cfg.paths?.tests ?? [])) continue;
    const tier = tiers.find(t => matchesAny(f, t.when));
    for (const k of tier ? tier.run : FULL) keys.add(k);
    for (const v of cfg.views?.[f] ?? []) views.add(v);
  }
  if (keys.has("e2e_smoke")) keys.delete("e2e_smoke_view");
  // Always prove the feature's own acceptance-criteria tests, even when only tests changed.
  if (!keys.has("e2e_smoke")) keys.add("e2e_smoke_view");
  keys.add("unit");

  const viewPart = views.size ? `@smoke view (${[...views].join("|")}) ` : null;
  const grep = [viewPart, `#${issue} AC-`].filter(Boolean).join("|");
  const commands = [];
  for (const key of ["lint", "unit", "e2e_smoke_view", "e2e_smoke", "build"]) {
    if (!keys.has(key)) continue;
    let command = cfg.commands?.[key];
    if (key === "e2e_smoke_view") command = cfg.commands?.e2e_smoke_view ? cfg.commands.e2e_smoke_view.replace("{grep}", grep) : cfg.commands?.e2e_smoke;
    if (command) commands.push({ key, command });
  }
  return { keys: [...keys], commands, grep };
}

/**
 * Spec conformance: every acceptance criterion needs at least one test whose title carries its tag.
 * @param acs [{id, text}] from the plan; @param sources {path: fileText} of the repo's test files
 */
export function conformance(acs, sources, issue) {
  const map = acs.map(ac => {
    const tag = acTag(issue, ac.id);
    const files = Object.entries(sources).filter(([, text]) => text.includes(tag)).map(([p]) => p);
    return { ac: ac.id, files };
  });
  return { ok: map.every(m => m.files.length > 0), missing: map.filter(m => !m.files.length).map(m => m.ac), map };
}

const P_BLOCKING = new Set(["P0", "P1"]);

/**
 * What one quality pass means. Blocking: any failed deterministic check, any missing AC test, a P0/P1 code finding
 * the reviewer is at least 80% sure of, an acceptance criterion the reviewer found unimplemented, or a high security
 * finding. Medium findings go to the human in the PR body; low ones stay as comments.
 */
export function decide({ verify, code, security, pass, maxPass = 2 }) {
  const blocking = [], medium = [], low = [];
  for (const c of verify?.checks ?? []) if (!c.passed) blocking.push({ source: "check", title: `\`${c.command}\` failed`, detail: c.tail ?? "" });
  if (verify?.dependency_review === "failure") blocking.push({ source: "check", title: "Dependency review failed", detail: "A dependency with a known vulnerability or a disallowed licence was added." });
  if (verify?.dependency_review === "error") medium.push({ source: "check", title: "Dependency review could not run", detail: "Check the dependency graph setting and the job's permissions; dependencies were not reviewed." });
  for (const ac of verify?.conformance?.missing ?? []) blocking.push({ source: "conformance", title: `${ac} has no test`, detail: `Name a test after it: "${ac}: ..." with the issue tag.` });
  for (const f of code?.findings ?? []) {
    const item = { source: "code", ...f };
    if (P_BLOCKING.has(f.severity) && f.confidence >= 80) blocking.push(item);
    else if (f.severity === "P2" || P_BLOCKING.has(f.severity)) medium.push(item);
    else low.push(item);
  }
  for (const a of code?.plan_alignment ?? []) if (!a.implemented) blocking.push({ source: "plan", title: `${a.ac} is not implemented`, detail: a.evidence });
  for (const f of security?.findings ?? []) {
    const item = { source: "security", ...f };
    if (f.severity === "high") blocking.push(item);
    else if (f.severity === "medium") medium.push(item);
    else low.push(item);
  }
  const verdict = blocking.length ? (pass >= maxPass ? "blocked" : "fix") : "pass";
  return { pass, verdict, blocking, medium, low };
}

const esc = s => String(s ?? "").replace(/\|/g, "\\|").replace(/\n+/g, " ").slice(0, 300);
const where = f => (f.file ? `\`${f.file}${f.line ? `:${f.line}` : ""}\`` : "");

/** The review summary posted on the PR after each pass. */
export function renderFindings(q, { runUrl } = {}) {
  const head = { pass: "✅ Passed: no blocking findings", fix: "🔁 Sent back to the build agent to fix", blocked: "⛔ Blocked: still failing after the last fix pass" }[q.verdict];
  const lines = ["<!-- factory-review -->", `### Factory quality pass ${q.pass + 1}: ${head}`, ""];
  if (q.checks?.length) {
    lines.push("**Checks** (chosen by what the change touches):", "");
    for (const c of q.checks) lines.push(`- ${c.passed ? "✅" : "❌"} \`${c.command}\`${c.seconds != null ? ` (${c.seconds}s)` : ""}`);
    lines.push("");
  }
  const table = (title, items) => {
    if (!items.length) return;
    lines.push(`**${title}**`, "", "| Source | Severity | Where | Finding |", "| --- | --- | --- | --- |");
    for (const f of items) lines.push(`| ${f.source} | ${f.severity ?? ""} | ${where(f)} | ${esc(f.title)}${f.detail ? `: ${esc(f.detail)}` : ""} |`);
    lines.push("");
  };
  table("Blocking", q.blocking);
  table("For the human reviewer", q.medium);
  table("Minor", q.low);
  if (runUrl) lines.push(`[Factory run](${runUrl})`);
  return lines.join("\n");
}
