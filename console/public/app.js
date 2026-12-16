// Factory Console client. Renders from the console's JSON API; every string goes through textContent.
const $ = s => document.querySelector(s);
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return el;
}
const ago = ms => { if (ms == null) return "—"; const m = Math.round(ms / 60e3); return m < 1 ? "just now" : m < 60 ? `${m} min` : m < 1440 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${Math.floor(m / 1440)} d ${Math.floor((m % 1440) / 60)} h`; };
const when = iso => (iso ? new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "");
const money = n => (n == null ? "—" : `$${Number(n).toFixed(2)}`);
const gh = (f, path) => `https://github.com/${f.repo}/${path}`;

let me = null;
async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { "content-type": "application/json", ...(me ? { "x-csrf": me.csrf } : {}), ...(opts.headers ?? {}) } });
  if (res.status === 401) { location.href = "/login"; throw new Error("signed out"); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.errors?.join(" ") ?? data.error ?? res.statusText), { data });
  return data;
}

async function boot() {
  me = await api("/api/me");
  document.querySelectorAll("[data-nav]").forEach(a => a.classList.toggle("on", a.dataset.nav === document.body.dataset.page));
  $("#who").replaceChildren(h("span", {}, `@${me.login}`), h("button", { class: "link", onclick: async () => { await fetch("/logout", { method: "POST", headers: { "x-csrf": me.csrf } }); location.href = "/login"; } }, "Sign out"));
  ({ tracker, new: intake, spend })[document.body.dataset.page]();
}

// ── Tracker ─────────────────────────────────────────────────────────────────────────────────────────────────────────
const features = new Map();
// The "Show closed" choice is remembered per browser; storage can be unavailable (private windows), so it is optional.
const remembered = (() => { try { return localStorage.getItem("fc.showClosed") === "1"; } catch { return false; } })();
const setShowClosed = v => { showClosed = v; try { localStorage.setItem("fc.showClosed", v ? "1" : "0"); } catch { /* not kept */ } renderTracker(); };
let showClosed = remembered, live = "connecting", flashKey = null;

function stepper(f) {
  return h("ol", { class: "steps", "aria-label": `Stage ${f.step + 1} of ${me.steps.length}: ${f.stage_name}` },
    me.steps.map((id, i) => {
      const s = me.stages.find(x => x.id === id);
      const cls = i < f.step || f.stage === "merged" ? "done" : i === f.step ? (f.blocked ? "now blocked" : f.on_people ? "now people" : "now") : "";
      return h("li", { class: cls, title: s?.name ?? id });
    }));
}

function row(f) {
  const links = [h("a", { href: f.url, target: "_blank", rel: "noopener" }, "Issue"),
    f.spec_path && f.branch && h("a", { href: gh(f, `blob/${f.branch}/${f.spec_path}`), target: "_blank", rel: "noopener" }, "Spec"),
    f.pr && h("a", { href: gh(f, `pull/${f.pr}`), target: "_blank", rel: "noopener" }, `PR #${f.pr}`),
    f.last_run && h("a", { href: f.last_run, target: "_blank", rel: "noopener" }, "Latest run")].filter(Boolean);
  return h("tr", { class: `${f.key === flashKey ? "flash" : ""} ${f.open ? "" : "closed"}`, "data-key": f.key },
    h("td", {}, h("button", { class: "title link", onclick: () => detail(f) }, f.title), h("div", { class: "muted small" }, `${f.repo} #${f.number}${f.priority ? ` · ${f.priority}` : ""}`)),
    h("td", {}, stepper(f), h("div", { class: `stage ${f.blocked ? "bad" : f.on_people ? "people" : ""}` }, f.blocked ? `Blocked in ${f.stage_name}` : f.stage_name)),
    h("td", {}, f.waiting_on),
    h("td", { class: "num" }, ago(f.since ? Date.now() - Date.parse(f.since) : null)),
    h("td", { class: "num" }, money(f.spend)),
    h("td", { class: "links" }, links));
}

