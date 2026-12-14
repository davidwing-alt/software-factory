// The sticky status comment on each factory issue: a table with one row per stage run, rewritten at every
// transition. Machine-readable state rides along in a hidden HTML comment, so the next job can update it.
import { STAGES } from "./stages.mjs";

const MARK = "<!-- factory-status -->";
const STATE = /<!-- factory-state (\{[\s\S]*?\}) -->/;

export const emptyState = () => ({ rows: [], branch: null, pr: null, spec_hash: null, approved_by: null, approved_at: null, blocked: null });

export function readState(body) {
  const m = body && STATE.exec(body);
  try { return m ? { ...emptyState(), ...JSON.parse(m[1]) } : emptyState(); } catch { return emptyState(); }
}

const fmtTime = iso => (iso ? iso.replace("T", " ").replace(/:\d\d(\.\d+)?Z$/, " UTC") : "");
const dur = (a, b) => {
  if (!a || !b) return "";
  const s = Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
};
const cell = s => String(s ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");

export function renderStatus(state, { current } = {}) {
  const stage = STAGES.find(s => s.id === current);
  const lines = [MARK, "### Software factory status", ""];
  if (state.blocked) lines.push(`> [!CAUTION]`, `> **Blocked:** ${cell(state.blocked)}`, "");
  else if (stage) lines.push(`**Now:** ${stage.name} · waiting on: ${stage.who}`, "");
  lines.push("| Stage | Result | Started | Finished | Took | Cost | Run |", "| --- | --- | --- | --- | --- | --- | --- |");
  for (const r of state.rows) {
    const name = STAGES.find(s => s.id === r.stage)?.name ?? r.stage;
    const result = r.result === "running" && r.stage === "spec-review" ? "waiting for approval" : r.result ?? "running";
    lines.push(`| ${cell(name)} | ${cell(result)} | ${fmtTime(r.started)} | ${fmtTime(r.finished)} | ${dur(r.started, r.finished)} | ${r.cost != null ? "$" + Number(r.cost).toFixed(2) : ""} | ${r.run_url ? `[logs](${r.run_url})` : ""} |`);
  }
  const extra = [];
  if (state.branch) extra.push(`Branch: \`${state.branch}\``);
  if (state.pr) extra.push(`PR: #${state.pr}`);
  if (state.spec_hash) extra.push(`Spec lock: \`${state.spec_hash.slice(0, 12)}\``);
  if (state.approved_by) extra.push(`Spec approved by @${state.approved_by} at ${fmtTime(state.approved_at)}`);
  if (extra.length) lines.push("", extra.join(" · "));
  lines.push("", "_Updated by the factory at every step. Do not edit this comment._", `<!-- factory-state ${JSON.stringify(state)} -->`);
  return lines.join("\n");
}

/** Records the start or end of a stage run in the state. */
export function recordStage(state, { stage, result, cost, run_url, now = new Date().toISOString() }) {
  const open = [...state.rows].reverse().find(r => r.stage === stage && !r.finished);
  if (result === "running" || !open) {
    if (result === "running") { state.rows.push({ stage, result: "running", started: now, run_url }); return state; }
    state.rows.push({ stage, result, started: now, finished: now, run_url, cost });
    return state;
  }
  Object.assign(open, { result, finished: now, ...(cost != null ? { cost } : {}), ...(run_url ? { run_url } : {}) });
  return state;
}

export async function loadStatus(gh, issue) {
  const comments = await gh.paginate(`/{repo}/issues/${issue}/comments`);
  const c = comments.find(x => x.body?.startsWith(MARK));
  return { id: c?.id ?? null, state: readState(c?.body) };
}

export async function saveStatus(gh, issue, { id, state }, current) {
  const body = renderStatus(state, { current });
  if (id) await gh.patch(`/{repo}/issues/comments/${id}`, { body });
  else ({ id } = await gh.post(`/{repo}/issues/${issue}/comments`, { body }));
  return id;
}
