// The console's view of every factory feature, kept in memory and rebuilt from GitHub. GitHub stays the system of
// record: a restart loses nothing, it just reads everything again. Webhooks refresh one feature at a time and push the
// change to open browsers; a periodic full read covers missed webhooks.
import { loadConfig } from "../../factory/scripts/lib/config.mjs";
import { toFeature, STATUS_MARK } from "./model.mjs";

export function createStore({ app, repos, fullRefreshMs = 60e3, debounceMs = 250, log = console }) {
  const features = new Map();
  const configs = new Map(); // repo -> {cfg, at}
  const listeners = new Set();
  const pending = new Map();
  let lastWebhook = 0, timer = null;

  const emit = (type, data) => { for (const l of listeners) { try { l(type, data); } catch { /* a closed stream */ } } };

  async function config(repo) {
    const hit = configs.get(repo);
    if (hit && Date.now() - hit.at < 10 * 60e3) return hit.cfg;
    const f = await app.asApp(repo).get(`{repo}/contents/.factory/factory.yml`);
    const cfg = loadConfig(Buffer.from(f.content, "base64").toString("utf8"));
    configs.set(repo, { cfg, at: Date.now() });
    return cfg;
  }

  async function readFeature(repo, issue) {
    const gh = app.asApp(repo);
    const comments = await gh.paginate(`{repo}/issues/${issue.number}/comments`);
    const status = comments.find(c => c.body?.startsWith(STATUS_MARK));
    return toFeature(issue, status?.body ?? null, repo);
  }

  function put(f) {
    const old = features.get(f.key);
    features.set(f.key, f);
    const strip = x => x && JSON.stringify({ ...x, in_stage_ms: 0 });
    if (strip(old) !== strip(f)) emit("feature", f);
  }

  async function refreshIssue(repo, number) {
    const issue = await app.asApp(repo).get(`{repo}/issues/${number}`);
    const labels = issue.labels.map(l => l.name);
    if (issue.pull_request || !labels.includes("factory")) return;
    put(await readFeature(repo, issue));
  }

  async function refreshRepo(repo) {
    const gh = app.asApp(repo);
    // Open features, plus anything that closed in the last 30 days.
    const since = new Date(Date.now() - 30 * 86400e3).toISOString();
    const issues = (await gh.paginate(`{repo}/issues?state=all&labels=factory&sort=updated&since=${since}`, 3)).filter(i => !i.pull_request);
    for (const i of issues) {
      const known = features.get(`${repo}#${i.number}`);
      if (known && known.updated_at === i.updated_at) continue; // nothing new on GitHub since we last read it
      put(await readFeature(repo, i));
    }
  }

  async function refreshAll() {
    for (const repo of repos) {
      try { await refreshRepo(repo); await config(repo); } catch (e) { log.error(`refresh ${repo}: ${e.message}`); emit("error", { repo, message: e.message }); }
    }
  }

  /** Called for each verified webhook. Bursts for one issue (label off, label on, comment edit) collapse into one read. */
  function onEvent(target) {
    lastWebhook = Date.now();
    if (!target || !repos.includes(target.repo)) return;
    const key = target.number ? `${target.repo}#${target.number}` : target.repo;
    clearTimeout(pending.get(key));
    pending.set(key, setTimeout(async () => {
      pending.delete(key);
      try { target.number ? await refreshIssue(target.repo, target.number) : await refreshRepo(target.repo); }
      catch (e) { log.error(`refresh ${key}: ${e.message}`); }
    }, debounceMs));
  }

  /** The stage records on the feature branch (triage.json, context.json, build.json, qa.json, quality.json). */
  async function records(repo, number) {
    const f = features.get(`${repo}#${number}`);
    if (!f?.branch) return {};
    const gh = app.asApp(repo);
    const dir = `specs/${number}-${f.branch.replace(/^factory\/\d+-/, "")}/factory`;
    let list = [];
    try { list = await gh.get(`{repo}/contents/${dir}?ref=${encodeURIComponent(f.branch)}`); }
    catch { try { list = await gh.get(`{repo}/contents/${dir}`); } catch { return {}; } } // merged: the branch may be gone
    const out = {};
    for (const item of list.filter(x => x.name.endsWith(".json"))) {
      try { const c = await gh.get(item.url.replace(/^https?:\/\/[^/]+/, "")); out[item.name.replace(/\.json$/, "")] = JSON.parse(Buffer.from(c.content, "base64").toString("utf8")); }
      catch { /* a record that will not parse is skipped */ }
    }
    return out;
  }

  return {
    list: () => [...features.values()].sort((a, b) => Number(b.open) - Number(a.open) || Date.parse(b.updated_at) - Date.parse(a.updated_at)),
    get: (repo, n) => features.get(`${repo}#${n}`),
    config, records, refreshAll, refreshIssue, onEvent,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    webhookAge: () => (lastWebhook ? Date.now() - lastWebhook : null),
    start() { refreshAll(); timer = setInterval(refreshAll, fullRefreshMs); timer.unref?.(); },
    stop() { clearInterval(timer); for (const t of pending.values()) clearTimeout(t); },
  };
}
