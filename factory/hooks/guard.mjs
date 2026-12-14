#!/usr/bin/env node
// Claude Code hook for every factory agent run. Installed by run-agent.yml through the action's `settings` input.
//   node guard.mjs write <guard.json>   PreToolUse on Edit|Write|MultiEdit|NotebookEdit: the write fence
//   node guard.mjs bash  <guard.json>   PreToolUse on Bash: the command allowlist
//   node guard.mjs audit <guard.json>   PostToolUse on everything: appends the call to tool-log.jsonl
// Exit code 2 blocks the tool call and sends the message on stderr back to the agent.
import { readFileSync, appendFileSync } from "node:fs";
import { checkWrite, checkBash } from "../scripts/lib/guard-rules.mjs";

const [mode, cfgPath] = process.argv.slice(2);
const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
let input = {};
try { input = JSON.parse(readFileSync(0, "utf8") || "{}"); } catch { /* empty input */ }
const tool = input.tool_name ?? "";
const args = input.tool_input ?? {};
const block = msg => { process.stderr.write(`Factory guard: ${msg}\n`); process.exit(2); };

if (mode === "write") {
  const paths = [args.file_path, args.notebook_path, ...(args.edits ?? []).map(e => e.file_path)].filter(Boolean);
  for (const p of paths) { const why = checkWrite(p, cfg); if (why) block(why); }
  process.exit(0);
}
if (mode === "bash") {
  const why = checkBash(args.command ?? "", cfg);
  if (why) block(why);
  process.exit(0);
}
if (mode === "audit") {
  const entry = { at: new Date().toISOString(), tool, input: tool === "Write" ? { file_path: args.file_path, bytes: String(args.content ?? "").length } : args };
  try { appendFileSync(cfg.audit_log, JSON.stringify(entry) + "\n"); } catch { /* never block on logging */ }
  process.exit(0);
}
if (mode) block(`unknown guard mode ${mode}`);
