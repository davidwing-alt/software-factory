#!/usr/bin/env node
// Claude Code hook for every factory agent run. Installed by run-agent.yml through the action's `settings` input.
//   node guard.mjs write  <guard.json>  PreToolUse on Edit|Write|MultiEdit|NotebookEdit: the write fence and secrets scan
//   node guard.mjs read   <guard.json>  PreToolUse on Read|Grep|Glob: no credential files
//   node guard.mjs bash   <guard.json>  PreToolUse on Bash: the command allowlist
//   node guard.mjs audit  <guard.json>  PostToolUse on everything: appends the call to tool-log.jsonl
//   node guard.mjs format <guard.json>  PostToolUse on writes: runs the repo's formatter on the file, if it has one
//   node guard.mjs stop   <guard.json>  Stop: "done means done" (plan tasks ticked, AC tests written)
// Exit code 2 blocks the tool call (or the stop) and sends the message on stderr back to the agent.
import { readFileSync, appendFileSync, existsSync, writeFileSync } from "node:fs";
import { spawnSync, execFileSync } from "node:child_process";
import { join, isAbsolute, resolve } from "node:path";
import { checkWrite, checkBash } from "../scripts/lib/guard-rules.mjs";
import { scanSecrets, isSensitivePath, doneCheck, declaredStatus } from "../scripts/lib/guards.mjs";
import { matchesAny } from "../scripts/lib/glob.mjs";

const [mode, cfgPath] = process.argv.slice(2);
const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
let input = {};
try { input = JSON.parse(readFileSync(0, "utf8") || "{}"); } catch { /* empty input */ }
const tool = input.tool_name ?? "";
const args = input.tool_input ?? {};
const block = msg => { process.stderr.write(`Factory guard: ${msg}\n`); process.exit(2); };
const log = entry => { try { appendFileSync(cfg.audit_log, JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n"); } catch { /* never block on logging */ } };

if (mode === "write") {
  const paths = [args.file_path, args.notebook_path, ...(args.edits ?? []).map(e => e.file_path)].filter(Boolean);
  for (const p of paths) { const why = checkWrite(p, cfg); if (why) block(why); }
  const text = [args.content, args.new_string, args.new_source, ...(args.edits ?? []).map(e => e.new_string)].filter(Boolean).join("\n");
  const hits = scanSecrets(text);
  if (hits.length) { log({ tool, blocked: "secret", kinds: hits.map(h => h.kind) }); block(`That write contains what looks like a ${hits[0].kind}. Never put credentials in code or tests; use a placeholder.`); }
  process.exit(0);
}
if (mode === "read") {
  const p = args.file_path ?? args.path ?? args.pattern ?? "";
  if (isSensitivePath(p)) block(`${p} may hold credentials. Agents do not read it.`);
  process.exit(0);
}
if (mode === "bash") {
  const why = checkBash(args.command ?? "", cfg);
  if (why) block(why);
  process.exit(0);
}
if (mode === "audit") {
  log({ tool, input: tool === "Write" ? { file_path: args.file_path, bytes: String(args.content ?? "").length } : args });
  process.exit(0);
}
if (mode === "format") {
  // Formats what the agent just wrote, so style never depends on the model. Never blocks.
  const p = args.file_path;
  if (!cfg.format || !p) process.exit(0);
  const rel = isAbsolute(p) ? p.slice(cfg.root.length + 1) : p;
  if (!matchesAny(rel, cfg.format_paths ?? ["**"])) process.exit(0);
  spawnSync("bash", ["-c", `${cfg.format} "$1"`, "format", resolve(cfg.root, rel)], { cwd: cfg.root, timeout: 25000 });
  process.exit(0);
}
if (mode === "stop") {
  // Done means done. Capped: after `max_refusals` the agent may stop and the pipeline's own checks take over.
  if (!cfg.done) process.exit(0);
  const countFile = join(cfg.run_dir, "stop-refusals");
  const refused = existsSync(countFile) ? Number(readFileSync(countFile, "utf8")) || 0 : 0;
  if (refused >= (cfg.done.max_refusals ?? 2)) process.exit(0);
  const transcript = input.transcript_path && existsSync(input.transcript_path) ? readFileSync(input.transcript_path, "utf8") : "";
  const planMd = cfg.done.plan && existsSync(join(cfg.root, cfg.done.plan)) ? readFileSync(join(cfg.root, cfg.done.plan), "utf8") : "";
  let testSources = {};
  if (cfg.done.agent === "qa") {
    const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: cfg.root, encoding: "utf8" }).split("\n").filter(f => f && matchesAny(f, cfg.done.tests ?? []));
    testSources = Object.fromEntries(files.map(f => [f, readFileSync(join(cfg.root, f), "utf8")]));
  }
  const why = doneCheck({ agent: cfg.done.agent, planMd, issue: cfg.done.issue, testSources, declared: declaredStatus(transcript) });
  if (!why) process.exit(0);
  writeFileSync(countFile, String(refused + 1));
  log({ tool: "Stop", blocked: "not done", reason: why });
  block(`Not done yet. ${why}`);
}
if (mode) block(`unknown guard mode ${mode}`);