function renderTracker() {
  const list = [...features.values()].filter(f => showClosed || f.open)
    .sort((a, b) => Number(b.open) - Number(a.open) || Date.parse(b.updated_at) - Date.parse(a.updated_at));
  const head = h("div", { class: "bar" },
    h("h1", {}, "Features"),
    h("span", { class: `live ${live}`, title: live === "live" ? "Updates arrive as GitHub reports them" : "Live updates are down; refreshing every 30 seconds" }, live === "live" ? "Live" : live === "polling" ? "Polling every 30 s" : "Connecting…"),
    h("label", { class: "toggle" }, h("input", { type: "checkbox", checked: showClosed, onchange: e => setShowClosed(e.target.checked) }), "Show closed"),
    h("a", { class: "button", href: "/new" }, "New feature"));
  const table = list.length
    ? h("div", { class: "scroll" }, h("table", { class: "features" },
        h("thead", {}, h("tr", {}, ["Feature", "Stage", "Waiting on", "In stage", "Spend", "Links"].map(t => h("th", { scope: "col" }, t)))),
        h("tbody", {}, list.map(row))))
    : emptyState();
  function emptyState() {
    const closed = [...features.values()].filter(f => !f.open).length;
    if (showClosed || !closed) return h("p", { class: "empty" }, "No factory features yet. ", h("a", { href: "/new" }, "Submit one"));
    return h("p", { class: "empty" }, `No open features. ${closed} closed ${closed === 1 ? "feature is" : "features are"} hidden: `,
      h("button", { class: "link", onclick: () => setShowClosed(true) }, "show them"), " or ", h("a", { href: "/new" }, "submit a new one"), ".");
  }
  $("#app").replaceChildren(head, table);
}

async function loadFeatures() {
  const d = await api("/api/features");
  for (const f of d.features) features.set(f.key, f);
  renderTracker();
}

async function tracker() {
  await loadFeatures();
  let poll = null;
  const startPolling = () => { if (!poll) { live = "polling"; renderTracker(); poll = setInterval(() => loadFeatures().catch(() => {}), 30e3); } };
  const es = new EventSource("/api/events");
  es.onopen = () => { if (poll) { clearInterval(poll); poll = null; } live = "live"; renderTracker(); loadFeatures().catch(() => {}); };
  es.onerror = () => startPolling();
  es.addEventListener("feature", e => {
    const f = JSON.parse(e.data);
    features.set(f.key, f);
    flashKey = f.key;
    renderTracker();
    setTimeout(() => { if (flashKey === f.key) { flashKey = null; document.querySelector(`tr[data-key="${CSS.escape(f.key)}"]`)?.classList.remove("flash"); } }, 2500);
    if ($("#detail").open && $("#detail").dataset.key === f.key) detail(f, { keepOpen: true });
  });
  setInterval(renderTracker, 60e3); // time in stage
  const key = new URLSearchParams(location.search).get("feature");
  if (key && features.get(key)) detail(features.get(key));
}

// ── Detail panel ────────────────────────────────────────────────────────────────────────────────────────────────────
async function detail(f, { keepOpen } = {}) {
  const dlg = $("#detail");
  dlg.dataset.key = f.key;
  if (!keepOpen) { dlg.replaceChildren(h("p", { class: "muted" }, "Loading…")); dlg.showModal(); }
  let d;
  try { d = await api(`/api/feature?repo=${encodeURIComponent(f.repo)}&number=${f.number}`); }
  catch (e) { dlg.replaceChildren(h("p", { class: "bad" }, e.message), h("button", { onclick: () => dlg.close() }, "Close")); return; }
  const x = d.feature, r = d.records;
  const name = id => me.stages.find(s => s.id === id)?.name ?? id;
  const sections = [
    h("header", { class: "dhead" }, h("div", {}, h("h2", { id: "detail-title" }, x.title), h("div", { class: "muted" }, `${x.repo} #${x.number} · by @${x.author} · ${x.stage_name}`)),
      h("button", { class: "close", "aria-label": "Close", onclick: () => dlg.close() }, "×")),
    x.blocked && h("div", { class: "callout bad" }, h("strong", {}, "Blocked. "), x.blocked_reason ?? "See the status comment on the issue."),
    stepper(x),
    h("h3", {}, "History"),
    h("div", { class: "scroll" }, h("table", { class: "history" }, h("thead", {}, h("tr", {}, ["Stage", "Result", "Started", "Took", "Cost", "Run"].map(t => h("th", {}, t)))),
      h("tbody", {}, x.rows.map(row => h("tr", {}, h("td", {}, name(row.stage)), h("td", {}, row.result === "running" && row.stage === "spec-review" ? "waiting for approval" : row.result ?? "running"),
        h("td", {}, when(row.started)), h("td", { class: "num" }, row.finished ? ago(Date.parse(row.finished) - Date.parse(row.started)).replace("just now", "<1 min") : "…"),
        h("td", { class: "num" }, row.cost != null ? money(row.cost) : ""), h("td", {}, row.run_url ? h("a", { href: row.run_url, target: "_blank", rel: "noopener" }, "logs") : ""))))),
      h("p", { class: "muted small" }, `Spent ${money(x.spend)}${x.spec_hash ? ` · spec lock ${x.spec_hash.slice(0, 12)}` : ""}${x.approved_by ? ` · approved by @${x.approved_by}` : ""}`)),
    ...records(r),
    retryForm(x),
  ];
  dlg.replaceChildren(...sections.filter(Boolean));
}

