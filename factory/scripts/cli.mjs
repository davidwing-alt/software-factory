#!/usr/bin/env node
// The factory's orchestration steps, called by the workflows: node factory/scripts/cli.mjs <command> [--flag value]
// Every decision about what happens next is made here or in the workflow YAML, never by an agent.
import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync, copyFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./lib/config.mjs";
import { parseRequest, slugify } from "./lib/request.mjs";
import { validatePlan, specHash, planScope, parsePlan } from "./lib/plan.mjs";
import { checkScope } from "./lib/scope.mjs";
import { validate } from "./lib/schema.mjs";
import { STAGES, FLAG_LABELS, ENTRY_POINTS, stageLabel } from "./lib/stages.mjs";
import { loadStatus, saveStatus, recordStage } from "./lib/status.mjs";
import { github } from "./lib/github.mjs";
import { matchesAny } from "./lib/glob.mjs";
import { selectChecks, conformance, decide, renderFindings } from "./lib/quality.mjs";
import { reentryCheck, runBudget, spentOn, monthSpend, prScope, specLock, humanApproval, sweep, FACTORY_BRANCH, AFTER_GATE_1 } from "./lib/guards.mjs";

const FACTORY = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const env = process.env;
const TARGET = resolve(env.TARGET_DIR ?? ".");
const RUN_DIR = resolve(env.RUN_DIR ?? join(env.RUNNER_TEMP ?? "/tmp", "factory-run"));
const RUN_URL = env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : null;

const [cmd, ...rest] = process.argv.slice(2);
const flags = {};
for (let i = 0; i < rest.length; i++) if (rest[i].startsWith("--")) flags[rest[i].slice(2)] = rest[i + 1]?.startsWith("--") || rest[i + 1] == null ? "true" : rest[++i];

const out = (key, value) => {
  const v = typeof value === "string" ? value : JSON.stringify(value);
  if (!env.GITHUB_OUTPUT) { console.log(`${key}=${v}`); return; }
  const d = `EOF_${Math.random().toString(36).slice(2)}`;
  appendFileSync(env.GITHUB_OUTPUT, `${key}<<${d}\n${v}\n${d}\n`);
};
const readJson = p => JSON.parse(readFileSync(p, "utf8"));
const writeJson = (p, v) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(v, null, 2) + "\n"); };
const config = () => loadConfig(readFileSync(join(TARGET, ".factory/factory.yml"), "utf8"));
const specDir = (issue, slug) => `specs/${issue}-${slug}`;
const planPath = (issue, slug) => `${specDir(issue, slug)}/plan-${slug}.md`;
const fail = msg => { console.error(`::error::${msg}`); process.exit(1); };
const git = (...a) => execFileSync("git", a, { cwd: TARGET, encoding: "utf8" }).trim();
// The default branch as the agents and checks compare against it (the checkout fetches full history).
const baseRef = () => `origin/${env.DEFAULT_BRANCH || "main"}`;
const changedFiles = () => git("diff", "--name-only", `${baseRef()}...HEAD`).split("\n").filter(Boolean);
// The plan's acceptance criteria, for conformance and alignment checks.
const planAcs = (issue, slug) => parsePlan(readFileSync(join(TARGET, planPath(issue, slug)), "utf8")).acs;

// The scope fence for a patch: every changed path must be allowed for this kind of change.
function scopeCheck(mode, changed, issue, slug) {
  const cfg = config();
  const plan = planPath(issue, slug);
  let allowed;
  if (mode === "spec") allowed = [plan];
  else if (mode === "qa") allowed = [...cfg.paths.tests];
  else if (mode === "build" || mode === "fix") allowed = [plan, ...planScope(readFileSync(join(TARGET, plan), "utf8")), ...cfg.paths.tests];
  else fail("--mode must be spec, build, fix or qa");
  if (!changed.length && mode !== "qa" && mode !== "fix") fail(`The ${mode} agent changed no files.`);
  if (mode === "build" && changed.length > cfg.sizing.max_files_changed + cfg.paths.tests.length + 1) fail(`The build changed ${changed.length} files, over the limit.`);
  const res = checkScope(changed, { allowed, protectedPaths: cfg.paths.protected });
  if (!res.ok) fail(`Scope fence: ${res.violations.map(v => `${v.path} (${v.reason})`).join("; ")}`);
  console.log(`scope ok (${mode}): ${changed.join(", ") || "no files"}`);
}

async function moveLabel(gh, issue, to, { clearBlocked = true } = {}) {
  const labels = (await gh.get(`/{repo}/issues/${issue}`)).labels.map(l => l.name);
  for (const l of labels) if (l.startsWith("stage:") && l !== stageLabel(to)) await gh.del(`/{repo}/issues/${issue}/labels/${encodeURIComponent(l)}`).catch(() => {});
  if (clearBlocked && labels.includes("factory:blocked")) await gh.del(`/{repo}/issues/${issue}/labels/factory%3Ablocked`).catch(() => {});
  if (!labels.includes(stageLabel(to))) await gh.post(`/{repo}/issues/${issue}/labels`, { labels: [stageLabel(to)] });
}

async function updateStatus(gh, issue, { stage, result, cost, current, set = {} }) {
  const s = await loadStatus(gh, issue);
  if (stage) recordStage(s.state, { stage, result, cost, run_url: RUN_URL });
  Object.assign(s.state, set);
  // The feature budget: checked whenever a cost is recorded. Going over stops the run (the job fails, and the
  // "mark blocked" job shows why) unless a person added factory:budget-ok.
  let over = false;
  if (cost != null && Number(cost) > 0) {
    const budget = config().limits.feature_budget_usd, spent = spentOn(s.state.rows);
    if (spent > budget) {
      const labels = (await gh.get(`/{repo}/issues/${issue}`)).labels.map(l => l.name);
      if (!labels.includes("factory:budget-ok")) { over = true; s.state.over_budget = `$${spent.toFixed(2)} spent of a $${budget} feature budget`; }
    }
  }
  await saveStatus(gh, issue, s, current);
  if (over) fail(`Over budget: ${s.state.over_budget}. Raise limits.feature_budget_usd in .factory/factory.yml, or add the factory:budget-ok label, then restart.`);
  return s.state;
}

