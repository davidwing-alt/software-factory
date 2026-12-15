// What the console shows, derived only from GitHub: the issue, its labels and the factory's status comment.
// Pure functions, so the tests can check the tracker's view of a feature without a network.
import { STAGES } from "../../factory/scripts/lib/stages.mjs";
import { readState } from "../../factory/scripts/lib/status.mjs";

export const STATUS_MARK = "<!-- factory-status -->";

// The stepper: the main path a feature walks. Needs-info, fixing and rejected show as states of a step.
export const STEPS = ["submitted", "triage", "analysis", "spec", "spec-review", "build", "qa", "review", "pr-ready", "merged"];
const STEP_OF = { "needs-info": "triage", fixing: "qa", rejected: "triage" };
const PEOPLE = new Set(["needs-info", "spec-review", "pr-ready"]);

/**
 * @param issue a GitHub issue (REST shape)
 * @param statusBody the factory status comment's body, or null
 * @param repo "owner/name"
 */
export function toFeature(issue, statusBody, repo, now = Date.now()) {
  const labels = issue.labels.map(l => (typeof l === "string" ? l : l.name));
  const state = readState(statusBody ?? "");
  const stageLabel = labels.filter(l => l.startsWith("stage:"));
  const stage = stageLabel.length === 1 ? stageLabel[0].slice(6) : stageLabel.length ? "conflict" : labels.includes("factory:submitted") ? "submitted" : "unknown";
  const meta = STAGES.find(s => s.id === stage);
  const blocked = labels.includes("factory:blocked");
  // Time in stage: since the latest row for the current stage started, or the last change we know of.
  const row = [...state.rows].reverse().find(r => r.stage === stage || (stage === "pr-ready" && r.stage === "pr-ready"));
  const since = row?.started ?? state.rows.at(-1)?.finished ?? issue.updated_at;
  const lastRun = [...state.rows].reverse().find(r => r.run_url)?.run_url ?? null;
  const slug = state.branch?.replace(/^factory\/\d+-/, "") ?? null;
  return {
    key: `${repo}#${issue.number}`, repo, number: issue.number, title: issue.title, url: issue.html_url, author: issue.user?.login ?? null,
    open: issue.state === "open", created_at: issue.created_at, updated_at: issue.updated_at,
    stage, stage_name: meta?.name ?? (stage === "conflict" ? `Two stage labels (${stageLabel.join(", ")})` : "Not started"),
    step: STEPS.indexOf(STEP_OF[stage] ?? stage), waiting_on: blocked ? "A person: the feature is blocked" : meta?.who ?? "—",
    on_people: blocked || PEOPLE.has(stage), blocked, blocked_reason: state.blocked, over_budget: state.over_budget ?? null,
    since, in_stage_ms: since ? Math.max(0, now - Date.parse(since)) : null,
    branch: state.branch, pr: state.pr, spec_path: slug ? `specs/${issue.number}-${slug}/plan-${slug}.md` : null,
    spec_hash: state.spec_hash, approved_by: state.approved_by, approved_at: state.approved_at,
    last_run: lastRun, rows: state.rows, spend: spend(state.rows),
    priority: /priority:\s*(Low|Normal|High)/i.exec(issue.body ?? "")?.[1] ?? /###\s*Priority\s+(Low|Normal|High)/i.exec(issue.body ?? "")?.[1] ?? null,
  };
}

export const spend = rows => Math.round((rows ?? []).reduce((a, r) => a + (Number(r.cost) || 0), 0) * 100) / 100;

/** Spend per repo and month, from every feature's rows, against each repo's budgets. */
export function spendReport(features, budgets) {
  const months = {};
  for (const f of features) for (const r of f.rows) {
    if (!(Number(r.cost) > 0)) continue;
    const m = (r.finished ?? r.started ?? "").slice(0, 7);
    const k = `${f.repo}|${m}`;
    months[k] ??= { repo: f.repo, month: m, spent: 0, features: new Set() };
    months[k].spent += Number(r.cost);
    months[k].features.add(f.number);
  }
  const byMonth = Object.values(months).map(x => ({ repo: x.repo, month: x.month, spent: Math.round(x.spent * 100) / 100, features: x.features.size,
    budget: budgets[x.repo]?.monthly_budget_usd ?? null })).sort((a, b) => b.month.localeCompare(a.month) || a.repo.localeCompare(b.repo));
  const byFeature = features.filter(f => f.spend > 0).map(f => ({ key: f.key, repo: f.repo, number: f.number, title: f.title, url: f.url, spent: f.spend,
    budget: budgets[f.repo]?.feature_budget_usd ?? null, over_budget: f.over_budget })).sort((a, b) => b.spent - a.spent);
  return { byMonth, byFeature };
}

/** The issue body the console writes: a fenced YAML block, the shape the factory's request parser reads first. */
export function issueBody(req, submitter) {
  const yamlStr = s => JSON.stringify(String(s ?? "").trim());
  return [
    `Submitted from the Factory Console by @${submitter}.`, "",
    "```yaml",
    `title: ${yamlStr(req.title)}`, `what: ${yamlStr(req.what)}`, `why: ${yamlStr(req.why)}`,
    `acceptance: ${yamlStr(req.acceptance)}`, `priority: ${req.priority}`,
    "```",
  ].join("\n");
}

/** Validates the intake form. @returns {string[]} errors */
export function checkIntake(req, repos) {
  const errors = [];
  if (!repos.includes(req.repo)) errors.push("Choose an onboarded app.");
  if (!String(req.title ?? "").trim()) errors.push("Title is required.");
  if (String(req.title ?? "").length > 80) errors.push("Title must be 80 characters or fewer.");
  if (!String(req.what ?? "").trim()) errors.push("“What should change” is required.");
  if (!String(req.why ?? "").trim()) errors.push("“Why / who benefits” is required.");
  if (!["Low", "Normal", "High"].includes(req.priority)) errors.push("Priority must be Low, Normal or High.");
  for (const k of ["what", "why", "acceptance"]) if (String(req[k] ?? "").length > 4000) errors.push(`“${k}” is too long (4,000 characters at most).`);
  return errors;
}

/** Which feature a webhook event is about, if any. */
export function eventTarget(event, payload) {
  const repo = payload?.repository?.full_name;
  if (!repo) return null;
  if (event === "issues" || event === "issue_comment") return payload.issue?.pull_request ? prTarget(repo, payload.issue?.title, null) : { repo, number: payload.issue?.number };
  if (event === "pull_request" || event === "pull_request_review") return prTarget(repo, null, payload.pull_request?.head?.ref);
  if (event === "workflow_run" || event === "workflow_job") {
    const t = prTarget(repo, null, payload.workflow_run?.head_branch ?? payload.workflow_job?.head_branch);
    return t ?? { repo, number: null }; // a run on the default branch: refresh the repo's open features
  }
  if (event === "deployment" || event === "deployment_status") return { repo, number: null };
  return null;
}
function prTarget(repo, _title, ref) {
  const m = /^factory\/(\d+)-/.exec(ref ?? "");
  return m ? { repo, number: Number(m[1]) } : null;
}
