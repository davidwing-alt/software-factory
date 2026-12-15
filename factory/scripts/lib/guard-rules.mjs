// Rules behind the factory guard hook (factory/hooks/guard.mjs). Kept apart so tests can exercise them.
import { isAbsolute, relative, resolve } from "node:path";
import { matchesAny } from "./glob.mjs";
import { ALWAYS_PROTECTED } from "./scope.mjs";
import { isSensitivePath } from "./guards.mjs";

export function checkWrite(filePath, cfg) {
  const root = cfg.root;
  const abs = isAbsolute(filePath) ? filePath : resolve(root, filePath);
  const rel = relative(root, abs).split("\\").join("/");
  if (rel.startsWith("../") || rel === "..") return `${filePath} is outside the repository. Write only inside it.`;
  if (matchesAny(rel, [...ALWAYS_PROTECTED, ...(cfg.protected ?? [])])) return `${rel} is a protected path. Agents never edit it. Stop and report this in your output if the task needs it.`;
  if (!matchesAny(rel, cfg.write_allow ?? [])) return `${rel} is outside this stage's scope (${(cfg.write_allow ?? []).join(", ") || "no writes allowed"}). Do not widen scope: stop and report it in your output.`;
  return null;
}

const SAFE_PIPE_TARGETS = /^(head|tail|wc|sort|uniq|grep|cut)(\s|$)/;
const READ_ONLY = [/^(ls|pwd|wc|head|tail|cat|grep|rg|diff|which|node --version|npm --version)(\s|$)/, /^find (?!.*(-exec|-delete|-ok|-fprint))/,
  /^git (status|diff|log|show|rev-parse|ls-files|merge-base|branch --show-current|add|commit)(\s|$)/,
  /^uv run (--no-cache )?"?[^"\s;|&]*\/_bmad\/(method\/)?scripts\/[a-z_]+\.py"?(\s|$)/];

// Splits a command on shell operators that sit outside quotes, so a quoted regex like --grep "a|b" stays whole.
export function splitOutsideQuotes(cmd, ops) {
  const parts = [];
  let cur = "", quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) { cur += ch; if (ch === quote) quote = null; continue; }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    // "&" in a redirection (2>&1, &>) is not a separator.
    const op = ops.find(o => cmd.startsWith(o, i) && !(o === "&" && (cmd[i - 1] === ">" || cmd[i + 1] === ">")));
    if (op) { parts.push(cur.trim()); cur = ""; i += op.length - 1; continue; }
    cur += ch;
  }
  parts.push(cur.trim());
  return parts;
}

export function checkBash(command, cfg) {
  const cmd = String(command).trim();
  if (/\$\(|`|<\(|>\(/.test(cmd)) return "Command substitution is not allowed.";
  if (/&>|(^|[^0-9&])>{1,2}(?!&1)/.test(cmd.replace(/2>&1/g, ""))) return "Redirecting output to files is not allowed; use the Write tool inside your scope.";
  if (/\b(sudo|curl|wget|ssh|scp|nc|env|printenv|export|eval|source)\b/.test(cmd)) return "Network, environment and privilege commands are not allowed.";
  if (cmd.split(/[\s"'=]+/).some(isSensitivePath)) return "That command touches a file that may hold credentials. Agents do not read it.";
  if (/\bgit\s+(push|remote|config|reset --hard|checkout|switch|rebase|merge(?!-base)|fetch|pull|clone)\b|\bgh\b|\brm\s+-[a-z]*r/.test(cmd)) return "That git, gh or delete command is not allowed. The workflow pushes and opens PRs, never the agent.";
  const segments = splitOutsideQuotes(cmd, ["&&", "||", ";", "&", "\n"]);
  for (const seg of segments) {
    const [first, ...piped] = splitOutsideQuotes(seg, ["|"]);
    if (piped.some(p => !SAFE_PIPE_TARGETS.test(p))) return `Only head, tail, wc, sort, uniq, grep or cut may follow a pipe: ${seg}`;
    const allowed = (cfg.bash_allow ?? []).some(p => first === p || first.startsWith(p + " ")) || READ_ONLY.some(r => r.test(first));
    if (!allowed) return `"${first}" is not on this repo's command allowlist (${(cfg.bash_allow ?? []).join("; ")}). Use an allowed command, or stop and report why you need it.`;
  }
  return null;
}

