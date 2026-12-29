// Sends a reminder to the phone at the right moment. It is given send times only, never names.
import { DurableObject } from "cloudflare:workers";

// SHA-256 of a random code that only the unlocked app holds. The code itself is not in this repository.
const CODE = "21e5529609902c1732d3b42aaf1c0f5904d88fa8c5e3ff1af0c6b87b86190df0";
const MAX_TIMES = 1000, MAX_DEVICES = 10, HOUR = 3600_000;

export default {
  async fetch(request, env) {
    const cors = {
      "Access-Control-Allow-Origin": env.APP,
      "Access-Control-Allow-Methods": "GET, POST",
      "Access-Control-Allow-Headers": "authorization, content-type",
      "Access-Control-Max-Age": "86400",
      "Cache-Control": "no-store",
      Vary: "Origin",
    };
    const reply = (body, status = 200) => Response.json(body, { status, headers: cors });
    const path = new URL(request.url).pathname;
    if (path !== "/push") return path === "/" ? reply({ ok: true }) : reply({ error: "not found" }, 404);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const code = (request.headers.get("Authorization") || "").replace(/^Bearer /, "");
    if ((await sha(code)) !== CODE) return reply({ error: "no access" }, 403);
    const store = env.REMINDERS.get(env.REMINDERS.idFromName("main"), { locationHint: "apac" });
    if (request.method === "GET") return reply({ key: await store.publicKey() });
    if (request.method !== "POST") return reply({ error: "bad request" }, 405);
    const raw = await request.text();
    if (raw.length > 40000) return reply({ error: "too large" }, 413);
    let data;
    try { data = JSON.parse(raw); } catch { return reply({ error: "bad request" }, 400); }
    const { endpoint, keys } = data?.subscription || {}, times = data?.times, now = Date.now();
    if (
      typeof endpoint !== "string" || endpoint.length > 1000 || !allowedEndpoint(endpoint) ||
      typeof keys?.p256dh !== "string" || !/^[\w-]{87}=?$/.test(keys.p256dh) ||
      typeof keys?.auth !== "string" || !/^[\w-]{22}={0,2}$/.test(keys.auth) ||
      !Array.isArray(times) || times.length > MAX_TIMES ||
      !times.every((t) => Number.isSafeInteger(t) && t > now - HOUR && t < now + 90 * 24 * HOUR)
    ) return reply({ error: "bad request" }, 400);
    const saved = await store.save({ endpoint, p256dh: keys.p256dh, auth: keys.auth }, [...new Set(times)].sort((a, b) => a - b));
    return saved ? reply({ ok: true }) : reply({ error: "full" }, 429);
  },
};

// One small store: the signing key, each phone's push address and its send times.
export class Reminders extends DurableObject {
  // Made here once; the private half never leaves this store.
  async keys() {
    return this.ctx.blockConcurrencyWhile(async () => {
      let k = await this.ctx.storage.get("keys");
      if (!k) {
        const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
        k = { public: b64u(await crypto.subtle.exportKey("raw", pair.publicKey)), private: await crypto.subtle.exportKey("jwk", pair.privateKey) };
        await this.ctx.storage.put("keys", k);
      }
      return k;
    });
  }
  async publicKey() { return (await this.keys()).public; }

  async save(target, times) {
    const id = "d:" + (await sha(target.endpoint)), s = this.ctx.storage;
    if (!times.length) await s.delete(id);
    else {
      const all = await s.list({ prefix: "d:" });
      if (!all.has(id) && all.size >= MAX_DEVICES) return false;
      await s.put(id, { target, times });
    }
    await this.next();
    return true;
  }

  // Wake up exactly when the earliest reminder is due.
  async next(earliest = 0) {
    let at = Infinity;
    for (const d of (await this.ctx.storage.list({ prefix: "d:" })).values()) if (d.times.length) at = Math.min(at, d.times[0]);
    if (at === Infinity) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.max(at, earliest));
  }

  async alarm() {
    const s = this.ctx.storage, now = Date.now(), jobs = [];
    // Taken off the list before sending, so nothing is sent twice.
    for (const [id, d] of await s.list({ prefix: "d:" })) {
      const due = d.times.filter((t) => t <= now);
      if (!due.length) continue;
      await s.put(id, { target: d.target, times: d.times.filter((t) => t > now) });
      for (const t of due) if (t > now - HOUR) jobs.push([id, d.target, t]);
    }
    const keys = jobs.length && (await this.keys());
    let again = false;
    await Promise.all(jobs.map(async ([id, target, t]) => {
      const status = await sendPush(target, keys, JSON.stringify({ t }), this.env.APP).catch(() => 0);
      if (status >= 200 && status < 300) return;
      console.error("push failed", status);
      if (status === 404 || status === 410) return void (await s.delete(id));
      if (status && status !== 429 && status < 500) return;
      const d = await s.get(id);   // the push service is busy: keep it and try again in half a minute
      if (d && !d.times.includes(t)) { again = true; await s.put(id, { ...d, times: [t, ...d.times].sort((a, b) => a - b) }); }
    }));
    await this.next(again ? Date.now() + 30_000 : 0);
  }
}

// Web Push (RFC 8291 and RFC 8292)
const te = new TextEncoder();
const b64u = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const sha = async (s) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", te.encode(s)))].map((x) => x.toString(16).padStart(2, "0")).join("");
const join = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};

// Only the push services of browsers are ever contacted.
function allowedEndpoint(value) {
  try {
    const u = new URL(value), h = u.hostname;
    return u.protocol === "https:" && u.port === "" && (h.endsWith(".push.apple.com") || h === "fcm.googleapis.com" || h === "updates.push.services.mozilla.com" || h.endsWith(".notify.windows.com"));
  } catch { return false; }
}

async function hkdf(salt, ikm, info, length) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8));
}

async function encrypt(target, text) {
  const theirs = unb64u(target.p256dh), auth = unb64u(target.auth), curve = { name: "ECDH", namedCurve: "P-256" };
  const pair = await crypto.subtle.generateKey(curve, true, ["deriveBits"]);
  const ours = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const peer = await crypto.subtle.importKey("raw", theirs, curve, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: peer }, pair.privateKey, 256));
  const ikm = await hkdf(auth, shared, join(te.encode("WebPush: info\0"), theirs, ours), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, te.encode("Content-Encoding: aes128gcm\0"), 16);
  const iv = await hkdf(salt, ikm, te.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, join(te.encode(text), new Uint8Array([2]))));
  return join(salt, new Uint8Array([0, 0, 16, 0, ours.length]), ours, body);
}

async function sendPush(target, keys, text, subject) {
  const part = (o) => b64u(te.encode(JSON.stringify(o))), alg = { name: "ECDSA", namedCurve: "P-256" };
  const claim = part({ typ: "JWT", alg: "ES256" }) + "." + part({ aud: new URL(target.endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject });
  const key = await crypto.subtle.importKey("jwk", keys.private, alg, false, ["sign"]);
  const sign = b64u(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, te.encode(claim)));
  const res = await fetch(target.endpoint, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(15000),
    headers: { Authorization: "vapid t=" + claim + "." + sign + ", k=" + keys.public, "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: "3600", Urgency: "high" },
    body: await encrypt(target, text),
  });
  await res.arrayBuffer().catch(() => {});
  return res.status;
}
