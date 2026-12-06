/* Itaporã Food+ — service worker. Para publicar uma atualização, troque VERSION (v10, v11...). */
const VERSION = "v23";
const CORE = "itapora-core-" + VERSION, RUNTIME = "itapora-rt-" + VERSION;
/* Fotos e vídeos do Supabase Storage ficam em caches SEM número de versão: sobrevivem às atualizações do app
   (cada arquivo enviado tem nome único, então a cópia guardada nunca fica velha) e são baixados só uma vez. */
const IMGS = "itapora-img", VIDS = "itapora-vid";
const CACHE_VIDEOS = true;                 /* false = vídeos voltam a vir sempre da rede */
const MAX_VIDS = 4, MAX_VID_BYTES = 30 * 1048576;
const SHELL = ["./", "index.html", "manifest.webmanifest", "icon-192.png", "icon-512.png", "apple-touch-icon.png"];
const CDN = ["cdn.tailwindcss.com", "cdnjs.cloudflare.com", "cdn.jsdelivr.net", "fonts.googleapis.com", "fonts.gstatic.com"];
const MAX_IMGS = 400;

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CORE).then(c => Promise.all(SHELL.map(u => c.add(u).catch(() => {})))).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => ![CORE, RUNTIME, IMGS, VIDS].includes(k)).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

/* Página inicial: rede primeiro; sem internet ou com conexão lenta (4 s) abre a cópia salva */
async function pageFirst(req, ev) {
  const cache = await caches.open(CORE);
  const net = fetch(req).then(r => { if (r && r.ok) cache.put(req, r.clone()); return r; });
  const saved = async () => (await cache.match(req)) || (await cache.match("index.html")) || (await cache.match("./"));
  try {
    const r = await Promise.race([net, new Promise(res => setTimeout(() => res(null), 4000))]);
    if (r) return r;
    const c = await saved();
    if (c) { ev.waitUntil(net.catch(() => {})); return c; }
    return await net;
  } catch (e) {
    const c = await saved();
    if (c) return c;
    throw e;
  }
}
/* Mostra a cópia salva na hora e atualiza em segundo plano */
async function swr(req, name, ev) {
  const cache = await caches.open(name), hit = await cache.match(req);
  const net = fetch(req).then(r => { if (r && (r.ok || r.type === "opaque")) cache.put(req, r.clone()); return r; }).catch(() => hit);
  if (hit) { ev.waitUntil(net); return hit; }
  return net;
}
async function trim(cache, max) {
  const ks = await cache.keys();
  if (ks.length > max) await Promise.all(ks.slice(0, ks.length - max).map(k => cache.delete(k)));
}
/* Imagens do Storage: cache primeiro. Busca em modo CORS para guardar uma cópia normal (imagem comum sem CORS vira "opaca" e não é guardada) */
async function imgCache(req) {
  const cache = await caches.open(IMGS), key = req.url, hit = await cache.match(key, { ignoreVary: true });
  if (hit) return hit;
  let r;
  try { r = await fetch(key, { mode: "cors", credentials: "omit" }); } catch (e) { return fetch(req); }
  if (r && r.ok) cache.put(key, r.clone()).then(() => trim(cache, MAX_IMGS)).catch(() => {});
  return r;
}

/* Vídeos do Storage: a 1ª vez toca direto da rede (como antes) e uma cópia é guardada em segundo plano;
   das próximas vezes o vídeo vem do aparelho, sem gastar internet nem a cota do Supabase. */
const VID_KEYS = new Set(), inflight = new Set();
caches.open(VIDS).then(c => c.keys()).then(ks => ks.forEach(k => VID_KEYS.add(k.url))).catch(() => {});
const isStorage = u => /\.supabase\.co$/.test(u.hostname) && u.pathname.startsWith("/storage/v1/object/public/");
const isVideoReq = (req, u) => req.destination === "video" || req.destination === "audio" || /\.(mp4|webm|mov|m4v)$/i.test(u.pathname);
async function cacheVideo(key) {
  if (inflight.has(key)) return;
  inflight.add(key);
  try {
    const cache = await caches.open(VIDS);
    if (await cache.match(key, { ignoreVary: true })) { VID_KEYS.add(key); return; }
    const r = await fetch(key, { mode: "cors", credentials: "omit" });
    const len = +r.headers.get("content-length") || 0;
    if (!r.ok || r.status !== 200 || len > MAX_VID_BYTES) { if (r.body) r.body.cancel().catch(() => {}); return; }
    const b = await r.blob();
    if (!b.size || b.size > MAX_VID_BYTES) return;
    await cache.put(key, new Response(b, { status: 200, headers: { "Content-Type": r.headers.get("content-type") || "video/mp4" } }));
    VID_KEYS.add(key);
    const ks = await cache.keys();
    for (const k of ks.slice(0, Math.max(0, ks.length - MAX_VIDS))) { await cache.delete(k); VID_KEYS.delete(k.url); }
  } catch (e) {} finally { inflight.delete(key); }
}
async function rangeResponse(hit, range) {
  const blob = await hit.blob(), size = blob.size, type = hit.headers.get("Content-Type") || "video/mp4";
  const m = range && /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (!m || (m[1] === "" && m[2] === "")) return new Response(blob, { status: 200, headers: { "Content-Type": type, "Content-Length": String(size), "Accept-Ranges": "bytes" } });
  let start, end;
  if (m[1] === "") { start = Math.max(0, size - (+m[2])); end = size - 1; }
  else { start = +m[1]; end = m[2] === "" ? size - 1 : Math.min(+m[2], size - 1); }
  if (start >= size || start > end) return new Response(null, { status: 416, headers: { "Content-Range": "bytes */" + size } });
  return new Response(blob.slice(start, end + 1), { status: 206, headers: { "Content-Type": type, "Content-Length": String(end - start + 1), "Content-Range": "bytes " + start + "-" + end + "/" + size, "Accept-Ranges": "bytes" } });
}
async function videoFromCache(req) {
  try {
    const cache = await caches.open(VIDS), hit = await cache.match(req.url, { ignoreVary: true });
    if (hit) return await rangeResponse(hit, req.headers.get("range"));
  } catch (e) {}
  return fetch(req);
}

self.addEventListener("fetch", ev => {
  const req = ev.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  const vid = isVideoReq(req, url);
  if (vid) {
    if (CACHE_VIDEOS && isStorage(url)) {
      if (VID_KEYS.has(req.url)) return ev.respondWith(videoFromCache(req));   /* já guardado: toca do aparelho */
      ev.waitUntil(cacheVideo(req.url));                                       /* ainda não: guarda cópia em segundo plano */
    }
    return;                                                                     /* 1ª vez e outros vídeos: rede, como sempre */
  }
  if (req.headers.has("range")) return;
  if (url.searchParams.has("ping")) return;                                                                                              /* teste de conexão */
  if (url.origin === location.origin) {
    if (/admin\.html$/i.test(url.pathname)) return;                                                                                      /* painel nunca passa pelo cache */
    if (req.mode === "navigate" || /\/(index\.html)?$/.test(url.pathname)) return ev.respondWith(pageFirst(req, ev));
    return ev.respondWith(swr(req, CORE, ev));
  }
  if (/\.supabase\.co$/.test(url.hostname)) {
    if (url.pathname.startsWith("/storage/v1/object/public/") && req.destination === "image") return ev.respondWith(imgCache(req));
    return;                                                                                                                              /* dados e login: sempre rede */
  }
  if (CDN.includes(url.hostname)) return ev.respondWith(swr(req, RUNTIME, ev));
});