// The plan file as it is on a branch, read through the API (intake runs on the default branch).
async function planOnBranch(gh, issue, slug, branch) {
  try {
    const f = await gh.get(`/{repo}/contents/${planPath(issue, slug)}?ref=${encodeURIComponent(branch)}`);
    return Buffer.from(f.content, "base64").toString("utf8");
  } catch { return ""; }
}

const commands = {
  // Creates the factory's labels if they are missing. Safe to run any time.
  async labels() {
    const gh = github();
    const have = new Set((await gh.paginate("/{repo}/labels")).map(l => l.name));
    const want = [...FLAG_LABELS, ...STAGES.map(s => ({ label: s.label, color: s.id === "rejected" ? "e4e669" : "b9b3e6", description: `Factory stage: ${s.name}` }))];
    for (const l of want) if (!have.has(l.label)) await gh.post("/{repo}/labels", { name: l.label, color: l.color, description: l.description });
    console.log(`labels ok (${want.length})`);
  },

  // Decides whether this event starts a run, from which stage, and assembles the request. Runs first in every pipeline.
  async intake() {
    const gh = github();
    await commands.labels();
    const cfg = config();
    const event = env.GITHUB_EVENT_PATH && existsSync(env.GITHUB_EVENT_PATH) ? readJson(env.GITHUB_EVENT_PATH) : {};
    const evName = env.EVENT_NAME || env.GITHUB_EVENT_NAME;
    // Gate 2 "Request changes" on a factory PR: the issue number comes from the branch name.
    const reviewBranch = evName === "pull_request_review" ? FACTORY_BRANCH.exec(event.pull_request?.head?.ref ?? "") : null;
    const issueNo = Number(flags.issue || env.ISSUE || event.issue?.number || reviewBranch?.[1]);
    const stop = reason => { console.log(`No run: ${reason}`); out("proceed", "false"); out("reason", reason); };
    if (!issueNo) return stop("no issue number");
    const issue = await gh.get(`/{repo}/issues/${issueNo}`);
    const labels = issue.labels.map(l => l.name);
    const stageNow = labels.find(l => l.startsWith("stage:"));
    const author = issue.user.login;
    let from = flags["from-stage"] || env.FROM_STAGE || "triage";
    if (issue.state !== "open") return stop("the issue is closed");
    if (issue.pull_request) return stop("that is a pull request");

    if (evName === "issues") {
      if (!labels.includes("factory:submitted")) return stop("no factory:submitted label");
      if (stageNow && stageNow !== "stage:submitted") return stop(`already in ${stageNow}`);
      if (!cfg.gates.submitters.includes(author)) return stop(`@${author} is not on the submitter allowlist`);
      from = "triage";
    } else if (evName === "issue_comment") {
      const commenter = event.comment?.user?.login;
      if (stageNow !== "stage:needs-info") return stop("the issue is not waiting for information");
      if (commenter !== author) return stop("only the submitter's reply restarts triage");
      if (!cfg.gates.submitters.includes(author)) return stop(`@${author} is not on the submitter allowlist`);
      from = "triage";
    } else if (evName === "workflow_dispatch") {
      const actor = env.ACTOR || env.GITHUB_ACTOR;
      if (![...cfg.gates.submitters, ...cfg.gates.spec_approvers].includes(actor)) return stop(`@${actor} may not restart factory runs`);
      if (!labels.includes("factory")) return stop("the issue is not a factory issue");
      if (!ENTRY_POINTS.includes(from) || from === "review") fail(`from_stage must be one of ${ENTRY_POINTS.filter(e => e !== "review").join(", ")}`);
    } else if (evName === "pull_request_review") {
      const review = event.review ?? {}, pr = event.pull_request ?? {};
      if (String(review.state).toLowerCase() !== "changes_requested") return stop("the review does not request changes");
      if (!reviewBranch) return stop("not a factory branch");
      if (pr.head?.repo?.full_name !== pr.base?.repo?.full_name) return stop("the PR comes from a fork");
      if (!cfg.gates.code_owners.includes(review.user?.login)) return stop(`@${review.user?.login} is not a code owner`);
      if (!labels.includes("factory")) return stop("the issue is not a factory issue");
      from = "review";
      // The reviewer's words go to the fix agent as data. Inline comments need pull-request read; the summary is in the event.
      let inline = [];
      try { inline = (await gh.paginate(`/{repo}/pulls/${pr.number}/reviews/${review.id}/comments`)).map(c => ({ file: c.path, line: c.line ?? c.original_line ?? null, text: c.body })); }
      catch (e) { console.log(`::warning::Could not read the review's inline comments (${e.message}); using its summary only.`); }
      writeJson(join(RUN_DIR, "feedback.json"), { pr: pr.number, reviewer: review.user.login, at: review.submitted_at, summary: review.body ?? "", comments: inline });
    } else return stop(`event ${evName} does not start the factory`);

    // The request: the issue body plus, after a needs-info round, the submitter's replies.
    const parsed = parseRequest({ title: issue.title, body: issue.body });
    if (!parsed.ok) {
      await gh.post(`/{repo}/issues/${issueNo}/comments`, { body: `The factory cannot read this request:\n\n${parsed.errors.map(e => `- ${e}`).join("\n")}\n\nEdit the issue to fix it, then reply here.` });
      await moveLabel(gh, issueNo, "needs-info");
      await updateStatus(gh, issueNo, { stage: "triage", result: "request incomplete", current: "needs-info" });
      return stop("request incomplete");
    }
    const comments = await gh.paginate(`/{repo}/issues/${issueNo}/comments`);
    const clarifications = comments.filter(c => c.user.login === author && !c.body.startsWith("<!--")).map(c => ({ at: c.created_at, text: c.body }));
    const open = (await gh.paginate(`/{repo}/issues?state=open&labels=factory`)).filter(i => i.number !== issueNo && !i.pull_request).map(i => ({ number: i.number, title: i.title }));

    // Re-entry after triage needs the feature branch that triage created.
    let branch = "", slug = "";
    if (from !== "triage") {
      const refs = await gh.get(`/{repo}/git/matching-refs/heads/factory/${issueNo}-`);
      if (refs.length !== 1) fail(`Expected one factory/${issueNo}-* branch to restart from ${from}, found ${refs.length}.`);
      branch = refs[0].ref.replace("refs/heads/", "");
      slug = branch.replace(`factory/${issueNo}-`, "");
    }
    // Restarting at build re-runs Gate 1 against the plan as it is on the branch now.
    if (from === "build") {
      const md = await planOnBranch(gh, issueNo, slug, branch);
      const res = validatePlan(md, { issue: issueNo, maxFiles: cfg.sizing.max_files_changed });
      if (!res.ok) fail(`The plan on ${branch} is not ready:\n${res.errors.join("\n")}`);
      out("spec_hash", specHash(md));
    }
    const { state } = await loadStatus(gh, issueNo);
    // Past Gate 1 only with a recorded approval of the plan as it is now.
    if (AFTER_GATE_1.includes(from)) {
      const why = reentryCheck({ from, state, planMd: await planOnBranch(gh, issueNo, slug, branch) });
      if (why) fail(why);
    }
    // Budgets: this feature's, and this repo's for the month.
    if (!labels.includes("factory:budget-ok")) {
      const spent = spentOn(state.rows);
      if (spent >= cfg.limits.feature_budget_usd) fail(`This feature has spent $${spent.toFixed(2)} of its $${cfg.limits.feature_budget_usd} budget. Raise limits.feature_budget_usd, or add the factory:budget-ok label, then restart.`);
    }
    if (cfg.limits.monthly_budget_usd) {
      const month = new Date().toISOString().slice(0, 7);
      const recent = (await gh.paginate(`/{repo}/issues?state=all&labels=factory&since=${month}-01T00:00:00Z`)).filter(i => !i.pull_request);
      const states = [];
      for (const i of recent) states.push((await loadStatus(gh, i.number)).state);
      const m = monthSpend(states, month);
      if (m >= cfg.limits.monthly_budget_usd) fail(`The factory has spent $${m.toFixed(2)} in this repo this month, at or over the $${cfg.limits.monthly_budget_usd} monthly budget (limits.monthly_budget_usd).`);
      console.log(`Monthly spend so far: $${m.toFixed(2)} of $${cfg.limits.monthly_budget_usd}`);
    }
    const repo = await gh.get("/{repo}");
    const base = await gh.get(`/{repo}/git/ref/heads/${repo.default_branch}`);
    writeJson(join(RUN_DIR, "request.json"), { issue: issueNo, url: issue.html_url, author, ...parsed.request, clarifications });
    writeJson(join(RUN_DIR, "open-issues.json"), open);

    const entry = { triage: "triage", analysis: "analysis", spec: "spec", build: "spec-review", qa: "qa", pr: "pr-ready", review: "fixing" }[from];
    await moveLabel(gh, issueNo, entry);
    const first = { triage: { stage: "triage", result: "running" }, review: { stage: "fixing", result: "running" } }[from] ?? {};
    await updateStatus(gh, issueNo, { ...first, current: entry, set: { blocked: null, over_budget: null } });
    out("proceed", "true");
    out("issue", String(issueNo));
    out("from_stage", from);
    out("start", String(ENTRY_POINTS.indexOf(from)));
    out("branch", branch);
    out("slug", slug);
    out("default_branch", repo.default_branch);
    out("base_sha", base.object.sha);
    out("priority", parsed.request.priority);
  },

  // Applies triage's decision. Only "go" continues; needs-info and reject stop here with a comment.
  async "route-triage"() {
    const gh = github();
    const cfg = config();
    const issue = Number(flags.issue);
    const t = readJson(flags.file);
    const v = validate(readJson(join(FACTORY, "schemas/triage.schema.json")), t);
    if (!v.ok) fail(`Triage output is invalid: ${v.errors.join("; ")}`);
    const order = ["S", "M", "L"];
    let decision = t.decision, reason = t.reject_reason;
    if (decision === "go" && order.indexOf(t.size) > order.indexOf(cfg.sizing.max_size)) { decision = "reject"; reason = `Size ${t.size} is above this repo's limit (${cfg.sizing.max_size}). Split it into smaller requests, or plan it as a full BMAD PRD outside the factory.`; }
    if (decision === "needs-info" && !t.questions.length) decision = "go";
    await updateStatus(gh, issue, { stage: "triage", result: decision, cost: flags.cost ? Number(flags.cost) : undefined });
    if (decision === "needs-info") {
      await gh.post(`/{repo}/issues/${issue}/comments`, { body: `Before this can be specified, please answer:\n\n${t.questions.map((q, i) => `${i + 1}. ${q}`).join("\n")}\n\nReply in a comment and triage will run again.` });
      await moveLabel(gh, issue, "needs-info");
      await updateStatus(gh, issue, { current: "needs-info" });
    } else if (decision === "reject") {
      await gh.post(`/{repo}/issues/${issue}/comments`, { body: `The factory will not take this request: ${reason}${t.duplicate_of ? ` (duplicate of #${t.duplicate_of})` : ""}` });
      await moveLabel(gh, issue, "rejected");
      await updateStatus(gh, issue, { current: "rejected" });
    }
    // A second triage (after needs-info) keeps the branch and spec folder the first one created.
    const refs = await gh.get(`/{repo}/git/matching-refs/heads/factory/${issue}-`);
    const slug = refs.length ? refs[0].ref.replace(`refs/heads/factory/${issue}-`, "") : slugify(t.slug);
    out("go", String(decision === "go"));
    out("slug", slug);
    out("branch", `factory/${issue}-${slug}`);
  },

  // Copies the inputs an agent may read into RUN_DIR, from the feature branch's spec folder.
  async inputs() {
    const issue = flags.issue, slug = flags.slug;
    mkdirSync(RUN_DIR, { recursive: true });
    copyFileSync(join(TARGET, ".factory/factory.yml"), join(RUN_DIR, "factory.yml"));
    copyFileSync(join(FACTORY, "templates/bmad-plan-template.md"), join(RUN_DIR, "plan-template.md"));
    if (slug) {
      const dir = join(TARGET, specDir(issue, slug), "factory");
      for (const f of ["request.json", "triage.json", "context.json", "build.json", "quality.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(RUN_DIR, f));
    }
    console.log(`inputs ready in ${RUN_DIR}`);
  },

  // Renders the agent's prompt, guard config, hook settings and CLI arguments.
  async "agent-setup"() {
    const cfg = config();
    const agent = flags.agent, issue = flags.issue, slug = flags.slug ?? "";
    const plan = slug ? planPath(issue, slug) : "";
    const planMd = plan && existsSync(join(TARGET, plan)) ? readFileSync(join(TARGET, plan), "utf8") : "";
    // Agents may run the repo's check commands, never installs or long-running servers.
    const bashAllow = [...Object.entries(cfg.commands).filter(([k]) => !["install", "setup", "preview"].includes(k)).map(([, v]) => v), ...(cfg.bash_allow ?? [])];
    const A = {
      triage: { prompt: "triage", schema: "triage", tools: "Read,Glob,Grep", turns: 10, write: [] },
      analyst: { prompt: "analyst", schema: "analyst", tools: "Read,Glob,Grep", turns: 30, write: [] },
      "spec-writer": { prompt: "spec-writer", schema: "spec-writer", tools: "Read,Glob,Grep,Write,Edit", turns: 25, write: [plan] },
      build: { prompt: cfg.build.engine === "plain" ? "build-plain" : "build", schema: "build",
        tools: "Read,Glob,Grep,Edit,Write,MultiEdit,Bash,Skill,Task,Agent,TodoWrite", turns: cfg.limits.build_max_turns,
        write: [plan, ...(planMd ? planScope(planMd) : []), ...cfg.paths.tests] },
      qa: { prompt: "qa", schema: "qa", tools: "Read,Glob,Grep,Edit,Write,MultiEdit,Bash,TodoWrite", turns: 50, write: [...cfg.paths.tests] },
      "code-review": { prompt: "code-review", schema: "code-review", tools: "Read,Glob,Grep,Bash,Skill,Task,Agent", turns: 40, write: [], readOnly: true },
      "security-review": { prompt: "security-review", schema: "security-review", tools: "Read,Glob,Grep,Bash,Skill,Task,Agent", turns: 30, write: [], readOnly: true },
      fix: { prompt: "fix", schema: "build", tools: "Read,Glob,Grep,Edit,Write,MultiEdit,Bash,TodoWrite", turns: Math.ceil(cfg.limits.build_max_turns / 2),
        write: [plan, ...(planMd ? planScope(planMd) : []), ...cfg.paths.tests] },
      pr: { prompt: "pr", schema: "pr", tools: "Read,Glob,Grep", turns: 10, write: [] },
    }[agent];
    if (!A) fail(`Unknown agent ${agent}`);
    const risk = planMd ? parsePlan(planMd).frontmatter?.risk : null;
    const vars = { issue, slug, run_dir: RUN_DIR, plan_path: plan, base_sha: flags["base-sha"] ?? "", today: new Date().toISOString().slice(0, 10),
      max_files: String(cfg.sizing.max_files_changed), bash_allow: bashAllow.map(c => `\`${c}\``).join(", "), review: risk === "low" ? "quick" : "thorough",
      base_ref: baseRef(), test_paths: cfg.paths.tests.map(t => `\`${t}\``).join(", "), checks: "" };
    if (agent === "qa") vars.checks = selectChecks(changedFiles(), cfg, { issue }).commands.map(c => `\`${c.command}\``).join(", ");
    const prompt = readFileSync(join(FACTORY, "agents", `${A.prompt}.md`), "utf8").replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? "");
    // Reviewers may only read: no repo commands, just the guard's built-in read-only git and shell commands.
    const done = agent === "build" || agent === "qa" ? { agent, plan, issue: Number(issue), tests: cfg.paths.tests, max_refusals: 2 } : null;
    const guard = { root: TARGET, run_dir: RUN_DIR, write_allow: A.write, protected: cfg.paths.protected, bash_allow: A.readOnly ? [] : bashAllow,
      audit_log: join(RUN_DIR, "tool-log.jsonl"), format: A.write.length ? cfg.commands.format ?? null : null, done };
    const guardPath = join(RUN_DIR, "guard.json");
    writeJson(guardPath, guard);
    const hook = mode => ({ type: "command", command: `node '${join(FACTORY, "hooks/guard.mjs")}' ${mode} '${guardPath}'`, timeout: 30 });
    const settings = {
      hooks: {
        PreToolUse: [{ matcher: "Edit|Write|MultiEdit|NotebookEdit", hooks: [hook("write")] }, { matcher: "Bash", hooks: [hook("bash")] },
          { matcher: "Read|Grep|Glob", hooks: [hook("read")] }],
        PostToolUse: [{ matcher: "*", hooks: [hook("audit")] }, ...(guard.format ? [{ matcher: "Edit|Write|MultiEdit", hooks: [hook("format")] }] : [])],
        ...(done ? { Stop: [{ hooks: [hook("stop")] }] } : {}),
      },
      permissions: { deny: ["WebFetch", "WebSearch"] },
    };
    const settingsPath = join(RUN_DIR, "settings.json");
    writeJson(settingsPath, settings);
    const schema = JSON.stringify(readJson(join(FACTORY, "schemas", `${A.schema}.schema.json`)));
    const model = flags.model;
    if (!model) fail("No model ID. Set the FACTORY_MODEL_DEFAULT and FACTORY_MODEL_BUILD repository variables.");
    // A spend ceiling per run, never more than what is left of the feature's budget.
    let rows = [];
    if (env.GH_TOKEN) { try { rows = (await loadStatus(github(), issue)).state.rows; } catch (e) { console.log(`::warning::Could not read spend so far (${e.message}); using the per-run ceiling.`); } }
    const budget = runBudget({ agent, rows, featureBudget: cfg.limits.feature_budget_usd, limits: cfg.limits.run_budget_usd });
    if (budget.cap <= 0) fail(`No budget left for this feature ($${budget.spent.toFixed(2)} spent of $${cfg.limits.feature_budget_usd}).`);
    console.log(`Spend ceiling for this run: $${budget.cap} ($${budget.spent.toFixed(2)} spent so far)`);
    const args = [`--model ${model}`, `--max-turns ${A.turns}`, `--max-budget-usd ${budget.cap}`, "--permission-mode default", `--allowedTools "${A.tools}"`,
      "--disallowedTools \"WebFetch,WebSearch\"", `--add-dir "${RUN_DIR}"`, `--json-schema '${schema}'`].join("\n");
    writeFileSync(join(RUN_DIR, "prompt.md"), prompt);
    out("prompt", prompt);
    out("claude_args", args);
    out("settings", settingsPath);
  },

  // Validates an agent's structured output against its schema and saves it for the next jobs.
  async "save-output"() {
    const raw = env.STRUCTURED_OUTPUT ?? "";
    if (!raw.trim()) fail(`The ${flags.agent} agent returned no structured output.`);
    let data;
    try { data = JSON.parse(raw); } catch { fail(`The ${flags.agent} agent's output is not JSON.`); }
    const schemaName = flags.schema ?? { fix: "build" }[flags.agent] ?? flags.agent;
    const v = validate(readJson(join(FACTORY, "schemas", `${schemaName}.schema.json`)), data);
    if (!v.ok) fail(`The ${flags.agent} agent's output does not match its schema: ${v.errors.join("; ")}`);
    writeJson(join(RUN_DIR, "out", `${flags.agent === "analyst" ? "context" : flags.agent}.json`), data);
    let cost = null, turns = null;
    if (env.EXECUTION_FILE && existsSync(env.EXECUTION_FILE)) {
      try {
        const ex = readJson(env.EXECUTION_FILE);
        const result = (Array.isArray(ex) ? ex : [ex]).reverse().find(m => m.type === "result") ?? {};
        cost = result.total_cost_usd ?? null; turns = result.num_turns ?? null;
      } catch { /* cost is informational */ }
    }
    out("cost", cost == null ? "" : String(cost));
    console.log(`${flags.agent} output ok${cost != null ? `, $${cost.toFixed(2)}, ${turns} turns` : ""}`);
  },

  // The scope fence on the agent's patch: every changed path must be allowed for this stage.
  async "check-patch"() {
    const changed = readFileSync(flags.files, "utf8").split("\n").map(x => x.trim()).filter(Boolean);
    scopeCheck(flags.mode, changed, flags.issue, flags.slug);
  },

  // Applies an agent's patch on a fresh runner and re-checks it: scope fence, spec lock and the agent's own verdict.
  // Leaves the change staged for push.sh.
  async "apply-change"() {
    const gh = github();
    const issue = Number(flags.issue), slug = flags.slug, mode = flags.mode, dir = flags.dir;
    const patch = join(dir, "out/changes.patch");
    if (existsSync(patch) && readFileSync(patch, "utf8").trim()) git("apply", "--index", patch);
    const changed = git("diff", "--cached", "--name-only").split("\n").filter(Boolean);
    scopeCheck(mode, changed, issue, slug);
    const { state } = await loadStatus(gh, issue);
    const locked = flags.locked || state.spec_hash;
    if (mode !== "qa" && locked) {
      const now = specHash(readFileSync(join(TARGET, planPath(issue, slug)), "utf8"));
      if (now !== locked) fail(`Spec lock broken: the ${mode} agent changed the approved parts of the plan (${locked.slice(0, 12)} → ${now.slice(0, 12)}).`);
    }
    // Keep the agent's record next to the plan (the folder is missing on a branch made by hand).
    const record = name => { const to = join(specDir(issue, slug), "factory", name); mkdirSync(dirname(join(TARGET, to)), { recursive: true }); copyFileSync(join(dir, "out", name), join(TARGET, to)); git("add", to); };
    if (mode === "build" || mode === "fix") {
      const r = readJson(join(dir, "out", `${mode}.json`));
      if (r.status !== "built") fail(`The ${mode} agent stopped: ${r.blocking_condition || "no reason given"}`);
      if (mode === "build") record("build.json");
    }
    if (mode === "qa") record("qa.json");
  },

  // The deterministic half of QA: runs the right-sized checks for what the change touches, checks that every
  // acceptance criterion has a tagged test, and records the dependency review. Never fails the job for a red check:
  // the result goes to "decide", which sends it to the fix loop.
  async verify() {
    const cfg = config();
    const issue = Number(flags.issue), slug = flags.slug;
    const changed = changedFiles();
    const sel = selectChecks(changed, cfg, { issue });
    console.log(`Changed: ${changed.join(", ")}\nChecks: ${sel.commands.map(c => c.key).join(", ")}`);
    const checks = [];
    for (const c of sel.commands) {
      console.log(`::group::${c.command}`);
      const t0 = Date.now();
      const r = spawnSync("bash", ["-c", c.command], { cwd: TARGET, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: { ...env, CI: "true" } });
      const output = `${r.stdout ?? ""}${r.stderr ?? ""}`;
      console.log(output.slice(-20000));
      console.log("::endgroup::");
      const passed = r.status === 0;
      checks.push({ key: c.key, command: c.command, passed, seconds: Math.round((Date.now() - t0) / 1000), ...(passed ? {} : { tail: output.split("\n").slice(-40).join("\n").slice(-3000) }) });
      if (!passed) console.log(`::error::${c.command} failed`);
    }
    const tests = git("ls-files").split("\n").filter(f => matchesAny(f, cfg.paths.tests));
    const sources = Object.fromEntries(tests.map(f => [f, readFileSync(join(TARGET, f), "utf8")]));
    const conf = conformance(planAcs(issue, slug), sources, issue);
    if (!conf.ok) console.log(`::error::No tagged test for ${conf.missing.join(", ")}`);
    // Only real findings fail the dependency review; an error running it (API refused, graph off) is reported, not blocking.
    const listed = v => { try { const a = JSON.parse(v || "[]"); return Array.isArray(a) && a.length > 0; } catch { return false; } };
    const depFindings = ["DEP_VULNERABLE", "DEP_LICENSE", "DEP_DENIED"].some(k => listed(env[k]));
    const dependency_review = depFindings ? "failure" : env.DEP_REVIEW === "failure" ? "error" : env.DEP_REVIEW || "skipped";
    if (dependency_review === "error") console.log("::warning::Dependency review could not run; it is reported to the reviewer, not blocking.");
    const verify = { changed, checks, conformance: conf, dependency_review };
    writeJson(join(RUN_DIR, "out/verify.json"), verify);
    const passed = checks.every(c => c.passed) && conf.ok && verify.dependency_review !== "failure";
    out("passed", String(passed));
  },

  // Turns one quality pass into a verdict (pass, fix or blocked), records it on the branch and the PR, and moves the
  // issue on. Needs the verify output and, when verify passed, both reviews.
  async decide() {
    const gh = github();
    const issue = Number(flags.issue), slug = flags.slug, pass = Number(flags.pass ?? 0);
    const o = f => (existsSync(join(RUN_DIR, "out", f)) ? readJson(join(RUN_DIR, "out", f)) : null);
    const verify = o("verify.json"), code = o("code-review.json"), security = o("security-review.json"), qa = o("qa.json");
    if (!verify) fail("No verify result.");
    const verified = verify.checks.every(c => c.passed) && verify.conformance.ok && verify.dependency_review !== "failure";
    if (verified && (!code || !security)) fail("The checks passed but a review result is missing.");
    const q = { ...decide({ verify, code, security, pass, maxPass: Number(flags["max-pass"] ?? 2) }), checks: verify.checks.map(({ tail, ...c }) => c),
      conformance: verify.conformance.map, ac_map: qa?.ac_map ?? null, code_summary: code?.summary ?? null, security_summary: security?.summary ?? null };
    writeJson(join(TARGET, specDir(issue, slug), "factory/quality.json"), q);
    git("add", join(specDir(issue, slug), "factory/quality.json"));
    writeFileSync(join(RUN_DIR, "review-comment.md"), renderFindings(q, { runUrl: RUN_URL }));

    const failedChecks = verify.checks.filter(c => !c.passed).length;
    const qaResult = verified ? `${verify.checks.length} checks passed` : `${failedChecks} of ${verify.checks.length} checks failed${verify.conformance.ok ? "" : `; no test for ${verify.conformance.missing.join(", ")}`}`;
    // QA's cost goes on its own row, even when its checks fail; the review row carries the two reviews.
    const costOf = keys => keys.map(k => Number(flags[`cost-${k}`] || 0)).reduce((a, b) => a + b, 0) || undefined;
    await updateStatus(gh, issue, { stage: "qa", result: qaResult, cost: costOf(["qa"]) });
    if (verified) await updateStatus(gh, issue, { stage: "review", result: `${q.blocking.length} blocking, ${q.medium.length} for the reviewer, ${q.low.length} minor`, cost: costOf(["code-review", "security-review"]) });
    const next = { pass: "pr-ready", fix: "fixing", blocked: null }[q.verdict];
    if (q.verdict === "fix") await updateStatus(gh, issue, { stage: "fixing", result: "running", current: "fixing" });
    if (next) await moveLabel(gh, issue, next);
    if (q.verdict === "blocked") {
      flags.reason = `Quality pass ${pass + 1} still has ${q.blocking.length} blocking finding(s) after ${pass} fix pass(es): ${q.blocking.slice(0, 3).map(b => b.title).join("; ")}`;
      await commands.block();
    }
    out("verdict", q.verdict);
    console.log(`Quality pass ${pass + 1}: ${q.verdict} (${q.blocking.length} blocking)`);
  },

  // Posts or updates the review summary on the feature PR (needs a token with pull-request write).
  async "review-comment"() {
    const gh = github();
    const issue = Number(flags.issue);
    const { state } = await loadStatus(gh, issue);
    if (!state.pr) { console.log("::warning::No PR recorded; skipping the review comment."); return; }
    const body = readFileSync(join(RUN_DIR, "review-comment.md"), "utf8");
    await gh.post(`/{repo}/issues/${state.pr}/comments`, { body });
    console.log(`Review summary posted on #${state.pr}`);
  },

  // Deterministic plan checks and the spec lock. A draft plan with questions goes back to the submitter.
  async "check-plan"() {
    const cfg = config();
    const issue = Number(flags.issue), slug = flags.slug, plan = planPath(issue, slug);
    const writer = flags.writer ? readJson(flags.writer) : null;
    const md = readFileSync(join(TARGET, plan), "utf8");
    if (writer?.status === "draft" && writer.open_questions.length) {
      const gh = github();
      await gh.post(`/{repo}/issues/${issue}/comments`, { body: `The Spec Writer needs answers before the spec is ready:\n\n${writer.open_questions.map((q, i) => `${i + 1}. ${q}`).join("\n")}\n\nReply in a comment and the factory will start again from triage.` });
      await moveLabel(gh, issue, "needs-info");
      await updateStatus(gh, issue, { stage: "spec", result: "needs info", current: "needs-info" });
      out("ready", "false");
      return;
    }
    const res = validatePlan(md, { issue, maxFiles: cfg.sizing.max_files_changed });
    if (!res.ok) fail(`The plan is not ready:\n${res.errors.join("\n")}`);
    out("ready", "true");
    out("spec_hash", specHash(md));
    out("plan_path", plan);
    out("acs", res.plan.acs);
  },

  // Gate 1 passed: confirm the spec did not change while it waited, and record who approved it.
  async "gate-1"() {
    const gh = github();
    const issue = Number(flags.issue), plan = planPath(issue, flags.slug);
    const now = specHash(readFileSync(join(TARGET, plan), "utf8"));
    if (now !== flags.hash) fail(`The spec changed after it was submitted for approval (${flags.hash.slice(0, 12)} → ${now.slice(0, 12)}). Restart from the spec stage.`);
    // This job only runs once the environment's reviewer approved, so the approval time is now.
    let approver = null;
    const at = new Date().toISOString();
    try {
      const approvals = await gh.get(`/{repo}/actions/runs/${env.GITHUB_RUN_ID}/approvals`);
      const a = approvals.filter(x => x.state === "approved").at(-1);
      approver = a?.user?.login ?? null;
    } catch (e) { console.log(`::warning::Could not read the approval record: ${e.message}`); }
    const cfg = config();
    if (approver && !cfg.gates.spec_approvers.includes(approver)) fail(`@${approver} approved the deployment but is not on spec_approvers in factory.yml.`);
    await updateStatus(gh, issue, { stage: "spec-review", result: approver ? `approved by @${approver}` : "approved", current: "build",
      set: { spec_hash: now, approved_by: approver, approved_at: at } });
    await updateStatus(gh, issue, { stage: "build", result: "running", current: "build" });
    await moveLabel(gh, issue, "build");
    console.log(`spec lock ${now}`);
  },

  // Records a stage's start or result in the status comment, and optionally moves the stage label.
  async status() {
    const gh = github();
    const issue = Number(flags.issue);
    const set = {};
    if (flags.branch) set.branch = flags.branch;
    if (flags.pr) set.pr = Number(flags.pr);
    if (flags["spec-hash"]) set.spec_hash = flags["spec-hash"];
    await updateStatus(gh, issue, { stage: flags.stage, result: flags.result, cost: flags.cost ? Number(flags.cost) : undefined, current: flags.next ?? flags.stage, set });
    if (flags.next) await moveLabel(gh, issue, flags.next);
  },

  // Stops the feature visibly: factory:blocked plus the reason at the top of the status comment.
  async block() {
    const gh = github();
    const issue = Number(flags.issue);
    await gh.post(`/{repo}/issues/${issue}/labels`, { labels: ["factory:blocked"] });
    const s = await loadStatus(gh, issue);
    const reason = s.state.over_budget ? `Over budget (${s.state.over_budget}); raise limits.feature_budget_usd or add factory:budget-ok` : flags.reason || "a factory step failed";
    for (const r of s.state.rows) if (!r.finished) Object.assign(r, { result: "failed", finished: new Date().toISOString() });
    s.state.blocked = `${reason}. See the [run](${RUN_URL}). Fix the cause, then restart with the factory workflow's "Run workflow" button (issue ${issue}, the stage to restart from).`;
    await saveStatus(gh, issue, s, null);
  },

  // The PR description: the PR agent's text plus the deterministic record (ACs, spec lock, approval, stage history).
  async "pr-body"() {
    const gh = github();
    const issue = Number(flags.issue), slug = flags.slug, plan = planPath(issue, slug);
    const pr = readJson(flags.file);
    const v = validate(readJson(join(FACTORY, "schemas/pr.schema.json")), pr);
    if (!v.ok) fail(`PR agent output is invalid: ${v.errors.join("; ")}`);
    const md = readFileSync(join(TARGET, plan), "utf8");
    const p = parsePlan(md);
    const { state } = await loadStatus(gh, issue);
    const build = existsSync(join(RUN_DIR, "build.json")) ? readJson(join(RUN_DIR, "build.json")) : null;
    const qPath = join(TARGET, specDir(issue, slug), "factory/quality.json");
    const quality = existsSync(qPath) ? readJson(qPath) : null;
    const body = [
      `Closes #${issue}`, "", pr.summary, "", "### Changes", ...pr.changes.map(c => `- ${c}`), "",
      "### Acceptance criteria", ...p.acs.map(a => `- **${a.id}:** ${a.text}`), "",
      "### How to test", ...pr.how_to_test.map((c, i) => `${i + 1}. ${c}`), "",
      ...(pr.risks.length ? ["### Look closely at", ...pr.risks.map(r => `- ${r}`), ""] : []),
      "### Factory record",
      `- Spec: [\`${plan}\`](../blob/${state.branch ?? `factory/${issue}-${slug}`}/${plan}) · lock \`${(state.spec_hash ?? specHash(md)).slice(0, 12)}\``,
      `- Spec approved by: ${state.approved_by ? `@${state.approved_by}` : "Gate 1 (see the run)"}`,
      ...(build ? [`- Build: ${build.status}, ${build.tasks_done}/${build.tasks_total} tasks; checks: ${build.checks.map(c => `\`${c.command}\` ${c.passed ? "passed" : "failed"}`).join(", ") || "none recorded"}`] : []),
      ...(quality ? [`- Quality: ${quality.checks.map(c => `\`${c.command}\` ${c.passed ? "passed" : "failed"}`).join(", ")}; passed on pass ${quality.pass + 1}`] : []),
      `- Stage history and costs: see the status comment on #${issue}`, "",
      ...(quality ? [
        "### Acceptance criteria → tests",
        ...quality.conformance.map(m => `- **${m.ac}:** ${m.files.map(f => `\`${f}\``).join(", ") || "⚠️ no test"}`), "",
        ...(quality.medium.length ? ["### Review findings for you to judge", ...quality.medium.map(f => `- **${f.source} ${f.severity}** ${f.file ? `\`${f.file}${f.line ? `:${f.line}` : ""}\` ` : ""}${f.title}${f.detail ? ` — ${f.detail}` : ""}`), ""] : []),
        "> [!NOTE]", `> Written by the software factory. Checks, an acceptance-criteria test map, a code review and a security review all passed before this PR was marked ready. Agent reviews advise; you decide.`,
      ] : ["> [!NOTE]", "> Written by the software factory. No quality record was found for this branch; review the diff in full."]),
    ].join("\n");
    writeFileSync(join(RUN_DIR, "pr-body.md"), body);
    out("title", `${pr.title} (#${issue})`);
    out("body_file", join(RUN_DIR, "pr-body.md"));
  },

  // ── Merge-time checks (checks.yml), run on every PR and review. Plain status checks a ruleset can require. ────────
  // Spec lock and scope on the whole PR: a factory branch must still carry the plan approved at Gate 1, and its diff
  // may touch only what that plan names, tests and the factory's records. Other branches pass.
  async "pr-check"() {
    const gh = github();
    const head = flags.head ?? "", m = FACTORY_BRANCH.exec(head);
    if (!m) { console.log(`${head} is not a factory branch: nothing to check.`); return; }
    const [, issue, slug] = m;
    const cfg = config();
    const md = existsSync(join(TARGET, planPath(issue, slug))) ? readFileSync(join(TARGET, planPath(issue, slug)), "utf8") : "";
    const { state } = await loadStatus(gh, issue);
    const lock = specLock({ planMd: md, state });
    const changed = git("diff", "--name-only", `${baseRef()}...HEAD`).split("\n").filter(Boolean);
    const scope = prScope({ changed, planMd: md, issue, slug, cfg });
    const problems = [...(lock.ok ? [] : [`Spec lock: ${lock.reason}`]), ...scope.violations.map(v => `Scope: ${v.path} (${v.reason})`)];
    const summary = [`### Factory PR check for #${issue}`, "", `- Spec lock: ${lock.ok ? `matches the Gate 1 approval (\`${state.spec_hash.slice(0, 12)}\`)` : `❌ ${lock.reason}`}`,
      `- Scope: ${scope.ok ? `${changed.length} files, all within the plan` : `❌ ${scope.violations.length} file(s) outside the plan`}`, ...scope.violations.map(v => `  - \`${v.path}\` — ${v.reason}`)].join("\n");
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summary + "\n");
    console.log(summary);
    if (problems.length) fail(problems.join("; "));
  },

  // Human approval: the latest commit is approved by a code owner who is a person and did not write the PR.
  async "approval-check"() {
    const gh = github();
    const pr = await gh.get(`/{repo}/pulls/${flags.pr}`);
    const reviews = await gh.paginate(`/{repo}/pulls/${flags.pr}/reviews`);
    const res = humanApproval({ reviews, headSha: pr.head.sha, author: pr.user.login, codeOwners: config().gates.code_owners });
    const line = res.ok ? `Approved by @${res.approver} on ${pr.head.sha.slice(0, 7)}.` : res.reason;
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `### Human approval\n\n${res.ok ? "✅" : "❌"} ${line}\n`);
    if (!res.ok) fail(`Human approval missing: ${line}`);
    console.log(line);
  },

  // After a factory PR merges: stage:merged, the final status row, and the issue closed.
  async "post-merge"() {
    const gh = github();
    const m = FACTORY_BRANCH.exec(flags.head ?? "");
    if (!m) { console.log("Not a factory branch."); return; }
    const issue = Number(m[1]);
    const pr = await gh.get(`/{repo}/pulls/${flags.pr}`);
    if (!pr.merged) { console.log(`#${flags.pr} was closed without merging.`); return; }
    await updateStatus(gh, issue, { stage: "merged", result: `merged by @${pr.merged_by?.login ?? "unknown"} in #${pr.number}`, current: "merged", set: { blocked: null } });
    await moveLabel(gh, issue, "merged");
    const i = await gh.get(`/{repo}/issues/${issue}`);
    if (i.state === "open") await gh.patch(`/{repo}/issues/${issue}`, { state: "closed", state_reason: "completed" });
    console.log(`#${issue} merged in #${pr.number}`);
  },

  // The hourly sweep: features stuck in an automated stage, more than one stage label, and branches left behind.
  async "guard-sweep"() {
    const gh = github();
    const cfg = config();
    const all = (await gh.paginate("/{repo}/issues?state=all&labels=factory&per_page=100")).filter(i => !i.pull_request);
    const issues = [];
    for (const i of all.filter(x => x.state === "open")) issues.push({ number: i.number, labels: i.labels.map(l => l.name), state: (await loadStatus(gh, i.number)).state });
    const branches = (await gh.get("/{repo}/git/matching-refs/heads/factory/")).map(r => r.ref.replace("refs/heads/", ""));
    const openPrBranches = (await gh.paginate("/{repo}/pulls?state=open&per_page=100")).map(p => p.head.ref);
    const findings = sweep({ issues, branches, closed: all.filter(x => x.state === "closed").map(x => x.number), openPrBranches, stuckHours: cfg.limits.stuck_hours ?? 3 });
    for (const f of findings.filter(x => x.kind === "stuck")) { flags.issue = String(f.issue); flags.reason = `The hourly guard found it stuck: ${f.detail}`; await commands.block(); }
    for (const f of findings.filter(x => x.kind === "labels")) {
      const mark = "<!-- factory-guard labels -->";
      if ((await gh.paginate(`/{repo}/issues/${f.issue}/comments`)).some(c => c.body?.startsWith(mark))) continue;
      await gh.post(`/{repo}/issues/${f.issue}/comments`, { body: `${mark}\nFactory guard: this issue ${f.detail}. Remove the wrong one; the status comment shows the real stage.` });
    }
    const lines = findings.length ? findings.map(f => `- ${f.issue ? `#${f.issue}` : `\`${f.branch}\``}: ${f.detail}`) : ["- Nothing to report."];
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `### Factory guard\n\n${lines.join("\n")}\n`);
    console.log(lines.join("\n"));
  },
};

if (!commands[cmd]) fail(`Unknown command: ${cmd}. Commands: ${Object.keys(commands).join(", ")}`);
await commands[cmd]();
