/**
 * sync-www.mjs - 打包前端静态资源到 www/ 目录，供 Capacitor 同步进 iOS / Android 原生工程
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WWW = path.join(ROOT, "www");

const INCLUDE = [
  "index.html",
  "sheet.html",
  "manifest.webmanifest",
  "favicon.svg",
  "favicon.ico",
  "css",
  "js",
  "icons",
];

fs.rmSync(WWW, { recursive: true, force: true });
fs.mkdirSync(WWW, { recursive: true });

for (const item of INCLUDE) {
  const src = path.join(ROOT, item);
  if (!fs.existsSync(src)) continue;
  fs.cpSync(src, path.join(WWW, item), { recursive: true });
}

console.log(`已同步前端资源到 ${WWW}`);