function records(r) {
  const out = [];
  if (r.triage) out.push(h("h3", {}, "Triage"), h("p", {}, `${r.triage.decision} · size ${r.triage.size ?? "?"} · risk ${r.triage.risk ?? "?"}`, r.triage.summary ? h("span", { class: "muted" }, ` — ${r.triage.summary}`) : ""));
  if (r.context?.summary) out.push(h("h3", {}, "Codebase analysis"), h("p", {}, r.context.summary));
  if (r.build) out.push(h("h3", {}, "Build"), h("p", {}, `${r.build.status}, ${r.build.tasks_done}/${r.build.tasks_total} tasks`), list((r.build.checks ?? []).map(c => `${c.passed ? "✓" : "✗"} ${c.command}`)));
  const q = r.quality;
  if (q) {
    out.push(h("h3", {}, "Quality"), h("p", {}, `Verdict: ${q.verdict} on pass ${Number(q.pass) + 1} · ${q.blocking.length} blocking, ${q.medium.length} for the reviewer, ${q.low.length} minor`));
    out.push(list((q.checks ?? []).map(c => `${c.passed ? "✓" : "✗"} ${c.command}${c.seconds != null ? ` (${c.seconds}s)` : ""}`)));
    if (q.conformance?.length) out.push(h("h4", {}, "Acceptance criteria → tests"), list(q.conformance.map(m => `${m.ac}: ${m.files.join(", ") || "no test"}`)));
    const findings = [...q.blocking, ...q.medium];
    if (findings.length) out.push(h("h4", {}, "Findings"), list(findings.map(f => `${f.source ?? ""} ${f.severity ?? ""} ${f.file ? `${f.file}${f.line ? `:${f.line}` : ""} ` : ""}${f.title}`)));
  } else if (r.qa?.ac_map) out.push(h("h3", {}, "QA"), list(r.qa.ac_map.map(m => `${m.ac}: ${(m.tests ?? []).map(t => t.title ?? t).join(", ") || "no test"}`)));
  return out;
}
const list = items => (items.length ? h("ul", { class: "plain" }, items.map(i => h("li", {}, i))) : null);

function retryForm(f) {
  if (!me.can_retry.includes(f.repo) || !f.open) return null;
  const sel = h("select", { id: "retry-stage", "aria-label": "Stage to restart from" }, me.retry_stages.map(s => h("option", { value: s, selected: s === "triage" }, s)));
  const msg = h("p", { class: "small", role: "status" });
  return h("form", { class: "retry", onsubmit: async e => {
    e.preventDefault();
    if (!confirm(`Restart #${f.number} from ${sel.value}? This starts paid agent runs.`)) return;
    msg.textContent = "Starting…"; msg.className = "small";
    try { msg.textContent = (await api("/api/retry", { method: "POST", body: JSON.stringify({ repo: f.repo, number: f.number, stage: sel.value }) })).message; }
    catch (err) { msg.textContent = err.message; msg.className = "small bad"; }
  } }, h("h3", {}, "Restart from a stage"), h("div", { class: "row" }, sel, h("button", { type: "submit" }, "Restart")), msg,
  h("p", { class: "muted small" }, "qa and pr need a recorded Gate 1 approval; build re-runs Gate 1."));
}

