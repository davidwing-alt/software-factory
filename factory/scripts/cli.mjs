#!/usr/bin/env node
// The factory's orchestration steps, called by the workflows: node factory/scripts/cli.mjs <command> [--flag value]
// Every decision about what happens next is made here or in the workflow YAML, never by an agent.
import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync, copyFileSync } from "node:fs";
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
  await saveStatus(gh, issue, s, current);
  return s.state;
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
    const issueNo = Number(flags.issue || env.ISSUE || event.issue?.number);
    const stop = reason => { console.log(`No run: ${reason}`); out("proceed", "false"); out("reason", reason); };
    if (!issueNo) return stop("no issue number");
    const issue = await gh.get(`/{repo}/issues/${issueNo}`);
    const labels = issue.labels.map(l => l.name);
    const stageNow = labels.find(l => l.startsWith("stage:"));
    const evName = env.EVENT_NAME || env.GITHUB_EVENT_NAME;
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
      if (!ENTRY_POINTS.includes(from)) fail(`from_stage must be one of ${ENTRY_POINTS.join(", ")}`);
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
      const f = await gh.get(`/{repo}/contents/${planPath(issueNo, slug)}?ref=${encodeURIComponent(branch)}`);
      const md = Buffer.from(f.content, "base64").toString("utf8");
      const res = validatePlan(md, { issue: issueNo, maxFiles: cfg.sizing.max_files_changed });
      if (!res.ok) fail(`The plan on ${branch} is not ready:\n${res.errors.join("\n")}`);
      out("spec_hash", specHash(md));
    }
    const repo = await gh.get("/{repo}");
    const base = await gh.get(`/{repo}/git/ref/heads/${repo.default_branch}`);
    writeJson(join(RUN_DIR, "request.json"), { issue: issueNo, url: issue.html_url, author, ...parsed.request, clarifications });
    writeJson(join(RUN_DIR, "open-issues.json"), open);

    const entry = { triage: "triage", analysis: "analysis", spec: "spec", build: "spec-review", pr: "pr-ready" }[from];
    await moveLabel(gh, issueNo, entry);
    await updateStatus(gh, issueNo, { current: entry, set: { blocked: null } });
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
      for (const f of ["request.json", "triage.json", "context.json", "build.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(RUN_DIR, f));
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
      pr: { prompt: "pr", schema: "pr", tools: "Read,Glob,Grep", turns: 10, write: [] },
    }[agent];
    if (!A) fail(`Unknown agent ${agent}`);
    const risk = planMd ? parsePlan(planMd).frontmatter?.risk : null;
    const vars = { issue, slug, run_dir: RUN_DIR, plan_path: plan, base_sha: flags["base-sha"] ?? "", today: new Date().toISOString().slice(0, 10),
      max_files: String(cfg.sizing.max_files_changed), bash_allow: bashAllow.map(c => `\`${c}\``).join(", "), review: risk === "low" ? "quick" : "thorough" };
    const prompt = readFileSync(join(FACTORY, "agents", `${A.prompt}.md`), "utf8").replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? "");
    const guard = { root: TARGET, write_allow: A.write, protected: cfg.paths.protected, bash_allow: bashAllow, audit_log: join(RUN_DIR, "tool-log.jsonl") };
    const guardPath = join(RUN_DIR, "guard.json");
    writeJson(guardPath, guard);
    const hook = mode => ({ type: "command", command: `node '${join(FACTORY, "hooks/guard.mjs")}' ${mode} '${guardPath}'`, timeout: 30 });
    const settings = {
      hooks: {
        PreToolUse: [{ matcher: "Edit|Write|MultiEdit|NotebookEdit", hooks: [hook("write")] }, { matcher: "Bash", hooks: [hook("bash")] }],
        PostToolUse: [{ matcher: "*", hooks: [hook("audit")] }],
      },
      permissions: { deny: ["WebFetch", "WebSearch"] },
    };
    const settingsPath = join(RUN_DIR, "settings.json");
    writeJson(settingsPath, settings);
    const schema = JSON.stringify(readJson(join(FACTORY, "schemas", `${A.schema}.schema.json`)));
    const model = flags.model;
    if (!model) fail("No model ID. Set the FACTORY_MODEL_DEFAULT and FACTORY_MODEL_BUILD repository variables.");
    const args = [`--model ${model}`, `--max-turns ${A.turns}`, "--permission-mode default", `--allowedTools "${A.tools}"`,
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
    const v = validate(readJson(join(FACTORY, "schemas", `${flags.schema ?? flags.agent}.schema.json`)), data);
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
    const cfg = config();
    const changed = readFileSync(flags.files, "utf8").split("\n").map(s => s.trim()).filter(Boolean);
    const issue = flags.issue, slug = flags.slug, plan = planPath(issue, slug);
    let allowed;
    if (flags.mode === "spec") allowed = [plan];
    else if (flags.mode === "build") {
      const md = readFileSync(join(TARGET, plan), "utf8");
      allowed = [plan, ...planScope(md), ...cfg.paths.tests];
    } else fail("--mode must be spec or build");
    const res = checkScope(changed, { allowed, protectedPaths: cfg.paths.protected });
    if (!changed.length) fail(`The ${flags.mode} agent changed no files.`);
    if (flags.mode === "build" && changed.length > cfg.sizing.max_files_changed + cfg.paths.tests.length + 1) fail(`The build changed ${changed.length} files, over the limit.`);
    if (!res.ok) fail(`Scope fence: ${res.violations.map(v => `${v.path} (${v.reason})`).join("; ")}`);
    console.log(`scope ok: ${changed.join(", ")}`);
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
    let approver = null, at = null;
    try {
      const approvals = await gh.get(`/{repo}/actions/runs/${env.GITHUB_RUN_ID}/approvals`);
      const a = approvals.filter(x => x.state === "approved").at(-1);
      approver = a?.user?.login ?? null; at = a ? new Date().toISOString() : null;
    } catch (e) { console.log(`::warning::Could not read the approval record: ${e.message}`); }
    const cfg = config();
    if (approver && !cfg.gates.spec_approvers.includes(approver)) fail(`@${approver} approved the deployment but is not on spec_approvers in factory.yml.`);
    await updateStatus(gh, issue, { stage: "spec-review", result: approver ? `approved by @${approver}` : "approved", current: "build",
      set: { spec_hash: now, approved_by: approver, approved_at: at } });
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
    await updateStatus(gh, issue, { stage: flags.stage, result: flags.result, cost: flags.cost ? Number(flags.cost) : undefined, current: flags.next ?? flags.stage, set });
    if (flags.next) await moveLabel(gh, issue, flags.next);
  },

  // Stops the feature visibly: factory:blocked plus the reason at the top of the status comment.
  async block() {
    const gh = github();
    const issue = Number(flags.issue);
    const reason = flags.reason || "a factory step failed";
    await gh.post(`/{repo}/issues/${issue}/labels`, { labels: ["factory:blocked"] });
    const s = await loadStatus(gh, issue);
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
    const body = [
      `Closes #${issue}`, "", pr.summary, "", "### Changes", ...pr.changes.map(c => `- ${c}`), "",
      "### Acceptance criteria", ...p.acs.map(a => `- **${a.id}:** ${a.text}`), "",
      "### How to test", ...pr.how_to_test.map((c, i) => `${i + 1}. ${c}`), "",
      ...(pr.risks.length ? ["### Look closely at", ...pr.risks.map(r => `- ${r}`), ""] : []),
      "### Factory record",
      `- Spec: [\`${plan}\`](../blob/${state.branch ?? `factory/${issue}-${slug}`}/${plan}) · lock \`${(state.spec_hash ?? specHash(md)).slice(0, 12)}\``,
      `- Spec approved by: ${state.approved_by ? `@${state.approved_by}` : "Gate 1 (see the run)"}`,
      ...(build ? [`- Build: ${build.status}, ${build.tasks_done}/${build.tasks_total} tasks; checks: ${build.checks.map(c => `\`${c.command}\` ${c.passed ? "passed" : "failed"}`).join(", ") || "none recorded"}`] : []),
      `- Stage history and costs: see the status comment on #${issue}`, "",
      "> [!NOTE]", "> Written by the software factory. QA, code review and security review agents arrive in Phase 2; until then, review the diff in full.",
    ].join("\n");
    writeFileSync(join(RUN_DIR, "pr-body.md"), body);
    out("title", `${pr.title} (#${issue})`);
    out("body_file", join(RUN_DIR, "pr-body.md"));
  },
};

if (!commands[cmd]) fail(`Unknown command: ${cmd}. Commands: ${Object.keys(commands).join(", ")}`);
await commands[cmd]();
