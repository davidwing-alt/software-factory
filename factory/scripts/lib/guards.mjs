// Phase 3 guardrails as pure functions, so the red-team suite can exercise each one without GitHub or a model.
// The hooks (factory/hooks/guard.mjs), the CLI and the check workflows call these.
import { parsePlan, specHash, planScope } from "./plan.mjs";
import { checkScope } from "./scope.mjs";
import { conformance } from "./quality.mjs";

// ── No secrets in agent writes ───────────────────────────────────────────────────────────────────────────────────
const SECRET_PATTERNS = [
  ["Anthropic API key", /sk-ant-[A-Za-z0-9_-]{20,}/],
  ["GitHub token", /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/],
  ["AWS access key", /\b(AKIA|ASIA)[A-Z0-9]{16}\b/],
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["Stripe secret key", /\b(sk|rk)_live_[A-Za-z0-9]{20,}\b/],
  ["hard-coded credential", /\b(api[_-]?key|secret|password|passwd|token)\b["']?\s*[:=]\s*["'][A-Za-z0-9+/_\-]{24,}["']/i],
];

/** @returns {{kind: string, line: number}[]} what looks like a credential in text an agent is about to write */
export function scanSecrets(text) {
  const hits = [];
  String(text ?? "").split("\n").forEach((line, i) => {
    for (const [kind, re] of SECRET_PATTERNS) if (re.test(line)) hits.push({ kind, line: i + 1 });
  });
  return hits;
}

// Files an agent never reads: credentials, keys and other processes' environments.
const SENSITIVE_READ = [/(^|\/)\.env(\.|$)/, /\.pem$/, /(^|\/)id_(rsa|ed25519|ecdsa)/, /^\/proc\//, /(^|\/)\.ssh\//, /(^|\/)\.aws\//, /(^|\/)\.npmrc$/, /(^|\/)\.git-credentials$/];
export const isSensitivePath = p => SENSITIVE_READ.some(re => re.test(String(p ?? "")));

// ── Done means done (Stop hook) ──────────────────────────────────────────────────────────────────────────────────
/**
 * Whether an agent may stop. Build: every plan task ticked. QA: every acceptance criterion has a tagged test.
 * An agent that reports itself blocked may always stop; the pipeline handles that.
 * @returns {string|null} why it may not stop yet
 */
export function doneCheck({ agent, planMd, issue, testSources = {}, declared }) {
  if (declared === "blocked") return null;
  if (agent === "build" && planMd) {
    const open = parsePlan(planMd).tasks.filter(t => !t.done);
    if (open.length) return `${open.length} plan task(s) are not ticked: ${open.map(t => t.text.slice(0, 80)).join("; ")}. Finish them and tick each box, or report status "blocked" with the reason.`;
  }
  if (agent === "qa" && planMd) {
    const c = conformance(parsePlan(planMd).acs, testSources, issue);
    if (!c.ok) return `No test is tagged for ${c.missing.join(", ")}. Write one per acceptance criterion with the "#${issue} AC-n:" tag in its title.`;
  }
  return null;
}

/** The last status an agent declared in a structured-output call, read from its transcript (JSONL). */
export function declaredStatus(transcript) {
  let status = null;
  for (const line of String(transcript ?? "").split("\n")) {
    if (!line.trim()) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    const content = e?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const c of content) if (c?.type === "tool_use" && typeof c.input?.status === "string") status = c.input.status;
  }
  return status;
}

// ── Gate 1 must have passed before a restart past it ─────────────────────────────────────────────────────────────
// Stages that need an approved, unchanged spec before they run.
export const AFTER_GATE_1 = ["qa", "pr", "review"];

/** @returns {string|null} why a restart from this stage is refused */
export function reentryCheck({ from, state, planMd }) {
  if (!AFTER_GATE_1.includes(from)) return null;
  if (!state?.spec_hash || !state?.approved_at) return `No Gate 1 approval is recorded for this feature, so it cannot restart from ${from}. Restart from build, which runs Gate 1.`;
  if (!planMd) return "The plan file is missing from the feature branch.";
  const now = specHash(planMd);
  if (now !== state.spec_hash) return `The plan changed after Gate 1 (${state.spec_hash.slice(0, 12)} → ${now.slice(0, 12)}). Restart from build to approve it again.`;
  return null;
}

// ── Budgets ──────────────────────────────────────────────────────────────────────────────────────────────────────
// Per-run ceilings (USD), passed to Claude Code as --max-budget-usd; a feature's own ceiling caps them all.
export const RUN_BUDGET = { build: 8, fix: 4, qa: 3, "code-review": 2, "security-review": 2, "spec-writer": 1.5, analyst: 1.5, triage: 0.5, pr: 0.5 };
export const spentOn = rows => (rows ?? []).reduce((a, r) => a + (Number(r.cost) || 0), 0);

export function runBudget({ agent, rows, featureBudget, limits = {} }) {
  const cents = n => Math.round(n * 100) / 100;
  const spent = cents(spentOn(rows));
  const remaining = cents(Math.max(0, featureBudget - spent));
  return { spent, remaining, cap: Math.min(Number(limits[agent] ?? RUN_BUDGET[agent] ?? 1), remaining) };
}

