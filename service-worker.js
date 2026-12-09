/**
 * service-worker.js - PWA 离线缓存
 * 缓存应用核心静态资源与本地 OpenCV.js，保证答题卡离线批改可用；不拦截 /api/ 请求。
 */
const CACHE_NAME = "paijuantong-v2.2.0";
const APP_SHELL = [
  "./",
  "index.html",
  "sheet.html",
  "css/theme.css",
  "css/app.css",
  "js/layout.js",
  "js/storage.js",
  "js/grader.js",
  "js/omr.js",
  "js/docparser.js",
  "js/llm.js",
  "js/pipeline.js",
  "js/export.js",
  "js/sheet.js",
  "js/app.js",
  "js/vendor/opencv.js",
  "js/vendor/pdf.min.mjs",
  "js/vendor/pdf.worker.min.mjs",
  "manifest.webmanifest",
  "favicon.svg",
  "icons/icon-192.png",
  "icons/icon-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)).then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.pathname.includes("/api/")) return;
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, copy));
        }
        return res;
      });
    }),
  );
});
