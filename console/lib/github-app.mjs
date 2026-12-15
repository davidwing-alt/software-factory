// The console's GitHub access, all through the factory's GitHub App:
//   - an installation token per repo, for reading issues, comments and stage records (the console's own reads)
//   - the signed-in person's user token (OAuth through the App), for creating issues and restarting runs, so GitHub
//     records the person, not the App, as the actor and the factory's allowlists apply to them
import { createSign, randomBytes } from "node:crypto";

const b64url = b => Buffer.from(b).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

/** A GitHub App JWT (RS256), valid for 9 minutes. `iss` may be the App's client ID. */
export function appJwt(clientId, privateKey, now = Math.floor(Date.now() / 1000)) {
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: clientId }));
  const sig = createSign("RSA-SHA256").update(`${head}.${body}`).sign(privateKey);
  return `${head}.${body}.${b64url(sig)}`;
}

export function githubApp({ clientId, clientSecret, privateKey, api = "https://api.github.com", web = "https://github.com", fetchImpl = fetch }) {
  const tokens = new Map(); // repo -> {token, expires}

  async function request(token, method, path, body) {
    const url = path.startsWith("http") ? path : `${api}${path}`;
    const res = await fetchImpl(url, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28",
        "user-agent": "software-factory-console", ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 204) return null;
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (!res.ok) { const e = new Error(`${method} ${path}: ${res.status} ${data?.message ?? text}`); e.status = res.status; throw e; }
    return data;
  }

  async function installationToken(repo) {
    const hit = tokens.get(repo);
    if (hit && hit.expires - Date.now() > 5 * 60e3) return hit.token;
    const jwt = appJwt(clientId, privateKey);
    const inst = await request(jwt, "GET", `/repos/${repo}/installation`);
    const t = await request(jwt, "POST", `/app/installations/${inst.id}/access_tokens`, { repositories: [repo.split("/")[1]] });
    tokens.set(repo, { token: t.token, expires: Date.parse(t.expires_at) });
    return t.token;
  }

  /** A client for one repo, acting as the App. */
  function asApp(repo) {
    const call = async (method, path, body) => request(await installationToken(repo), method, path.replace("{repo}", `/repos/${repo}`), body);
    return {
      get: p => call("GET", p), post: (p, b) => call("POST", p, b),
      async paginate(path, max = 10) {
        const out = [];
        for (let page = 1; page <= max; page++) {
          const batch = await call("GET", `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
          out.push(...batch);
          if (batch.length < 100) break;
        }
        return out;
      },
    };
  }

  /** A client acting as the signed-in person. */
  const asUser = token => ({
    get: p => request(token, "GET", p), post: (p, b) => request(token, "POST", p, b),
  });

  // GitHub sign-in through the App.
  const authorizeUrl = ({ redirectUri, state }) => `${web}/login/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, state })}`;
  async function exchange(params) {
    const res = await fetchImpl(`${web}/login/oauth/access_token`, {
      method: "POST", headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, ...params }),
    });
    const d = await res.json();
    if (!res.ok || d.error || !d.access_token) throw new Error(`GitHub sign-in failed: ${d.error_description ?? d.error ?? res.status}`);
    return { token: d.access_token, refresh: d.refresh_token ?? null, expires: d.expires_in ? Date.now() + d.expires_in * 1000 : null };
  }
  const exchangeCode = (code, redirectUri) => exchange({ code, redirect_uri: redirectUri });
  const refreshUser = refresh => exchange({ grant_type: "refresh_token", refresh_token: refresh });

  return { asApp, asUser, installationToken, authorizeUrl, exchangeCode, refreshUser, newState: () => randomBytes(16).toString("hex") };
}