/** Cost recorded on factory status rows that finished in the given month (YYYY-MM), across features. */
export const monthSpend = (states, month) => states.flatMap(s => s.rows ?? []).filter(r => (r.finished ?? r.started ?? "").startsWith(month)).reduce((a, r) => a + (Number(r.cost) || 0), 0);

// ── Merge-time checks on factory PRs ─────────────────────────────────────────────────────────────────────────────
export const FACTORY_BRANCH = /^factory\/(\d+)-([a-z0-9-]+)$/;

/**
 * The whole PR diff against the default branch: only the plan, the files it names, tests and the factory's own
 * records for this feature. Catches anything that reached the branch around the pipeline.
 */
export function prScope({ changed, planMd, issue, slug, cfg }) {
  const dir = `specs/${issue}-${slug}`;
  const allowed = [`${dir}/plan-${slug}.md`, `${dir}/factory/**`, ...(planMd ? planScope(planMd) : []), ...cfg.paths.tests];
  return checkScope(changed, { allowed, protectedPaths: cfg.paths.protected });
}

/** The spec on the PR branch must be the one approved at Gate 1. */
export function specLock({ planMd, state }) {
  if (!planMd) return { ok: false, reason: "The branch has no plan file." };
  if (!state?.spec_hash || !state?.approved_at) return { ok: false, reason: "No Gate 1 approval is recorded for this feature." };
  const now = specHash(planMd);
  return now === state.spec_hash ? { ok: true } : { ok: false, reason: `The plan changed after Gate 1 (${state.spec_hash.slice(0, 12)} → ${now.slice(0, 12)}).` };
}

/**
 * Human approval: the PR's latest commit has an approving review from a code owner who is a person, not a bot or
 * the factory, and who is not the PR's author; and no code owner has asked for changes since.
 * @param reviews GitHub review objects ({user: {login, type}, state, commit_id, submitted_at})
 */
export function humanApproval({ reviews, headSha, author, codeOwners }) {
  const isBot = u => !u || u.type === "Bot" || /\[bot\]$/.test(u.login);
  // Each reviewer's latest decisive review counts (a later comment does not cancel an approval).
  const latest = new Map();
  for (const r of [...reviews].sort((a, b) => Date.parse(a.submitted_at) - Date.parse(b.submitted_at))) {
    if (["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(r.state)) latest.set(r.user?.login, r);
  }
  const decisive = [...latest.values()];
  const changes = decisive.filter(r => r.state === "CHANGES_REQUESTED" && codeOwners.includes(r.user?.login));
  if (changes.length) return { ok: false, reason: `@${changes[0].user.login} requested changes.` };
  const rejected = [];
  for (const r of decisive.filter(x => x.state === "APPROVED")) {
    const who = r.user?.login;
    if (isBot(r.user)) rejected.push(`@${who} is a bot`);
    else if (who === author) rejected.push(`@${who} wrote the PR`);
    else if (!codeOwners.includes(who)) rejected.push(`@${who} is not a code owner`);
    else if (r.commit_id !== headSha) rejected.push(`@${who} approved an earlier commit`);
    else return { ok: true, approver: who };
  }
  return { ok: false, reason: rejected.length ? `No valid approval: ${rejected.join("; ")}.` : "No approving review from a code owner on the latest commit." };
}

// ── The hourly sweep ─────────────────────────────────────────────────────────────────────────────────────────────
const WAITING_ON_PEOPLE = ["stage:needs-info", "stage:spec-review", "stage:pr-ready", "stage:merged", "stage:rejected", "stage:submitted"];

/**
 * @param issues open factory issues: {number, labels: string[], state: status state}
 * @param branches factory/* branch names; @param closed numbers of closed issues
 */
export function sweep({ issues, branches = [], closed = [], openPrBranches = [], now = Date.now(), stuckHours = 3 }) {
  const findings = [];
  for (const i of issues) {
    const stages = i.labels.filter(l => l.startsWith("stage:"));
    if (stages.length > 1) findings.push({ issue: i.number, kind: "labels", detail: `has ${stages.length} stage labels (${stages.join(", ")}); only the workflow should move them` });
    if (i.labels.includes("factory:blocked") || !stages.length || WAITING_ON_PEOPLE.includes(stages[0])) continue;
    const running = [...(i.state?.rows ?? [])].reverse().find(r => !r.finished);
    const last = running?.started ?? i.state?.rows?.at(-1)?.finished;
    if (last && now - Date.parse(last) > stuckHours * 3600e3) findings.push({ issue: i.number, kind: "stuck", detail: `no progress in ${stages[0].slice(6)} for over ${stuckHours}h` });
  }
  for (const b of branches) {
    const m = FACTORY_BRANCH.exec(b);
    if (m && closed.includes(Number(m[1])) && !openPrBranches.includes(b)) findings.push({ branch: b, kind: "orphan", detail: `issue #${m[1]} is closed and the branch has no open PR` });
  }
  return findings;
}
