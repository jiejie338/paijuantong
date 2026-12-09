/**
 * server.js - 零依赖本地运行服务器 + 智能大模型反向代理（自动兼容 Windows 系统代理）
 * 用法：node server.js
 * 可选环境变量：
 *   PORT=8080
 *   HTTPS_PROXY=http://127.0.0.1:7897
 *   LLM_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1
 *   LLM_API_KEY=sk-xxx
 *   LLM_MODEL=qwen-vl-max
 */

const http = require("http");
const https = require("https");
const tls = require("tls");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { execSync } = require("child_process");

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

/** 自动探测本机 HTTP 代理（环境变量优先，其次读取 Windows 系统代理） */
function detectSystemProxy() {
  const envProxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
  if (envProxy) return envProxy.startsWith("http") ? envProxy : "http://" + envProxy;
  if (process.platform !== "win32") return "";
  try {
    const out = execSync('reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"', {
      encoding: "utf-8",
      timeout: 3000,
    });
    const enabled = /ProxyEnable\s+REG_DWORD\s+0x1/i.test(out);
    const m = out.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
    if (enabled && m && m[1].trim()) {
      let val = m[1].trim();
      if (val.includes("=")) {
        const hm = val.match(/https?=([^;]+)/i);
        val = hm ? hm[1] : "";
      }
      if (val) return val.startsWith("http") ? val : "http://" + val;
    }
  } catch {}
  return "";
}

const SYSTEM_PROXY = detectSystemProxy();

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function isLocalHost(host) {
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || /^192\.168\./.test(host) || /^10\./.test(host);
}

/** 零依赖发送 POST 请求，非局域网地址自动经由系统 HTTP 代理（支持 HTTPS CONNECT 隧道） */
function postUpstream(targetUrl, headers, bodyBuf, proxyUrl) {
  const u = new URL(targetUrl);
  const useProxy = !!proxyUrl && !isLocalHost(u.hostname);

  const sendDirect = () =>
    new Promise((resolve, reject) => {
      const mod = u.protocol === "https:" ? https : http;
      const req = mod.request(
        {
          hostname: u.hostname,
          port: u.port || (u.protocol === "https:" ? 443 : 80),
          path: u.pathname + u.search,
          method: "POST",
          headers: { ...headers, "Content-Length": bodyBuf.length },
          timeout: 180000,
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        },
      );
      req.on("timeout", () => req.destroy(new Error("请求上游大模型超时")));
      req.on("error", reject);
      req.end(bodyBuf);
    });

  if (!useProxy) return sendDirect();

  const p = new URL(proxyUrl);
  const targetPort = Number(u.port) || (u.protocol === "https:" ? 443 : 80);

  if (u.protocol === "http:") {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: p.hostname,
          port: Number(p.port) || 80,
          path: targetUrl,
          method: "POST",
          headers: { ...headers, Host: u.host, "Content-Length": bodyBuf.length },
          timeout: 180000,
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        },
      );
      req.on("timeout", () => req.destroy(new Error("经由代理请求超时")));
      req.on("error", reject);
      req.end(bodyBuf);
    });
  }

  // HTTPS over HTTP proxy via CONNECT tunnel
  return new Promise((resolve, reject) => {
    const conn = http.request({
      hostname: p.hostname,
      port: Number(p.port) || 80,
      method: "CONNECT",
      path: `${u.hostname}:${targetPort}`,
      headers: { Host: `${u.hostname}:${targetPort}` },
      timeout: 30000,
    });
    conn.on("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        return reject(new Error(`系统代理 CONNECT 失败：HTTP ${res.statusCode}`));
      }
      const tlsSock = tls.connect({ socket, servername: u.hostname });
      const agent = new https.Agent({ keepAlive: false });
      const req = https.request(
        {
          hostname: u.hostname,
          port: targetPort,
          path: u.pathname + u.search,
          method: "POST",
          headers: { ...headers, "Content-Length": bodyBuf.length },
          createConnection: () => tlsSock,
          agent,
          timeout: 180000,
        },
        (upRes) => {
          const chunks = [];
          upRes.on("data", (c) => chunks.push(c));
          upRes.on("end", () => resolve({ status: upRes.statusCode, headers: upRes.headers, body: Buffer.concat(chunks) }));
        },
      );
      req.on("timeout", () => req.destroy(new Error("请求上游大模型超时")));
      req.on("error", reject);
      req.end(bodyBuf);
    });
    conn.on("timeout", () => conn.destroy(new Error("连接本机代理超时")));
    conn.on("error", reject);
    conn.end();
  });
}

async function handleLlmProxy(req, res) {
  try {
    const raw = await readBody(req);
    const targetBase = String(req.headers["x-target-base-url"] || process.env.LLM_BASE_URL || "")
      .trim()
      .replace(/\/+$/, "")
      .replace(/\/chat\/completions$/i, "");
    if (!targetBase) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("未提供目标接口地址（请在“设置”填写接口地址，或在服务器设置 LLM_BASE_URL）");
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
    const targetUrl = targetBase + "/chat/completions";
    const headers = {
      "Content-Type": "application/json",
      ...(auth ? { Authorization: auth } : {}),
    };
    const up = await postUpstream(targetUrl, headers, Buffer.from(bodyStr, "utf-8"), SYSTEM_PROXY);
    console.log(`[LLM代理] ${targetUrl} -> HTTP ${up.status}`);
    res.writeHead(up.status, { "Content-Type": up.headers["content-type"] || "application/json; charset=utf-8" });
    res.end(up.body);
  } catch (e) {
    console.error(`[LLM代理失败] ${e.message}`);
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
  console.log(`阿昕酱拍卷通已启动：`);
  console.log(`  本机访问：http://localhost:${PORT}`);
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const n of list || []) {
      if (n.family === "IPv4" && !n.internal) {
        console.log(`  局域网访问：http://${n.address}:${PORT}`);
      }
    }
  }
  if (SYSTEM_PROXY) console.log(`  已自动识别系统代理：${SYSTEM_PROXY}`);
  console.log(`提示：手机直接调用摄像头需要 HTTPS（本机 localhost 除外）；局域网 HTTP 环境下可使用“上传试卷文件”。`);
});
