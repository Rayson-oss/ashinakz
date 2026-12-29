// Opens the app without the internet, and shows its reminders.
const STORE = "ashinakz-app", HOME = self.registration.scope, KEEP = ["icon-180.png", "manifest.webmanifest"].map((f) => new URL(f, HOME).href);
const parts = (html) => [...new Set(html.match(/v\d-[0-9a-f]{10}\.bin/g) || [])].map((f) => new URL(f, HOME).href);

// The page is stored last, after everything it needs, so a half-finished download is never opened.
let busy;
const update = () => (busy ??= refresh().catch(() => false).finally(() => (busy = null)));
async function refresh() {
  const store = await caches.open(STORE), old = await store.match(HOME);
  const res = await fetch(HOME, { cache: "no-cache" });
  if (!res.ok || res.redirected) return false;
  const html = await res.clone().text(), need = [...parts(html), ...KEEP];
  if (!/<\/html>\s*$/i.test(html) || need.length === KEEP.length) return false;
  if (old && (await old.text()) === html) {
    // Nothing new: files of earlier versions can go now that no open page uses them.
    for (const k of await store.keys()) if (k.url !== HOME && !need.includes(k.url)) await store.delete(k);
  }
  for (const u of need) {
    if (await store.match(u)) continue;
    const r = await fetch(u);
    if (!r.ok) return false;
    await store.put(u, r);
  }
  await store.put(HOME, res);
  return true;
}

self.addEventListener("message", (e) => { if (e.data === "keep") e.waitUntil(update().then((ok) => e.source?.postMessage({ kept: ok }))); });

self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url), page = HOME === u.origin + u.pathname || u.pathname === new URL("index.html", HOME).pathname;
  if (e.request.method !== "GET" || !u.href.startsWith(HOME)) return;
  if (e.request.mode === "navigate" ? !page : !(u.pathname.endsWith(".bin") || KEEP.includes(u.href))) return;
  e.respondWith((async () => {
    const kept = await caches.open(STORE).then((s) => s.match(page ? HOME : u.href)).catch(() => null);
    return kept || fetch(e.request);
  })());
});

// Reminders. The server only says "this moment"; what to do is read here, on the phone.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

const due = (at) =>
  new Promise((ok, no) => {
    const r = indexedDB.open("ashina.reminders", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("items", { keyPath: "k" });
    r.onerror = () => no(r.error);
    r.onsuccess = () => {
      const db = r.result, q = db.transaction("items").objectStore("items").getAll();
      q.onsuccess = () => { db.close(); ok(q.result.filter((x) => x.at === at)); };
      q.onerror = () => { db.close(); no(q.error); };
    };
  });

self.addEventListener("push", (e) => {
  e.waitUntil((async () => {
    let rows = [];
    try { rows = await due(Number(e.data.json().t)); } catch {}
    if (!rows.length) rows = [{ k: "ashinakz", title: "Ashinakz", body: "Өнөөдрийн ажлаа хараарай." }];
    await Promise.all(rows.map((x) => self.registration.showNotification(x.title, { body: x.body, tag: x.k, icon: "icon-180.png", lang: "mn" })));
  })());
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
    const c = list.find((x) => x.url.startsWith(self.registration.scope));
    return c ? c.focus() : self.clients.openWindow(self.registration.scope);
  }));
});
