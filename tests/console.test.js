// Factory Console: model unit tests, then the whole server against a fake GitHub, including the Phase 4 exit test
// (a label change shows on an open tracker within 5 seconds).
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, request } from "node:http";
import { generateKeyPairSync, createHmac, createVerify } from "node:crypto";
import { readFileSync } from "node:fs";
import { toFeature, spendReport, issueBody, checkIntake, eventTarget } from "../console/lib/model.mjs";
import { appJwt } from "../console/lib/github-app.mjs";
import { verifyWebhook, sessions } from "../console/lib/http.mjs";
import { parseRequest } from "../factory/scripts/lib/request.mjs";
import { renderStatus, emptyState } from "../factory/scripts/lib/status.mjs";
import { createConsole } from "../console/server.mjs";

const REPO = "acme/shop";
const statusBody = state => renderStatus({ ...emptyState(), ...state }, { current: "build" });
const issue = (n, labels, extra = {}) => ({ number: n, title: `Feature ${n}`, html_url: `https://github.com/${REPO}/issues/${n}`, user: { login: "alice" }, state: "open",
  labels: labels.map(name => ({ name })), created_at: "2026-12-14T09:00:00Z", updated_at: "2026-12-15T09:00:00Z", body: "```yaml\npriority: High\n```", ...extra });

describe("console model", () => {
  it("builds a tracker row from the issue and the status comment", () => {
    const body = statusBody({ branch: "factory/7-psr-filter", pr: 9, rows: [
      { stage: "triage", result: "go", started: "2026-12-15T09:00:00Z", finished: "2026-12-15T09:01:00Z", cost: 0.05, run_url: "https://x/runs/1" },
      { stage: "build", result: "running", started: "2026-12-15T10:00:00Z", run_url: "https://x/runs/2" }] });
    const f = toFeature(issue(7, ["factory", "stage:build"]), body, REPO, Date.parse("2026-12-15T10:30:00Z"));
    expect(f).toMatchObject({ key: "acme/shop#7", stage: "build", stage_name: "Build", step: 5, waiting_on: "Build agent", on_people: false, in_stage_ms: 30 * 60e3,
      branch: "factory/7-psr-filter", pr: 9, spec_path: "specs/7-psr-filter/plan-psr-filter.md", last_run: "https://x/runs/2", spend: 0.05, priority: "High" });
  });
  it("shows a person as the one to act at the gates and when blocked", () => {
    expect(toFeature(issue(1, ["factory", "stage:spec-review"]), null, REPO)).toMatchObject({ on_people: true, waiting_on: "Spec approver" });
    expect(toFeature(issue(1, ["factory", "stage:qa", "factory:blocked"]), statusBody({ blocked: "QA failed" }), REPO)).toMatchObject({ blocked: true, blocked_reason: "QA failed", on_people: true });
    expect(toFeature(issue(1, ["factory", "stage:qa", "stage:build"]), null, REPO).stage).toBe("conflict");
  });
  it("writes an issue the factory's request parser reads back exactly", () => {
    const req = { repo: REPO, title: 'Add "PSR only" toggle', what: "A toggle: PSR only.\nSecond line", why: "Find vulnerable customers # fast", acceptance: "", priority: "Normal" };
    expect(checkIntake(req, [REPO])).toEqual([]);
    expect(parseRequest({ title: "ignored", body: issueBody(req, "alice") })).toEqual({ ok: true, request: { title: req.title, what: req.what, why: req.why, acceptance: "", priority: "Normal" } });
  });
  it("rejects incomplete intake", () => {
    expect(checkIntake({ repo: "other/x", title: "x".repeat(81), what: "", why: " ", priority: "Urgent" }, [REPO])).toHaveLength(5);
  });
  it("maps webhook events to the feature they concern", () => {
    const repository = { full_name: REPO };
    expect(eventTarget("issues", { repository, issue: { number: 4 } })).toEqual({ repo: REPO, number: 4 });
    expect(eventTarget("pull_request", { repository, pull_request: { head: { ref: "factory/12-x" } } })).toEqual({ repo: REPO, number: 12 });
    expect(eventTarget("workflow_run", { repository, workflow_run: { head_branch: "main" } })).toEqual({ repo: REPO, number: null });
    expect(eventTarget("pull_request", { repository, pull_request: { head: { ref: "feature/y" } } })).toBeNull();
    expect(eventTarget("ping", { repository })).toBeNull();
  });
  it("adds up spend per month and per feature", () => {
    const f = (n, rows) => ({ key: `${REPO}#${n}`, repo: REPO, number: n, title: `F${n}`, url: "", rows, spend: rows.reduce((a, r) => a + (r.cost ?? 0), 0), over_budget: null });
    const r = spendReport([f(1, [{ finished: "2026-12-01T00:00:00Z", cost: 2 }, { finished: "2026-11-30T00:00:00Z", cost: 1 }]), f(2, [{ finished: "2026-12-03T00:00:00Z", cost: 0.5 }])],
      { [REPO]: { feature_budget_usd: 15, monthly_budget_usd: 150 } });
    expect(r.byMonth).toEqual([{ repo: REPO, month: "2026-12", spent: 2.5, features: 2, budget: 150 }, { repo: REPO, month: "2026-11", spent: 1, features: 1, budget: 150 }]);
    expect(r.byFeature.map(x => x.spent)).toEqual([3, 0.5]);
  });
  it("signs App JWTs GitHub can verify, checks webhook signatures and signs sessions", () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
    const [h, b, s] = appJwt("Iv23abc", privateKey, 1000).split(".");
    expect(JSON.parse(Buffer.from(b, "base64url"))).toEqual({ iat: 940, exp: 1540, iss: "Iv23abc" });
    expect(createVerify("RSA-SHA256").update(`${h}.${b}`).verify(publicKey, Buffer.from(s, "base64url"))).toBe(true);
    const raw = Buffer.from('{"a":1}');
    expect(verifyWebhook("s3", raw, `sha256=${createHmac("sha256", "s3").update(raw).digest("hex")}`)).toBe(true);
    expect(verifyWebhook("s3", raw, `sha256=${createHmac("sha256", "other").update(raw).digest("hex")}`)).toBe(false);
    const ss = sessions("k"); const c = ss.create({ login: "a" });
    expect(ss.read(c).login).toBe("a");
    expect(ss.read(c.replace(/.$/, m => (m === "A" ? "B" : "A")))).toBeNull();
  });
});

