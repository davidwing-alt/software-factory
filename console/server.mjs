#!/usr/bin/env node
// The Factory Console: intake form, live tracker, detail panel, retry from stage, spend view.
// It stores nothing of its own: it reads GitHub (as the factory's App) and writes only issues and workflow runs
// (as the signed-in person). Configuration comes from the environment; see console/README.md.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { githubApp } from "./lib/github-app.mjs";
import { createStore } from "./lib/store.mjs";
import { sessions, parseCookies, readBody, send, verifyWebhook, SECURITY_HEADERS } from "./lib/http.mjs";
import { eventTarget, checkIntake, issueBody, spendReport, STEPS } from "./lib/model.mjs";
import { STAGES, ENTRY_POINTS } from "../factory/scripts/lib/stages.mjs";

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), "public");
const STATIC = { "/": "index.html", "/new": "new.html", "/spend": "spend.html", "/app.js": "app.js", "/app.css": "app.css", "/favicon.svg": "favicon.svg" };
const TYPES = { html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8", svg: "image/svg+xml" };
const RETRY_STAGES = ENTRY_POINTS.filter(s => s !== "review");

export function createConsole(env = process.env, { fetchImpl = fetch, log = console } = {}) {
  const required = ["FACTORY_REPOS", "GITHUB_APP_CLIENT_ID", "GITHUB_APP_CLIENT_SECRET", "GITHUB_APP_PRIVATE_KEY", "WEBHOOK_SECRET", "SESSION_SECRET"];
  const missing = required.filter(k => !env[k]);
  if (missing.length) throw new Error(`Missing configuration: ${missing.join(", ")}`);
  const repos = env.FACTORY_REPOS.split(",").map(s => s.trim()).filter(Boolean);
  // The console's own address. Without PUBLIC_URL it comes from each request (the load balancer's Host and
  // X-Forwarded-Proto), so an AWS-provided address works without configuration. GitHub only accepts the sign-in
  // callback registered on the App, so a forged Host header cannot redirect a sign-in elsewhere.
  const baseOf = req => (env.PUBLIC_URL ? env.PUBLIC_URL.replace(/\/$/, "") : `${String(req.headers["x-forwarded-proto"] ?? "http").split(",")[0].trim()}://${req.headers.host ?? "localhost"}`);
  const app = githubApp({ clientId: env.GITHUB_APP_CLIENT_ID, clientSecret: env.GITHUB_APP_CLIENT_SECRET, privateKey: env.GITHUB_APP_PRIVATE_KEY.replace(/\\n/g, "\n"),
    api: env.GITHUB_API_URL || "https://api.github.com", web: env.GITHUB_WEB_URL || "https://github.com", fetchImpl });
  const store = createStore({ app, repos, fullRefreshMs: Number(env.FULL_REFRESH_MS || 60e3), log });
  const sess = sessions(env.SESSION_SECRET);
  const pendingLogins = new Map(); // state -> created
  const cookie = (req, name, value, maxAge) => `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax${baseOf(req).startsWith("https://") ? "; Secure" : ""}${maxAge != null ? `; Max-Age=${maxAge}` : ""}`;

  // Who may use the console, from each repo's factory.yml: submitters, spec approvers and code owners.
  async function roles(login) {
    const out = { submit: [], retry: [], any: false };
    for (const repo of repos) {
      try {
        const g = (await store.config(repo)).gates;
        if (g.submitters.includes(login)) out.submit.push(repo);
        if ([...g.submitters, ...g.spec_approvers].includes(login)) out.retry.push(repo);
        if ([...g.submitters, ...g.spec_approvers, ...g.code_owners].includes(login)) out.any = true;
      } catch (e) { log.error(`config ${repo}: ${e.message}`); }
    }
    return out;
  }

  async function userToken(s) {
    if (s.expires && s.refresh && s.expires - Date.now() < 5 * 60e3) Object.assign(s, await app.refreshUser(s.refresh));
    return s.token;
  }

  const routes = {
    "GET /healthz": (req, res) => send(res, 200, { ok: true, features: store.list().length, webhook_age_ms: store.webhookAge() }),

    "GET /login": (req, res) => {
      const state = app.newState();
      pendingLogins.set(state, Date.now());
      for (const [k, t] of pendingLogins) if (Date.now() - t > 10 * 60e3) pendingLogins.delete(k);
      res.writeHead(302, { location: app.authorizeUrl({ redirectUri: `${baseOf(req)}/auth/callback`, state }), ...SECURITY_HEADERS }).end();
    },

    "GET /auth/callback": async (req, res, url) => {
      const state = url.searchParams.get("state"), code = url.searchParams.get("code");
      if (!state || !pendingLogins.delete(state) || !code) return send(res, 400, page("Sign-in failed", "The sign-in link expired or was not started here. <a href=\"/login\">Try again</a>."), TYPES.html);
      const t = await app.exchangeCode(code, `${baseOf(req)}/auth/callback`);
      const user = await app.asUser(t.token).get("/user");
      const r = await roles(user.login);
      if (!r.any) return send(res, 403, page("Not on the list", `@${esc(user.login)} is not a submitter, spec approver or code owner of any onboarded repo.`), TYPES.html);
      const c = sess.create({ login: user.login, avatar: user.avatar_url, ...t });
      res.writeHead(302, { location: "/", "set-cookie": cookie(req, "fc_session", c), ...SECURITY_HEADERS }).end();
    },

    "POST /logout": (req, res, url, s) => { sess.destroy(s.id); res.writeHead(303, { location: "/login", "set-cookie": cookie(req, "fc_session", "", 0) }).end(); },

    "GET /api/me": async (req, res, url, s) => {
      const r = await roles(s.login);
      send(res, 200, { login: s.login, avatar: s.avatar, csrf: s.csrf, repos, can_submit: r.submit, can_retry: r.retry,
        stages: STAGES, steps: STEPS, retry_stages: RETRY_STAGES });
    },

    "GET /api/features": (req, res) => send(res, 200, { features: store.list(), webhook_age_ms: store.webhookAge() }),

    "GET /api/feature": async (req, res, url) => {
      const repo = url.searchParams.get("repo"), n = Number(url.searchParams.get("number"));
      if (!repos.includes(repo)) return send(res, 404, { error: "unknown repo" });
      const f = store.get(repo, n);
      if (!f) return send(res, 404, { error: "unknown feature" });
      send(res, 200, { feature: f, records: await store.records(repo, n) });
    },

    "GET /api/spend": async (req, res) => {
      const budgets = {};
      for (const repo of repos) { try { budgets[repo] = (await store.config(repo)).limits; } catch { budgets[repo] = {}; } }
      send(res, 200, { ...spendReport(store.list(), budgets), budgets });
    },

    "GET /api/events": (req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no", ...SECURITY_HEADERS });
      res.write("retry: 3000\n\n");
      const off = store.subscribe((type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`));
      const beat = setInterval(() => res.write(": keep-alive\n\n"), 20e3);
      req.on("close", () => { off(); clearInterval(beat); });
    },

    "POST /api/intake": async (req, res, url, s, body) => {
      const input = JSON.parse(body.toString("utf8") || "{}");
      const errors = checkIntake(input, repos);
      if (errors.length) return send(res, 422, { errors });
      if (!(await roles(s.login)).submit.includes(input.repo)) return send(res, 403, { errors: [`@${s.login} is not a submitter for ${input.repo}.`] });
      // Created as the person, so the issue shows who asked and the factory's submitter allowlist applies.
      const issue = await app.asUser(await userToken(s)).post(`/repos/${input.repo}/issues`, { title: input.title.trim(), body: issueBody(input, s.login), labels: ["factory", "factory:submitted"] });
      // A submitter without triage rights cannot label; the App makes sure the labels that start the pipeline are there.
      const have = issue.labels.map(l => l.name);
      if (!have.includes("factory:submitted")) await app.asApp(input.repo).post(`{repo}/issues/${issue.number}/labels`, { labels: ["factory", "factory:submitted"] });
      store.onEvent({ repo: input.repo, number: issue.number });
      send(res, 201, { number: issue.number, url: issue.html_url, key: `${input.repo}#${issue.number}` });
    },

    "POST /api/retry": async (req, res, url, s, body) => {
      const { repo, number, stage } = JSON.parse(body.toString("utf8") || "{}");
      if (!repos.includes(repo) || !Number(number) || !RETRY_STAGES.includes(stage)) return send(res, 422, { errors: ["Choose a feature and a stage."] });
      if (!(await roles(s.login)).retry.includes(repo)) return send(res, 403, { errors: [`@${s.login} may not restart factory runs in ${repo}.`] });
      // Dispatched as the person: the run's actor is them, and the pipeline's own allowlist check applies.
      const u = app.asUser(await userToken(s));
      const meta = await u.get(`/repos/${repo}`);
      await u.post(`/repos/${repo}/actions/workflows/factory.yml/dispatches`, { ref: meta.default_branch, inputs: { issue: String(number), from_stage: stage } });
      send(res, 202, { ok: true, message: `Restarting #${number} from ${stage}. The tracker updates when the run moves the stage label.` });
    },

    "POST /webhook": async (req, res, url, s, body) => {
      if (!verifyWebhook(env.WEBHOOK_SECRET, body, req.headers["x-hub-signature-256"])) return send(res, 401, { error: "bad signature" });
      const event = req.headers["x-github-event"];
      let payload; try { payload = JSON.parse(body.toString("utf8")); } catch { return send(res, 400, { error: "bad json" }); }
      store.onEvent(eventTarget(event, payload));
      send(res, 202, { ok: true });
    },
  };
  const OPEN = new Set(["GET /healthz", "GET /login", "GET /auth/callback", "POST /webhook"]);

  async function handle(req, res) {
    const url = new URL(req.url, baseOf(req));
    const key = `${req.method} ${url.pathname}`;
    try {
      if (req.method === "GET" && url.pathname in STATIC) {
        const file = STATIC[url.pathname];
        const isPage = file.endsWith(".html");
        if (isPage && !sess.read(parseCookies(req.headers.cookie).fc_session)) { res.writeHead(302, { location: "/login" }).end(); return; }
        return send(res, 200, readFileSync(join(PUBLIC, file)), TYPES[file.split(".").pop()], isPage ? {} : { "cache-control": "public, max-age=300" });
      }
      const route = routes[key];
      if (!route) return send(res, 404, { error: "not found" });
      const body = req.method === "POST" ? await readBody(req) : null;
      if (OPEN.has(key)) return await route(req, res, url, null, body);
      const s = sess.read(parseCookies(req.headers.cookie).fc_session);
      if (!s) return send(res, 401, { error: "Sign in again.", login: "/login" });
      // Every state-changing request carries the session's CSRF token.
      if (req.method === "POST" && req.headers["x-csrf"] !== s.csrf) return send(res, 403, { error: "Missing or stale CSRF token. Reload the page." });
      return await route(req, res, url, s, body);
    } catch (e) {
      log.error(`${key}: ${e.stack ?? e.message}`);
      if (!res.headersSent) send(res, e.status === 413 ? 413 : 502, { error: e.status === 413 ? "Too large." : `GitHub said: ${e.message}` });
    }
  }

  const server = createServer(handle);
  server.headersTimeout = 65e3; server.keepAliveTimeout = 125e3; // longer than the load balancer's idle timeout
  return { server, store, app };
}

const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const page = (title, html) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)} · Factory Console</title><link rel="stylesheet" href="/app.css"><main class="narrow"><h1>${esc(title)}</h1><p>${html}</p></main>`;

if (import.meta.url === `file://${process.argv[1]}`) {
  const { server, store } = createConsole();
  const port = Number(process.env.PORT || 8080);
  server.listen(port, () => { console.log(`Factory Console on :${port}`); store.start(); });
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { store.stop(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 5000).unref(); });
}
