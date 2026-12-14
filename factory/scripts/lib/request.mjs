// Parses a feature request from an issue. Two shapes are accepted, and both give the same result:
//   1. A fenced ```yaml block (what the Factory Console writes).
//   2. The GitHub issue form's markdown: "### <field label>" headings, each followed by its value.
import YAML from "yaml";

const FIELDS = {
  what: ["what should change", "what"],
  why: ["why / who benefits", "why who benefits", "why"],
  acceptance: ["how we'll know it works", "how we will know it works", "acceptance"],
  priority: ["priority"],
};
const PRIORITIES = ["Low", "Normal", "High"];
const EMPTY = new Set(["", "_no response_", "none", "n/a"]);

const norm = s => s.toLowerCase().replace(/[^a-z0-9 /']+/g, " ").replace(/\s+/g, " ").trim();
const fieldFor = heading => Object.keys(FIELDS).find(k => FIELDS[k].includes(norm(heading)));

function fromYamlBlock(body) {
  const m = /```ya?ml\s*\n([\s\S]*?)\n```/.exec(body);
  if (!m) return null;
  const data = YAML.parse(m[1]) ?? {};
  const out = {};
  for (const [k, v] of Object.entries(data)) {
    const f = fieldFor(k) ?? (k in FIELDS ? k : null);
    if (f) out[f] = v == null ? "" : String(v);
  }
  if (data.title) out.title = String(data.title);
  return out;
}

function fromIssueForm(body) {
  const out = {};
  const parts = body.split(/^###\s+(.+)$/m);
  for (let i = 1; i < parts.length; i += 2) {
    const f = fieldFor(parts[i]);
    // A field ends at a horizontal rule: tools often append a signature footer after the last field.
    if (f) out[f] = parts[i + 1].split(/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/m)[0].trim();
  }
  return out;
}

/** @returns {{ok: true, request: object} | {ok: false, errors: string[]}} */
export function parseRequest({ title, body }) {
  body = String(body ?? "").replace(/\r\n/g, "\n");
  const raw = fromYamlBlock(body) ?? fromIssueForm(body);
  const clean = v => (v == null || EMPTY.has(String(v).trim().toLowerCase()) ? "" : String(v).trim());
  const request = {
    title: clean(raw.title) || String(title ?? "").replace(/^\[factory\]\s*/i, "").trim(),
    what: clean(raw.what),
    why: clean(raw.why),
    acceptance: clean(raw.acceptance),
    priority: clean(clean(raw.priority).split("\n")[0]) || "Normal",
  };
  const errors = [];
  if (!request.title) errors.push("The request has no title.");
  if (request.title.length > 80) errors.push("The title is longer than 80 characters.");
  if (!request.what) errors.push('"What should change" is empty.');
  if (!request.why) errors.push('"Why / who benefits" is empty.');
  const p = PRIORITIES.find(x => x.toLowerCase() === request.priority.toLowerCase());
  if (!p) errors.push(`Priority must be one of ${PRIORITIES.join(", ")}.`);
  else request.priority = p;
  return errors.length ? { ok: false, errors } : { ok: true, request };
}

/** A branch-safe slug: lowercase words joined by hyphens, at most 40 characters. */
export function slugify(text) {
  const s = String(text).toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (s.length <= 40) return s || "feature";
  const cut = s.slice(0, 41);
  return (cut.includes("-") ? cut.slice(0, cut.lastIndexOf("-")) : s.slice(0, 40)).replace(/-+$/g, "") || "feature";
}
