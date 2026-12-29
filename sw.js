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