// ── The server against a fake GitHub ────────────────────────────────────────────────────────────────────────────────
describe("console server", () => {
  const cfgYaml = readFileSync(new URL("../templates/target/.factory/factory.yml", import.meta.url), "utf8").replace(/davidwing-alt/g, "alice");
  const gh = { issues: new Map(), comments: new Map(), created: [], labelled: [], dispatched: [], users: { "tok-alice": "alice", "tok-mallory": "mallory" } };
  gh.issues.set(3, issue(3, ["factory", "stage:triage"]));
  gh.comments.set(3, [{ id: 1, body: statusBody({ rows: [{ stage: "triage", result: "running", started: "2026-12-15T09:00:00Z" }] }) }]);
  let fake, consoleSrv, base, store;
  const WEBHOOK_SECRET = "whsec";

  const json = (res, status, data) => { res.writeHead(status, { "content-type": "application/json" }); res.end(data == null ? "" : JSON.stringify(data)); };
  const body = req => new Promise(r => { let d = ""; req.on("data", c => (d += c)); req.on("end", () => r(d ? JSON.parse(d) : {})); });

  beforeAll(async () => {
    fake = createServer(async (req, res) => {
      const u = new URL(req.url, "http://x"), p = u.pathname, auth = req.headers.authorization ?? "";
      const R = `/repos/${REPO}`;
      if (p === "/login/oauth/access_token") { const b = await body(req); return json(res, 200, { access_token: `tok-${b.code}`, expires_in: 28800, refresh_token: "r" }); }
      if (p === "/user") return json(res, 200, { login: gh.users[auth.replace("Bearer ", "")], avatar_url: "" });
      if (p === `${R}/installation`) return json(res, 200, { id: 1 });
      if (p === "/app/installations/1/access_tokens") return json(res, 201, { token: "inst", expires_at: new Date(Date.now() + 3600e3).toISOString() });
      if (p === `${R}/contents/.factory/factory.yml`) return json(res, 200, { content: Buffer.from(cfgYaml).toString("base64") });
      if (p === R) return json(res, 200, { default_branch: "main" });
      if (p === `${R}/issues` && req.method === "GET") return json(res, 200, [...gh.issues.values()]);
      if (p === `${R}/issues` && req.method === "POST") {
        const b = await body(req); const n = 100 + gh.created.length;
        gh.created.push({ ...b, by: auth });
        gh.issues.set(n, issue(n, b.labels, { title: b.title, body: b.body }));
        return json(res, 201, { number: n, html_url: `https://github.com/${REPO}/issues/${n}`, labels: b.labels.map(name => ({ name })) });
      }
      let m;
      if ((m = /\/issues\/(\d+)\/comments$/.exec(p))) return json(res, 200, gh.comments.get(Number(m[1])) ?? []);
      if ((m = /\/issues\/(\d+)\/labels$/.exec(p))) { gh.labelled.push(Number(m[1])); return json(res, 200, []); }
      if ((m = /\/issues\/(\d+)$/.exec(p))) return gh.issues.has(Number(m[1])) ? json(res, 200, gh.issues.get(Number(m[1]))) : json(res, 404, { message: "Not Found" });
      if (p === `${R}/actions/workflows/factory.yml/dispatches`) { gh.dispatched.push({ ...(await body(req)), by: auth }); return json(res, 204); }
      if (p.startsWith(`${R}/contents/specs/`)) return json(res, 404, { message: "Not Found" });
      json(res, 404, { message: `fake: ${req.method} ${p}` });
    });
    await new Promise(r => fake.listen(0, r));
    const api = `http://127.0.0.1:${fake.address().port}`;
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
    const c = createConsole({ FACTORY_REPOS: REPO, GITHUB_APP_CLIENT_ID: "Iv23test", GITHUB_APP_CLIENT_SECRET: "cs", GITHUB_APP_PRIVATE_KEY: privateKey, WEBHOOK_SECRET,
      SESSION_SECRET: "sess", PUBLIC_URL: "http://console.test", GITHUB_API_URL: api, GITHUB_WEB_URL: api, FULL_REFRESH_MS: "600000" }, { log: { error: () => {} } });
    consoleSrv = c.server; store = c.store;
    await new Promise(r => consoleSrv.listen(0, r));
    base = `http://127.0.0.1:${consoleSrv.address().port}`;
    await store.refreshAll();
  });
  afterAll(() => { store?.stop(); consoleSrv?.close(); fake?.close(); });

  const call = (path, { method = "GET", headers = {}, data } = {}) => fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: data ? JSON.stringify(data) : undefined, redirect: "manual" });
  async function login(who) {
    const r1 = await call("/login");
    const state = new URL(r1.headers.get("location")).searchParams.get("state");
    const r2 = await call(`/auth/callback?code=${who}&state=${state}`);
    return { status: r2.status, cookie: r2.headers.get("set-cookie")?.split(";")[0] };
  }
  const signed = raw => `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(raw).digest("hex")}`;

  it("sends people who are not signed in to GitHub sign-in", async () => {
    const r = await call("/");
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe("/login");
    expect((await call("/api/features")).status).toBe(401);
  });
  it("lets in only people named in a repo's factory.yml", async () => {
    expect((await login("mallory")).status).toBe(403);
    const ok = await login("alice");
    expect(ok.status).toBe(302);
    expect(ok.cookie).toMatch(/^fc_session=/);
  });
  it("serves the pages with a strict content security policy", async () => {
    const { cookie } = await login("alice");
    const r = await call("/", { headers: { cookie } });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-security-policy")).toMatch(/default-src 'self'/);
    expect(await r.text()).toMatch(/Factory Console/);
  });
  it("lists features read from GitHub", async () => {
    const { cookie } = await login("alice");
    const d = await (await call("/api/features", { headers: { cookie } })).json();
    expect(d.features.map(f => [f.key, f.stage])).toEqual([["acme/shop#3", "triage"]]);
  });

  it("shows a stage change on an open tracker within 5 seconds of the label change (Phase 4 exit test)", async () => {
    const { cookie } = await login("alice");
    const seen = new Promise((resolve, reject) => {
      const req = request(`${base}/api/events`, { headers: { cookie } }, res => {
        let buf = "";
        res.on("data", c => {
          buf += c;
          for (const block of buf.split("\n\n")) {
            const data = /^event: feature\ndata: (.+)$/m.exec(block)?.[1];
            if (data && JSON.parse(data).stage === "analysis") { resolve(Date.now()); req.destroy(); }
          }
        });
      });
      req.on("error", e => { if (e.code !== "ECONNRESET") reject(e); });
      req.end();
    });
    await new Promise(r => setTimeout(r, 100)); // the stream is open
    // The pipeline moves the label; GitHub sends the webhook.
    gh.issues.set(3, issue(3, ["factory", "stage:analysis"], { updated_at: "2026-12-15T09:05:00Z" }));
    const t0 = Date.now();
    const raw = JSON.stringify({ action: "labeled", repository: { full_name: REPO }, issue: { number: 3 } });
    const w = await call("/webhook", { method: "POST", headers: { "x-github-event": "issues", "x-hub-signature-256": signed(raw) }, data: JSON.parse(raw) });
    expect(w.status).toBe(202);
    const shownAfter = (await seen) - t0;
    expect(shownAfter).toBeLessThan(5000);
  });

  it("refuses webhooks without a valid signature", async () => {
    const r = await call("/webhook", { method: "POST", headers: { "x-github-event": "issues", "x-hub-signature-256": "sha256=00" }, data: { repository: { full_name: REPO } } });
    expect(r.status).toBe(401);
  });

  it("creates the issue as the signed-in person, with the labels that start the pipeline", async () => {
    const { cookie } = await login("alice");
    const me = await (await call("/api/me", { headers: { cookie } })).json();
    const req = { repo: REPO, title: "PSR filter", what: "Filter to PSR customers", why: "Find vulnerable customers", acceptance: "", priority: "High" };
    expect((await call("/api/intake", { method: "POST", headers: { cookie }, data: req })).status).toBe(403); // no CSRF token
    const r = await call("/api/intake", { method: "POST", headers: { cookie, "x-csrf": me.csrf }, data: req });
    expect(r.status).toBe(201);
    const made = gh.created.at(-1);
    expect(made.by).toBe("Bearer tok-alice");
    expect(made.labels).toEqual(["factory", "factory:submitted"]);
    expect(parseRequest({ title: made.title, body: made.body }).request).toMatchObject({ what: req.what, why: req.why, priority: "High" });
    const bad = await call("/api/intake", { method: "POST", headers: { cookie, "x-csrf": me.csrf }, data: { ...req, title: "" } });
    expect(bad.status).toBe(422);
  });

  it("restarts a feature from a stage as the signed-in person", async () => {
    const { cookie } = await login("alice");
    const me = await (await call("/api/me", { headers: { cookie } })).json();
    expect(me.retry_stages).toEqual(["triage", "analysis", "spec", "build", "pr", "qa"]);
    const r = await call("/api/retry", { method: "POST", headers: { cookie, "x-csrf": me.csrf }, data: { repo: REPO, number: 3, stage: "qa" } });
    expect(r.status).toBe(202);
    expect(gh.dispatched.at(-1)).toEqual({ ref: "main", inputs: { issue: "3", from_stage: "qa" }, by: "Bearer tok-alice" });
    expect((await call("/api/retry", { method: "POST", headers: { cookie, "x-csrf": me.csrf }, data: { repo: REPO, number: 3, stage: "review" } })).status).toBe(422);
  });

  it("reports spend against the repo's budgets", async () => {
    const { cookie } = await login("alice");
    const d = await (await call("/api/spend", { headers: { cookie } })).json();
    expect(d.budgets[REPO]).toMatchObject({ feature_budget_usd: 15, monthly_budget_usd: 150 });
  });
});

describe("console address", () => {
  it("takes its address from the request when PUBLIC_URL is unset (an AWS-provided address)", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
    const { server } = createConsole({ FACTORY_REPOS: REPO, GITHUB_APP_CLIENT_ID: "Iv23test", GITHUB_APP_CLIENT_SECRET: "cs", GITHUB_APP_PRIVATE_KEY: privateKey, WEBHOOK_SECRET: "w", SESSION_SECRET: "s" }, { log: { error: () => {} } });
    await new Promise(r => server.listen(0, r));
    try {
      // fetch() will not send a custom Host header; the load balancer does, so use a raw request.
      const location = await new Promise((resolve, reject) => request({ port: server.address().port, path: "/login", headers: { host: "fc-1a2b.ecs.eu-west-1.on.aws", "x-forwarded-proto": "https" } },
        res => { res.resume(); resolve(res.headers.location); }).on("error", reject).end());
      expect(new URL(location).searchParams.get("redirect_uri")).toBe("https://fc-1a2b.ecs.eu-west-1.on.aws/auth/callback");
    } finally { server.close(); }
  });
});
