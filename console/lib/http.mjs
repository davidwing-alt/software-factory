// Small HTTP helpers for the console: signed session cookies, webhook signatures, bodies and safe responses.
import { createHmac, timingSafeEqual, randomBytes } from "node:crypto";

export const sign = (secret, value) => createHmac("sha256", secret).update(value).digest("base64url");

const eq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };

/** GitHub's X-Hub-Signature-256 over the raw body. */
export function verifyWebhook(secret, raw, header) {
  if (!secret || !header?.startsWith("sha256=")) return false;
  return eq(header, `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`);
}

/** Sessions live in memory (one console task); the cookie holds only a signed random ID. */
export function sessions(secret, { ttlMs = 12 * 3600e3 } = {}) {
  const all = new Map();
  const cookieOf = id => `${id}.${sign(secret, id)}`;
  return {
    create(data) { const id = randomBytes(24).toString("base64url"); all.set(id, { ...data, csrf: randomBytes(16).toString("base64url"), at: Date.now() }); return cookieOf(id); },
    read(cookie) {
      const [id, sig] = String(cookie ?? "").split(".");
      if (!id || !sig || !eq(sig, sign(secret, id))) return null;
      const s = all.get(id);
      if (!s || Date.now() - s.at > ttlMs) { all.delete(id); return null; }
      return Object.assign(s, { id });
    },
    destroy(id) { all.delete(id); },
  };
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header ?? "").split(";")) { const i = part.indexOf("="); if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); }
  return out;
}

export function readBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on("data", c => { size += c.length; if (size > limit) { reject(Object.assign(new Error("body too large"), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export const SECURITY_HEADERS = {
  "content-security-policy": "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https://github.com",
  "x-content-type-options": "nosniff", "referrer-policy": "same-origin", "x-frame-options": "DENY",
};

export function send(res, status, body, type = "application/json; charset=utf-8", headers = {}) {
  const data = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", ...SECURITY_HEADERS, ...headers });
  res.end(data);
}
