// Reads and checks a BMAD v7 plan file (bmad-build-auto's plan-template.md), and computes the spec lock.
import { createHash } from "node:crypto";
import YAML from "yaml";

const LOCKED_SECTIONS = ["Code Map", "Tasks & Acceptance", "Verification"];
const REQUIRED_SECTIONS = ["Intent", "Boundaries & Constraints", "Code Map", "Tasks & Acceptance", "Verification"];
const PLACEHOLDERS = ["ONE_TO_TWO_SENTENCES", "REQ_INV_OKR_IDS", "INV_IDS_AND_INVARIANT_RULES", "NON_GOALS_AND_FORBIDDEN_APPROACHES",
  "ROLE_OR_RELEVANCE", "OBSERVABLE_OUTCOME", "SUCCESS_CRITERIA", "DESIGN_RATIONALE_AND_EXAMPLES", "WHAT_TO_INSPECT_AND_EXPECTED_STATE",
  "HAPPY_PATH", "ERROR_CASE", "`FILE`", "TBD", "TODO"];

export function parsePlan(md) {
  md = md.replace(/\r\n/g, "\n");
  const fm = /^---\n([\s\S]*?)\n---\n/.exec(md);
  const frontmatter = fm ? (YAML.parse(fm[1]) ?? {}) : null;
  const body = fm ? md.slice(fm[0].length) : md;
  const contract = /<intent-contract>\n?([\s\S]*?)<\/intent-contract>/.exec(body);
  const sections = {};
  const re = /^## (.+)$/gm;
  const heads = [...body.matchAll(re)];
  heads.forEach((h, i) => {
    const end = i + 1 < heads.length ? heads[i + 1].index : body.length;
    sections[h[1].trim()] = body.slice(h.index + h[0].length, end).replace(/<\/?intent-contract>/g, "").trim();
  });
  const paths = text => [...(text ?? "").matchAll(/^\s*-\s*(?:\[[ xX]\]\s*)?`([^`]+)`/gm)].map(m => m[1].trim());
  const ta = sections["Tasks & Acceptance"] ?? "";
  const acs = [...ta.matchAll(/^\s*-\s*\*{0,2}(AC-\d+)\*{0,2}:\s*(.+)$/gm)].map(m => ({ id: m[1], text: m[2].trim() }));
  const tasks = [...ta.matchAll(/^\s*-\s*\[([ xX])\]\s*(.+)$/gm)].map(m => ({ done: m[1].toLowerCase() === "x", text: m[2].trim() }));
  return { frontmatter, sections, contract: contract ? contract[1] : null, codeMapPaths: paths(sections["Code Map"]),
    taskPaths: tasks.map(t => /^`([^`]+)`/.exec(t.text)?.[1]).filter(Boolean), tasks, acs, raw: md };
}

/** Deterministic readiness checks; the Spec Writer's own judgement is not trusted on its own. */
export function validatePlan(md, { issue, maxFiles } = {}) {
  const p = parsePlan(md);
  const errors = [];
  if (!p.frontmatter) errors.push("Missing YAML frontmatter.");
  else {
    if (p.frontmatter.status !== "ready-for-dev") errors.push(`Frontmatter status is "${p.frontmatter.status}", not "ready-for-dev".`);
    if (issue != null && String(p.frontmatter.ticket) !== String(issue)) errors.push(`Frontmatter ticket is "${p.frontmatter.ticket}", not "${issue}".`);
    if (!["low", "medium", "high"].includes(p.frontmatter.risk)) errors.push("Frontmatter risk must be low, medium or high.");
    if (p.frontmatter.route !== "full") errors.push('Frontmatter route must be "full".');
  }
  if (p.contract == null) errors.push("Missing the <intent-contract> block.");
  for (const s of REQUIRED_SECTIONS) if (!(s in p.sections) || !p.sections[s]) errors.push(`Missing or empty section: ## ${s}.`);
  if (/<!--/.test(md)) errors.push("Template HTML comments are still in the plan.");
  for (const ph of PLACEHOLDERS) if (md.includes(ph)) errors.push(`Template placeholder left in the plan: ${ph}.`);
  if (!p.codeMapPaths.length) errors.push("The Code Map lists no files.");
  if (!p.tasks.length) errors.push("There are no execution tasks.");
  for (const t of p.tasks) if (!/^`[^`]+`/.test(t.text)) errors.push(`Task without a file path: ${t.text}`);
  if (!p.acs.length) errors.push("There are no acceptance criteria with AC-n IDs.");
  for (const ac of p.acs) if (!/\b(WHEN|WHILE|IF|WHERE)\b[\s\S]*\bshall\b|^the system shall\b/i.test(ac.text)) errors.push(`${ac.id} is not in EARS form ("WHEN …, the system shall …").`);
  const ids = p.acs.map(a => a.id);
  if (new Set(ids).size !== ids.length) errors.push("Acceptance criterion IDs are not unique.");
  const files = new Set([...p.codeMapPaths, ...p.taskPaths]);
  if (maxFiles && files.size > maxFiles) errors.push(`The plan touches ${files.size} files; the limit is ${maxFiles}.`);
  return { ok: errors.length === 0, errors, plan: p };
}

/**
 * The spec lock: a hash of the parts a person approved at Gate 1 (the intent contract, Code Map,
 * Tasks & Acceptance and Verification). Ticking a task box does not change it; editing any text does.
 */
export function specHash(md) {
  const p = parsePlan(md);
  const tidy = s => (s ?? "").replace(/^(\s*-\s*)\[[xX]\]/gm, "$1[ ]").split("\n").map(l => l.trimEnd()).join("\n").trim();
  const parts = [tidy(p.contract), ...LOCKED_SECTIONS.map(s => `## ${s}\n${tidy(p.sections[s])}`)];
  return createHash("sha256").update(parts.join("\n\n")).digest("hex");
}

/** Every path the plan lets the build change: the Code Map and the files named in its tasks. */
export const planScope = md => { const p = parsePlan(md); return [...new Set([...p.codeMapPaths, ...p.taskPaths])]; };
