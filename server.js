/**
 * server.js - 零依赖本地运行服务器 + 可选大模型反向代理
 * 用法：node server.js
 * 可选环境变量：
 *   PORT=8080
 *   LLM_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1
 *   LLM_API_KEY=sk-xxx
 *   LLM_MODEL=qwen-vl-max
 */

const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");

const PORT = Number(process.env.PORT) || 8080;
const ROOT = __dirname;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function handleLlmProxy(req, res) {
  try {
    const raw = await readBody(req);
    const targetBase = (req.headers["x-target-base-url"] || process.env.LLM_BASE_URL || "").replace(/\/+$/, "");
    if (!targetBase) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("未提供目标接口地址（请在前端填写接口地址，或在服务器设置 LLM_BASE_URL）");
    }
    const auth = req.headers.authorization || (process.env.LLM_API_KEY ? "Bearer " + process.env.LLM_API_KEY : "");
    let bodyStr = raw.toString("utf-8");
    if (process.env.LLM_MODEL) {
      try {
        const obj = JSON.parse(bodyStr);
        if (!obj.model) obj.model = process.env.LLM_MODEL;
        bodyStr = JSON.stringify(obj);
      } catch {}
    }
    const upstream = await fetch(targetBase + "/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(auth ? { Authorization: auth } : {}),
      },
      body: bodyStr,
    });
    const text = await upstream.text();
    res.writeHead(upstream.status, { "Content-Type": upstream.headers.get("content-type") || "application/json" });
    res.end(text);
  } catch (e) {
    res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("代理请求失败：" + e.message);
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  if (req.method === "POST" && url.pathname === "/api/llm/chat/completions") {
    return handleLlmProxy(req, res);
  }
  let rel = decodeURIComponent(url.pathname);
  if (rel === "/") rel = "/index.html";
  const filePath = path.normalize(path.join(ROOT, rel));
  if (!filePath.startsWith(ROOT)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Not Found");
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
    fs.createReadStream(filePath).pipe(res);
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`拍卷通已启动：`);
  console.log(`  本机访问：http://localhost:${PORT}`);
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const n of list || []) {
      if (n.family === "IPv4" && !n.internal) {
        console.log(`  局域网访问：http://${n.address}:${PORT}`);
      }
    }
  }
  console.log(`提示：手机直接调用摄像头需要 HTTPS（本机 localhost 除外）；局域网 HTTP 环境下可使用“相册批量选图”。`);
});
