// The deterministic scope fence, run by the workflow on the agent's patch before anything is committed.
import { matchesAny } from "./glob.mjs";

// Never written by an agent, whatever the plan or config says.
export const ALWAYS_PROTECTED = [".github/**", ".factory/**", ".claude/**", ".factory-src/**", "_bmad/**", "_bmad-output/**", ".git/**",
  "skills-lock.json", "CLAUDE.md", "CODEOWNERS"];

/**
 * @param {string[]} changed repo-relative paths in the patch
 * @param {{allowed: string[], protectedPaths?: string[]}} rules allowed = exact paths or globs
 * @returns {{ok: boolean, violations: {path: string, reason: string}[]}}
 */
export function checkScope(changed, { allowed, protectedPaths = [] }) {
  const violations = [];
  for (const path of changed) {
    if (matchesAny(path, [...ALWAYS_PROTECTED, ...protectedPaths])) violations.push({ path, reason: "protected path" });
    else if (!matchesAny(path, allowed)) violations.push({ path, reason: "not in the approved plan's Code Map, tasks or test paths" });
  }
  return { ok: violations.length === 0, violations };
}
