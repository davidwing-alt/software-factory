// A small GitHub REST client on fetch. The token comes from the workflow (GITHUB_TOKEN or the App token).
export function github({ token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN, repo = process.env.GITHUB_REPOSITORY,
  api = process.env.GITHUB_API_URL || "https://api.github.com" } = {}) {
  if (!token) throw new Error("No GitHub token: set GH_TOKEN.");
  const [owner, name] = repo.split("/");
  async function call(method, path, body) {
    const url = path.startsWith("http") ? path : `${api}${path.replace("{repo}", `repos/${owner}/${name}`)}`;
    const res = await fetch(url, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28",
        ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 204) return null;
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (!res.ok) { const e = new Error(`${method} ${path}: ${res.status} ${data?.message ?? text}`); e.status = res.status; throw e; }
    return data;
  }
  async function paginate(path) {
    const out = [];
    for (let page = 1; page < 50; page++) {
      const sep = path.includes("?") ? "&" : "?";
      const batch = await call("GET", `${path}${sep}per_page=100&page=${page}`);
      out.push(...batch);
      if (batch.length < 100) break;
    }
    return out;
  }
  return {
    owner, name, call, paginate,
    get: p => call("GET", p), post: (p, b) => call("POST", p, b), patch: (p, b) => call("PATCH", p, b),
    put: (p, b) => call("PUT", p, b), del: p => call("DELETE", p),
  };
}