// ── Intake ──────────────────────────────────────────────────────────────────────────────────────────────────────────
function intake() {
  if (!me.can_submit.length) { $("#app").replaceChildren(h("h1", {}, "New feature"), h("p", {}, "You are not a submitter for any onboarded app.")); return; }
  const field = (id, label, input, hint) => h("div", { class: "field" }, h("label", { for: id }, label), hint && h("p", { class: "hint", id: `${id}-hint` }, hint), input);
  const ta = (id, req, hint) => h("textarea", { id, name: id, rows: 4, required: req, maxlength: 4000, "aria-describedby": hint ? `${id}-hint` : null });
  const errors = h("div", { role: "alert", class: "errors" });
  const form = h("form", { class: "intake", novalidate: true, onsubmit: submit },
    field("repo", "Target app", h("select", { id: "repo", name: "repo", required: true }, me.can_submit.map(r => h("option", { value: r }, r)))),
    field("title", "Title", h("input", { id: "title", name: "title", required: true, maxlength: 80, autocomplete: "off" }), "Up to 80 characters. Becomes the issue title."),
    field("what", "What should change", ta("what", true, true), "The need, in your words."),
    field("why", "Why / who benefits", ta("why", true)),
    field("acceptance", "How we'll know it works (optional)", ta("acceptance", false, true), "Seeds the acceptance criteria."),
    field("priority", "Priority", h("select", { id: "priority", name: "priority" }, ["Normal", "High", "Low"].map(p => h("option", { value: p }, p))), "Orders the queue. It never skips a gate."),
    errors,
    h("button", { type: "submit" }, "Submit to the factory"));
  $("#app").replaceChildren(h("div", { class: "narrow" }, h("h1", {}, "New feature"),
    h("p", { class: "muted" }, "This creates an issue in the app's repo under your name. Triage starts straight away; you approve the spec before anything is built."), form));

  async function submit(e) {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    const btn = form.querySelector("button[type=submit]");
    btn.disabled = true; errors.replaceChildren();
    try {
      const r = await api("/api/intake", { method: "POST", body: JSON.stringify(data) });
      $("#app").replaceChildren(h("div", { class: "narrow" }, h("h1", {}, "Submitted"),
        h("p", {}, "Created ", h("a", { href: r.url, target: "_blank", rel: "noopener" }, `${data.repo} #${r.number}`), ". Triage starts in a moment."),
        h("p", {}, h("a", { class: "button", href: `/?feature=${encodeURIComponent(r.key)}` }, "Follow it on the tracker"), " ", h("a", { href: "/new" }, "Submit another"))));
    } catch (err) {
      errors.replaceChildren(h("ul", {}, (err.data?.errors ?? [err.message]).map(m => h("li", {}, m))));
      btn.disabled = false;
    }
  }
}

// ── Spend ───────────────────────────────────────────────────────────────────────────────────────────────────────────
async function spend() {
  const d = await api("/api/spend");
  const bar = (spent, budget) => (budget ? h("meter", { min: 0, max: budget, value: Math.min(spent, budget), high: budget * 0.8, optimum: 0, title: `${money(spent)} of ${money(budget)}` }) : "");
  $("#app").replaceChildren(
    h("h1", {}, "Spend"),
    h("p", { class: "muted" }, "Model cost the factory recorded per stage, from each feature's status comment. Budgets come from each repo's factory.yml."),
    h("h2", {}, "By month"),
    d.byMonth.length ? h("div", { class: "scroll" }, h("table", {}, h("thead", {}, h("tr", {}, ["Month", "Repo", "Features", "Spent", "Monthly budget", ""].map(t => h("th", {}, t)))),
      h("tbody", {}, d.byMonth.map(m => h("tr", {}, h("td", {}, m.month), h("td", {}, m.repo), h("td", { class: "num" }, m.features), h("td", { class: "num" }, money(m.spent)), h("td", { class: "num" }, money(m.budget)), h("td", {}, bar(m.spent, m.budget)))))))
      : h("p", { class: "empty" }, "No spend recorded yet."),
    h("h2", {}, "By feature"),
    d.byFeature.length ? h("div", { class: "scroll" }, h("table", {}, h("thead", {}, h("tr", {}, ["Feature", "Spent", "Feature budget", ""].map(t => h("th", {}, t)))),
      h("tbody", {}, d.byFeature.map(f => h("tr", {}, h("td", {}, h("a", { href: `/?feature=${encodeURIComponent(f.key)}` }, `${f.repo} #${f.number} ${f.title}`), f.over_budget ? h("span", { class: "bad small" }, ` over budget`) : ""),
        h("td", { class: "num" }, money(f.spent)), h("td", { class: "num" }, money(f.budget)), h("td", {}, bar(f.spent, f.budget)))))))
      : h("p", { class: "empty" }, "No spend recorded yet."));
}

boot().catch(e => { if (e.message !== "signed out") $("#app").replaceChildren(h("p", { class: "bad" }, `Could not load: ${e.message}`)); });
