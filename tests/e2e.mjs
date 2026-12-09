/**
 * e2e.mjs - 端到端自动化验证
 * 在真实无头浏览器（Edge）中验证：
 * 1. 大模型设置 + 本地代理转发 + 连接测试
 * 2. 新建综合试卷（单选/多选/判断/填空/计算/简答 + 学号涂卡 + 花名册）
 * 3. 标准答案拍照 AI 导入 + 手动微调
 * 4. 打印页（sheet.html）渲染无溢出
 * 5. 生成 2 张高保真模拟拍照答题卡（含透视倾斜、渐变阴影、以及第 2 张 180° 倒拍！）
 * 6. 相册批量导入 2 张答卷 → OpenCV.js 离线定位/翻正/矫正/涂卡识别 + Mock 大模型手写转写 + 规则客观判分
 * 7. 复核页查看矫正图与手写裁切原图、改分并跳下一份
 * 8. 学情统计页 + Excel/CSV 导出验证
 */

import http from "http";
import fs from "fs";
import path from "path";
import zlib from "zlib";
import { spawn } from "child_process";
import assert from "assert/strict";
import { chromium } from "playwright-core";

/** 构造最小合法 .docx（ZIP + deflate-raw + word/document.xml）供真实解析测试 */
function buildDocx(paragraphs) {
  const xml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>` +
    paragraphs.map((p) => `<w:p><w:r><w:t>${p.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</w:t></w:r></w:p>`).join("") +
    `</w:body></w:document>`;
  const raw = Buffer.from(xml, "utf-8");
  const comp = zlib.deflateRawSync(raw);
  const name = Buffer.from("word/document.xml", "utf-8");

  const lh = Buffer.alloc(30);
  lh.writeUInt32LE(0x04034b50, 0);
  lh.writeUInt16LE(20, 4);
  lh.writeUInt16LE(8, 8); // deflate
  lh.writeUInt32LE(comp.length, 18);
  lh.writeUInt32LE(raw.length, 22);
  lh.writeUInt16LE(name.length, 26);

  const cdOffset = lh.length + name.length + comp.length;
  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(8, 10);
  cd.writeUInt32LE(comp.length, 20);
  cd.writeUInt32LE(raw.length, 24);
  cd.writeUInt16LE(name.length, 28);
  cd.writeUInt32LE(0, 42);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length + name.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([lh, name, comp, cd, name, eocd]);
}

/** 构造最小合法 2 页 PDF 供 pdf.js 真实渲染测试 */
function buildTwoPagePdf() {
  const objs = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Contents 5 0 R >>\nendobj\n",
    "4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Contents 5 0 R >>\nendobj\n",
    "5 0 obj\n<< /Length 22 >>\nstream\n0 0 0 rg 20 20 50 50 re f\nendstream\nendobj\n",
  ];
  let pdf = "%PDF-1.4\n";
  const offs = [0];
  for (const o of objs) {
    offs.push(Buffer.byteLength(pdf, "utf-8"));
    pdf += o;
  }
  const xrefPos = Buffer.byteLength(pdf, "utf-8");
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offs.length; i++) pdf += String(offs[i]).padStart(10, "0") + " 00000 n \n";
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, "utf-8");
}

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, "$1")), "..");
const APP_PORT = 18080;
const MOCK_LLM_PORT = 18081;

// ---------- 1. 启动 Mock 大模型服务 ----------
let llmCalls = 0;
let hwCallIdx = 0;
const mockLlm = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
  llmCalls++;
  const userMsg = body.messages[body.messages.length - 1];
  const textParts = Array.isArray(userMsg.content)
    ? userMsg.content.filter((c) => c.type === "text").map((c) => c.text).join("\n")
    : String(userMsg.content);

  let reply = "正常";
  if (textParts.includes("试卷文件上传通道")) {
    // 确认前端真的把 .docx 里的文字解析出来了
    assert.ok(textParts.includes("牛顿第一定律"), "未能从 .docx 中解析出标准答案正文");
    reply = JSON.stringify({
      title: "高一物理文件上传测验",
      questions: [
        { no: 1, type: "single", options: 4, score: 5, questionText: "惯性的大小只与什么有关？", answer: "C", rubric: "" },
        { no: 2, type: "fill", options: 0, score: 5, questionText: "国际单位制中力的单位是？", answer: "牛顿|N", rubric: "" },
        {
          no: 3,
          type: "essay",
          options: 0,
          score: 10,
          questionText: "简述牛顿第一定律的内容。",
          answer: "一切物体在没有受到外力作用时，总保持匀速直线运动状态或静止状态。",
          rubric: "要点1：不受外力条件（5分）；要点2：保持静止或匀速直线运动（5分）",
        },
      ],
    });
  } else if (textParts.includes("【学生答卷文本开始】")) {
    // 电子 Word 答卷评分
    assert.ok(textParts.includes("赵六"), "未能从学生 .docx 解析出内容");
    reply = JSON.stringify({
      name: "赵六",
      studentId: "0301",
      answers: {
        1: { text: "C", confidence: 0.99, score: null, reason: "", breakdown: [] },
        2: { text: "N", confidence: 0.99, score: null, reason: "", breakdown: [] },
        3: {
          text: "物体不受外力时保持静止或匀速直线运动",
          confidence: 0.99,
          score: 10,
          reason: "两个要点均完整准确",
          breakdown: [
            { criterion: "不受外力条件", hit: true, score: 5, max: 5, evidence: "写出不受外力时" },
            { criterion: "保持静止或匀速直线运动", hit: true, score: 5, max: 5, evidence: "写出保持静止或匀速直线运动" },
          ],
        },
      },
    });
  } else if (textParts.includes("共 2 页")) {
    // 多页 PDF 答卷评分
    const imgCount = Array.isArray(userMsg.content) ? userMsg.content.filter((c) => c.type === "image_url").length : 0;
    assert.equal(imgCount, 2, `2 页 PDF 应传入 2 张图片，实际 ${imgCount}`);
    reply = JSON.stringify({
      name: "陈七",
      studentId: "0302",
      answers: {
        1: { text: "C", confidence: 0.95, score: null, reason: "", breakdown: [] },
        2: { text: "千克", confidence: 0.92, score: null, reason: "", breakdown: [] },
        3: {
          text: "物体不受力就会一直匀速运动",
          confidence: 0.9,
          score: 8,
          reason: "漏写静止状态，扣2分",
          breakdown: [
            { criterion: "不受外力条件", hit: true, score: 5, max: 5, evidence: "写出不受力" },
            { criterion: "保持静止或匀速直线运动", hit: false, score: 3, max: 5, evidence: "未提静止状态" },
          ],
        },
      },
    });
  } else if (textParts.includes("空白试卷")) {
    // 模拟自动扫描空卷
    reply = JSON.stringify({
      title: "高一生物问答题测验",
      questions: [
        { no: 1, type: "single", options: 4, score: 4, questionText: "细胞呼吸的主要场所是？", answer: "B", rubric: "" },
        {
          no: 2,
          type: "essay",
          options: 0,
          score: 10,
          questionText: "简述光合作用的两个阶段及其能量转化过程。",
          answer: "光反应将光能转化为ATP中活跃化学能；暗反应将活跃化学能转化为有机物中稳定化学能。",
          rubric: "要点1：光反应能量转化（5分）；要点2：暗反应能量转化（5分）",
        },
        {
          no: 3,
          type: "essay",
          options: 0,
          score: 6,
          questionText: "说明酶具有高效性的原因。",
          answer: "酶能显著降低化学反应的活化能。",
          rubric: "答出显著降低活化能得满分6分",
        },
      ],
    });
  } else if (textParts.includes("【老师指令】")) {
    // 模拟 AI 阅卷指令对话框执行
    reply = JSON.stringify({
      reply: "已将“错别字不扣分，核心意思正确即给分”保存为本试卷全局评分指令，并将第 2 题得分调整为 8 分。",
      actions: [
        { type: "update_prompt", prompt: "问答题错别字不扣分，核心意思正确即给分" },
        { type: "set_score", no: 2, score: 8, reason: "按放宽口径改判为 8 分" },
      ],
    });
  } else if (textParts.includes("标准答案") && !textParts.includes("作答试卷")) {
    // 模拟拍照提取标准答案页
    reply = JSON.stringify({
      answers: {
        1: "A",
        2: "B",
        3: "C",
        4: "D",
        5: "AC",
        6: "BD",
        7: "T",
        8: "F",
        9: "0.5",
        10: "北京",
        11: "12",
        12: "光合作用将光能转化为化学能并释放氧气",
      },
    });
  } else if (textParts.includes("作答试卷")) {
    // 模拟整页模式手写问答题评分
    reply = JSON.stringify({
      name: "王五",
      studentId: "0201",
      answers: {
        1: { text: "B", confidence: 0.98, score: null, reason: "", breakdown: [] },
        2: {
          text: "光反应把光能变成ATP能量，暗反应合成糖类",
          confidence: 0.91,
          score: 7,
          reason: "光反应答对，暗反应未明确写稳定化学能",
          breakdown: [
            { criterion: "光反应能量转化", hit: true, score: 5, max: 5, evidence: "写出光能变成ATP能量" },
            { criterion: "暗反应能量转化", hit: false, score: 2, max: 5, evidence: "只写合成糖类，未提稳定化学能" },
          ],
        },
        3: {
          text: "酶可以大幅降低反应活化能",
          confidence: 0.95,
          score: 6,
          reason: "要点完整准确",
          breakdown: [{ criterion: "显著降低活化能", hit: true, score: 6, max: 6, evidence: "写出大幅降低反应活化能" }],
        },
      },
    });
  } else if (textParts.includes("作答框")) {
    // 模拟手写框识别：按调用顺序分别返回学生1（张三）和学生2（李四）的手写转写
    hwCallIdx++;
    if (hwCallIdx === 1) {
      reply = JSON.stringify({
        items: [
          { id: "q9", text: "1/2", confidence: 0.96, score: null, reason: "" },
          { id: "q10", text: "北京", confidence: 0.95, score: null, reason: "" },
          { id: "q11", text: "x = 12", confidence: 0.92, score: null, reason: "" },
          {
            id: "q12",
            text: "把光能变成化学能",
            confidence: 0.9,
            score: 7,
            reason: "答出能量转化，未答出释放氧气，扣3分",
            breakdown: [
              { criterion: "光能转化为化学能", hit: true, score: 7, max: 7, evidence: "学生写出把光能变成化学能" },
              { criterion: "释放氧气", hit: false, score: 0, max: 3, evidence: "未提及释放氧气" },
            ],
          },
        ],
      });
    } else {
      reply = JSON.stringify({
        items: [
          { id: "q9", text: "50%", confidence: 0.94, score: null, reason: "" },
          { id: "q10", text: "上海", confidence: 0.91, score: null, reason: "" },
          { id: "q11", text: "13", confidence: 0.88, score: null, reason: "" },
          { id: "q12", text: "吸收二氧化碳放出氧气", confidence: 0.85, score: 5, reason: "答出氧气，未提能量转化" },
        ],
      });
    }
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ choices: [{ message: { content: reply } }] }));
});

await new Promise((r) => mockLlm.listen(MOCK_LLM_PORT, "127.0.0.1", r));

// ---------- 2. 启动被测 server.js ----------
const serverProc = spawn(process.execPath, [path.join(ROOT, "server.js")], {
  env: { ...process.env, PORT: String(APP_PORT) },
  stdio: ["ignore", "pipe", "pipe"],
});
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("server.js 启动超时")), 10000);
  serverProc.stdout.on("data", (d) => {
    if (d.toString().includes(String(APP_PORT))) {
      clearTimeout(timer);
      resolve();
    }
  });
  serverProc.stderr.on("data", (d) => process.stderr.write(d));
});

const browser = await chromium.launch({
  executablePath: "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  headless: true,
});

const consoleErrors = [];
const pageErrors = [];

try {
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, acceptDownloads: true });
  const page = await context.newPage();
  page.on("console", (m) => {
    if (m.type() === "error") consoleErrors.push(m.text());
  });
  page.on("pageerror", (e) => pageErrors.push(e.message));
  page.on("dialog", (d) => d.accept());

  await page.goto(`http://127.0.0.1:${APP_PORT}/index.html`, { waitUntil: "networkidle" });
  assert.equal(await page.title(), "阿昕酱拍卷通 · AI 拍照批量阅卷");

  // ---------- 3. 配置大模型设置并测试连接（走 server.js 代理） ----------
  await page.click('[data-nav="settings"]');
  await page.fill("#setSchool", "示范实验中学");
  await page.fill("#setBaseUrl", `http://127.0.0.1:${MOCK_LLM_PORT}/v1`);
  await page.fill("#setModel", "mock-vl");
  await page.fill("#setApiKey", "sk-test-key");
  await page.check("#setUseProxy");
  await page.click("#setTestLlmBtn");
  await page.waitForFunction(() => document.querySelector("#setTestResult").textContent.includes("连接成功"), { timeout: 10000 });
  await page.click("#setSaveBtn");
  console.log("✓ 设置与代理连接测试通过");

  // ---------- 4. 新建综合试卷 ----------
  await page.click("#homeNewExamBtn");
  await page.fill("#edName", "高一理科综合随堂测");
  await page.fill("#edIdDigits", "4");

  // 修改默认分组题数：4单选(3分) + 2多选(4分) + 2判断(2分) + 2填空(3分) + 1计算(10分) + 1简答(10分) = 50分
  const counts = [4, 2, 2, 2, 1, 1];
  const secCards = page.locator("#edSections .sec-card");
  assert.equal(await secCards.count(), 6);
  for (let i = 0; i < counts.length; i++) {
    await secCards.nth(i).locator('input[data-k="count"]').fill(String(counts[i]));
  }
  await page.fill("#edRoster", "0101 张三\n0102 李四");
  const summaryText = await page.locator("#edSummary").textContent();
  assert.ok(summaryText.includes("共 12 题") && summaryText.includes("满分 50 分"), `摘要不符: ${summaryText}`);
  assert.equal(await page.locator("#edOverflowWarn").isVisible(), false, "不应超出 A4");
  await page.click("#edSaveBtn");
  await page.waitForSelector("#screen-answers.active");
  console.log("✓ 新建试卷与版面计算通过：", summaryText);

  // ---------- 5. 拍照自动录入标准答案（Mock AI） + 手动核对保存 ----------
  // 生成一张空白小图作为“答案页照片”
  const dummyPng = await page.evaluate(async () => {
    const c = document.createElement("canvas");
    c.width = 200;
    c.height = 200;
    c.getContext("2d").fillStyle = "#fff";
    c.getContext("2d").fillRect(0, 0, 200, 200);
    return c.toDataURL("image/png").split(",")[1];
  });
  const tmpDir = path.join(ROOT, "tests", "tmp");
  fs.mkdirSync(tmpDir, { recursive: true });
  const keyImgPath = path.join(tmpDir, "answer-key.png");
  fs.writeFileSync(keyImgPath, Buffer.from(dummyPng, "base64"));

  await page.setInputFiles("#ansLlmFile", keyImgPath);
  await page.waitForFunction(() => document.querySelector("#ansImportStatus").textContent.includes("已识别并填入 12 道题"), { timeout: 10000 });
  // 手动检查第 9 题输入值，确认填入成功
  assert.equal(await page.locator('input[data-ans="9"]').inputValue(), "0.5");
  await page.click("#ansSaveBtn");
  await page.waitForSelector("#screen-exam.active");
  const examId = await page.evaluate(() => location.hash.split(":")[1]);
  console.log("✓ 标准答案拍照导入并保存通过, examId =", examId);

  // ---------- 6. 验证打印答题卡页面（sheet.html） ----------
  const sheetPage = await context.newPage();
  await sheetPage.goto(`http://127.0.0.1:${APP_PORT}/sheet.html?exam=${examId}`, { waitUntil: "networkidle" });
  await sheetPage.waitForSelector("#page .marker");
  assert.equal(await sheetPage.locator("#page .marker").count(), 5, "应渲染 4 个定位块 + 1 个方向标记");
  assert.equal(await sheetPage.locator("#overflowWarn").isVisible(), false);
  await sheetPage.close();
  console.log("✓ 打印答题卡页面渲染验证通过");

  // ---------- 7. 生成 2 张模拟拍照答卷（含透视偏移、阴影、以及 180° 倒拍！） ----------
  const [img1B64, img2B64] = await page.evaluate(async (id) => {
    const exam = await Store.getExam(id);
    const L = Layout.computeLayout(exam);
    const PX = 6;
    const W = Math.round(L.page.width * PX);
    const H = Math.round(L.page.height * PX);

    function drawSheet({ studentId, answers, rotate180, shadow }) {
      const sheet = document.createElement("canvas");
      sheet.width = W;
      sheet.height = H;
      const ctx = sheet.getContext("2d");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, W, H);

      // 4 个四角定位块 + 方向标记
      ctx.fillStyle = "#000";
      L.markers.forEach((m) =>
        ctx.fillRect((m.x - L.marker.size / 2) * PX, (m.y - L.marker.size / 2) * PX, L.marker.size * PX, L.marker.size * PX),
      );
      ctx.fillRect(L.orient.x * PX, L.orient.y * PX, L.orient.size * PX, L.orient.size * PX);

      // 学号气泡
      L.idBubbles.forEach((b) => {
        const filled = studentId && studentId[b.digit] === String(b.value);
        ctx.beginPath();
        ctx.arc(b.x * PX, b.y * PX, (L.idBubbleD / 2) * PX, 0, Math.PI * 2);
        if (filled) {
          ctx.fillStyle = "#1a1a1a";
          ctx.fill();
        } else {
          ctx.strokeStyle = "#333";
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }
      });

      // 客观题气泡
      L.objective.forEach((q) => {
        const picked = answers[q.no] || "";
        q.bubbles.forEach((b) => {
          const filled = picked.includes(b.opt);
          ctx.beginPath();
          ctx.arc(b.x * PX, b.y * PX, (L.objBubbleD / 2) * PX, 0, Math.PI * 2);
          if (filled) {
            ctx.fillStyle = "#1a1a1a";
            ctx.fill();
          } else {
            ctx.strokeStyle = "#333";
            ctx.lineWidth = 1.5;
            ctx.stroke();
          }
        });
      });

      // 手写框 + 模拟笔迹
      ctx.strokeStyle = "#111";
      ctx.lineWidth = 2;
      ctx.fillStyle = "#111";
      ctx.font = "28px sans-serif";
      L.boxes.forEach((b) => {
        ctx.strokeRect(b.x * PX, b.y * PX, b.w * PX, b.h * PX);
        if (answers[b.no]) ctx.fillText(answers[b.no], (b.x + 6) * PX, (b.y + b.h * 0.65) * PX);
      });

      // 放到深色桌面上，加微小旋转 + 光照渐变阴影，模拟真实手机拍摄
      const photo = document.createElement("canvas");
      photo.width = W + 220;
      photo.height = H + 220;
      const pctx = photo.getContext("2d");
      pctx.fillStyle = "#3a322a";
      pctx.fillRect(0, 0, photo.width, photo.height);
      pctx.save();
      pctx.translate(photo.width / 2, photo.height / 2);
      pctx.rotate(rotate180 ? Math.PI + 0.04 : -0.035);
      pctx.drawImage(sheet, -W / 2, -H / 2);
      pctx.restore();
      if (shadow) {
        const g = pctx.createLinearGradient(0, 0, photo.width, photo.height);
        g.addColorStop(0, "rgba(0,0,0,0)");
        g.addColorStop(1, "rgba(0,0,0,0.32)");
        pctx.fillStyle = g;
        pctx.fillRect(0, 0, photo.width, photo.height);
      }
      return photo.toDataURL("image/jpeg", 0.92).split(",")[1];
    }

    // 学生1（张三 0101）：单选4全对(12) + 多选5全对(4) + 多选6漏选B(2) + 判断7/8全对(4) + 填空9/10全对(6) + 计算11对(10) + 简答12(7) = 45分
    const p1 = drawSheet({
      studentId: "0101",
      answers: { 1: "A", 2: "B", 3: "C", 4: "D", 5: "AC", 6: "B", 7: "T", 8: "F", 9: "1/2", 10: "北京", 11: "x=12", 12: "光能转化学能" },
      rotate180: false,
      shadow: true,
    });
    // 学生2（李四 0102，倒拍180°！）：单选1错(B)、2对(B)、3未答、4对(D)=6 + 多选5错选(AB)=0 + 多选6全对(BD)=4 + 判断7对(T)/8错(T)=2 + 填空9对(50%)=3 + 填空10错=0 + 计算11错=0 + 简答12(5) = 20分
    const p2 = drawSheet({
      studentId: "0102",
      answers: { 1: "B", 2: "B", 3: "", 4: "D", 5: "AB", 6: "BD", 7: "T", 8: "T", 9: "50%", 10: "上海", 11: "13", 12: "释放氧气" },
      rotate180: true,
      shadow: true,
    });
    return [p1, p2];
  }, examId);

  const p1Path = path.join(tmpDir, "student1.jpg");
  const p2Path = path.join(tmpDir, "student2_upside_down.jpg");
  fs.writeFileSync(p1Path, Buffer.from(img1B64, "base64"));
  fs.writeFileSync(p2Path, Buffer.from(img2B64, "base64"));

  // ---------- 8. 批量导入 2 张答卷并等待处理完成 ----------
  await page.setInputFiles("#exFileInput", [p1Path, p2Path]);
  let subs = [];
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    subs = await page.evaluate((id) => Store.getSubmissions(id), examId);
    if (subs.length === 2 && subs.every((s) => s.status === "review" || s.status === "done" || s.status === "error")) break;
    await new Promise((r) => setTimeout(r, 400));
  }
  console.log("consoleErrors:", consoleErrors, "pageErrors:", pageErrors);
  console.log(
    "批改结果：",
    subs.map((s) => ({ name: s.name, studentId: s.studentId, status: s.status, total: s.total, error: s.error })),
  );

  assert.equal(subs[0].status, "review", "学生1含简答题应为待复核");
  assert.equal(subs[0].studentId, "0101", "学生1学号识别失败");
  assert.equal(subs[0].name, "张三", "花名册姓名自动匹配失败");
  assert.equal(subs[0].total, 45, `学生1总分应为 45，实际 ${subs[0].total}，明细：${JSON.stringify(subs[0].results)}`);
  assert.equal(subs[0].results[6].partial, true, "第6题多选漏选应得半分");
  assert.equal(subs[0].results[9].correct, true, "第9题 1/2 应与 0.5 客观等价");
  assert.equal(subs[0].results[11].correct, true, "第11题 x=12 应与 12 客观等价");

  assert.equal(subs[1].status, "review", "学生2（倒拍）应识别成功并待复核");
  assert.equal(subs[1].studentId, "0102", "倒拍180°自动翻正识别学号失败");
  assert.equal(subs[1].name, "李四");
  assert.equal(subs[1].total, 20, `学生2总分应为 20，实际 ${subs[1].total}，明细：${JSON.stringify(subs[1].results)}`);
  assert.equal(subs[1].results[9].correct, true, "第9题 50% 应与 0.5 客观等价");
  console.log("✓ 批量识别 + 倒拍翻正 + 阴影去噪 + 数值等价判分全部准确！");

  // ---------- 9. 单卷复核页：改分并跳下一份 ----------
  await page.locator("#exSubList .sub-row").first().click();
  await page.waitForSelector("#screen-review.active");
  assert.ok((await page.locator(".crop-img").count()) >= 4, "应显示手写题裁切原图");
  // 将第 12 题简答从 7 分改为 8 分 → 张三总分变为 46
  await page.locator('input[data-sc="12"]').fill("8");
  await page.locator('input[data-sc="12"]').dispatchEvent("change");
  await page.waitForFunction(() => document.querySelector("#revTotalBadge").textContent.startsWith("46 / 50"));
  await page.click("#revConfirmNextBtn");
  // 自动跳到第2份待复核（李四）
  await page.waitForFunction(() => document.querySelector("#revName").value === "李四");
  await page.click("#revConfirmNextBtn");
  await page.waitForSelector("#screen-exam.active");
  const avgText = await page.locator("#exKpiAvg").textContent();
  assert.equal(avgText, "33", `复核后全班均分应为 (46+20)/2 = 33，实际 ${avgText}`);
  console.log("✓ 复核改分与连续确认跳转通过，全班均分 =", avgText);

  // ---------- 10. 统计页 & 导出 Excel / CSV ----------
  await page.click("#exStatsBtn");
  await page.waitForSelector("#screen-stats.active");
  assert.equal(await page.locator("#stMax").textContent(), "46");
  assert.equal(await page.locator("#stMin").textContent(), "20");

  const [xlsDl] = await Promise.all([page.waitForEvent("download"), page.click("#stExportXlsBtn")]);
  const xlsPath = await xlsDl.path();
  const xlsContent = fs.readFileSync(xlsPath, "utf-8");
  assert.ok(xlsContent.includes("成绩明细") && xlsContent.includes("题目分析") && xlsContent.includes("张三"), "Excel 导出内容异常");

  const [csvDl] = await Promise.all([page.waitForEvent("download"), page.click("#stExportCsvBtn")]);
  const csvPath = await csvDl.path();
  const csvContent = fs.readFileSync(csvPath, "utf-8");
  assert.ok(csvContent.startsWith("\uFEFF") && csvContent.includes("张三") && csvContent.includes("李四"), "CSV 导出内容异常");
  assert.equal(consoleErrors.length, 0, "存在控制台报错：" + consoleErrors.join("; "));
  assert.equal(pageErrors.length, 0, "存在页面异常：" + pageErrors.join("; "));
  console.log("✓ 学情统计与 Excel/CSV 导出验证通过");

  // ---------- 11. 补充验证：离线扫标准答题卡录入客观题答案 ----------
  await page.click("#stBackBtn");
  await page.waitForSelector("#screen-exam.active");
  await page.click("#exAnsBtn");
  await page.waitForSelector("#screen-answers.active");
  await page.setInputFiles("#ansOmrFile", p1Path);
  await page.waitForFunction(() => document.querySelector("#ansImportStatus").textContent.includes("已从答题卡导入 8 道客观题答案"), { timeout: 20000 });
  console.log("✓ 离线扫标准答题卡导入客观题答案通过");

  // ---------- 12. 新功能验证：自动扫描空白试卷建卷 ----------
  await page.goto(`http://127.0.0.1:${APP_PORT}/index.html#editor`);
  await page.waitForSelector("#screen-editor.active");
  await page.fill("#edBlankHint", "问答题按采分点拆解");
  await page.setInputFiles("#edBlankFile", keyImgPath);
  await page.waitForFunction(() => document.querySelector("#edBlankStatus").textContent.includes("已自动识别 3 道题"), { timeout: 15000 });
  assert.equal(await page.locator("#edName").inputValue(), "高一生物问答题测验");
  assert.equal(await page.locator("#edMode").inputValue(), "free");
  await page.click("#edSaveBtn");
  await page.waitForSelector("#screen-answers.active");
  assert.ok((await page.locator('input[data-stem="2"]').inputValue()).includes("光合作用"), "空卷扫描应自动填入问答题题干");
  await page.click("#ansSaveBtn");
  await page.waitForSelector("#screen-exam.active");
  const freeExamId = await page.evaluate(() => location.hash.split(":")[1]);
  console.log("✓ 自动扫描空白试卷建卷通过, freeExamId =", freeExamId);

  // ---------- 13. 新功能验证：识别手写问答题并展示采分点明细 ----------
  await page.setInputFiles("#exFileInput", keyImgPath);
  let freeSubs = [];
  const d2 = Date.now() + 20000;
  while (Date.now() < d2) {
    freeSubs = await page.evaluate((id) => Store.getSubmissions(id), freeExamId);
    if (freeSubs.length === 1 && (freeSubs[0].status === "review" || freeSubs[0].status === "done")) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  assert.equal(freeSubs.length, 1);
  assert.equal(freeSubs[0].name, "王五");
  assert.equal(freeSubs[0].total, 17, `应得 4+7+6=17 分，实际 ${freeSubs[0].total}`);
  await page.locator("#exSubList .sub-row").first().click();
  await page.waitForSelector("#screen-review.active");
  assert.ok((await page.locator(".q-stem").count()) >= 2, "复核页应展示扫描出来的问答题原题题干");
  assert.ok((await page.locator(".bd-item").count()) >= 3, "复核页应展示问答题逐条采分点得分明细");
  console.log("✓ 手写问答题识别与采分点明细展示通过（王五 17/20 分）");

  // ---------- 14. 新功能验证：AI 阅卷指令对话框（改全局口径 + 单题改分） ----------
  await page.click("#fabCmdBtn");
  await page.waitForSelector("#cmdModal.open");
  await page.fill("#cmdInput", "把第2题放宽，学生写出了核心意思，改判为8分，并把错别字不扣分设为全局指令");
  await page.click("#cmdSendBtn");
  await page.waitForFunction(() => document.querySelectorAll(".cmd-act-tag").length >= 2, { timeout: 15000 });
  assert.ok((await page.locator("#cmdActivePrompt").textContent()).includes("错别字不扣分"), "全局评分指令栏应更新");
  assert.equal(await page.locator("#revTotalBadge").textContent(), "18 / 20", "指令改分后总分应实时更新为 18 / 20");
  await page.click("#cmdCloseBtn");
  console.log("✓ AI 阅卷指令对话框执行与实时刷新通过（总分更新为 18/20）");

  // ---------- 15. 新功能验证：试卷文件上传通道（.docx 标准答案 + .docx & 2页 .pdf 学生答卷） ----------
  const ansDocxPath = path.join(tmpDir, "高一物理标准答案.docx");
  const stuDocxPath = path.join(tmpDir, "赵六-答卷.docx");
  const stuPdfPath = path.join(tmpDir, "陈七-两页答卷.pdf");
  fs.writeFileSync(
    ansDocxPath,
    buildDocx(["高一物理随堂测验标准答案", "1. C（5分）", "2. 牛顿|N（5分）", "3. 牛顿第一定律：不受外力时保持静止或匀速直线运动（10分）"]),
  );
  fs.writeFileSync(
    stuDocxPath,
    buildDocx(["姓名：赵六 学号：0301", "1. C", "2. N", "3. 物体不受外力时保持静止或匀速直线运动"]),
  );
  fs.writeFileSync(stuPdfPath, buildTwoPagePdf());

  await page.goto(`http://127.0.0.1:${APP_PORT}/index.html#home`);
  await page.waitForSelector("#screen-home.active");

  // 直接在首页上传 .docx 标准答案（无需跳二级页面），并在更多选项里预览解析
  await page.setInputFiles("#upAnsFile", ansDocxPath);
  await page.click("#upMoreOpts > summary");
  await page.click("#upParseAnsBtn");
  await page.waitForFunction(() => document.querySelector("#upAnsStatus").textContent.includes("已解析出 3 道题"), { timeout: 15000 });
  assert.ok((await page.locator("#upParsedPreview").textContent()).includes("牛顿第一定律"), "解析预览应包含标准答案内容");

  // 直接在首页批量上传 .docx 与 2页 .pdf 学生答卷并一键开始批改
  await page.setInputFiles("#upStuFile", [stuDocxPath, stuPdfPath]);
  await page.click("#upStartBtn");
  await page.waitForSelector("#screen-exam.active", { timeout: 20000 });
  const uploadExamId = await page.evaluate(() => location.hash.split(":")[1]);

  let upSubs = [];
  const d3 = Date.now() + 30000;
  while (Date.now() < d3) {
    upSubs = await page.evaluate((id) => Store.getSubmissions(id), uploadExamId);
    if (upSubs.length === 2 && upSubs.every((s) => s.status === "review" || s.status === "done" || s.status === "error")) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  assert.equal(upSubs.length, 2);
  const zhao = upSubs.find((s) => s.name === "赵六");
  const chen = upSubs.find((s) => s.name === "陈七");
  assert.ok(zhao && chen, `答卷结果异常: ${JSON.stringify(upSubs.map((s) => ({ name: s.name, status: s.status, err: s.error })))}`);
  assert.equal(zhao.total, 20, `赵六应得满分 20，实际 ${zhao.total}`);
  assert.equal(chen.total, 13, `陈七应得 5+0+8=13，实际 ${chen.total}`);
  assert.equal(chen.pageIds.length, 2, "2 页 PDF 应渲染保存 2 页图片");

  // 验证复核页展示电子文档原文与多页 PDF 翻页器
  await page.goto(`http://127.0.0.1:${APP_PORT}/index.html#review:${uploadExamId}/${zhao.id}`);
  await page.waitForSelector("#screen-review.active");
  assert.equal(await page.locator("#revTextDoc").isVisible(), true, "Word 答卷复核页应展示电子原文");
  await page.goto(`http://127.0.0.1:${APP_PORT}/index.html#review:${uploadExamId}/${chen.id}`);
  await page.waitForSelector("#screen-review.active");
  assert.equal(await page.locator("#revPagePager").isVisible(), true, "多页 PDF 复核页应展示翻页器");
  assert.equal(await page.locator("#revPageInfo").textContent(), "正面 (第 1 / 2 页)");
  await page.click("#revPageNext");
  await page.waitForFunction(() => document.querySelector("#revPageInfo").textContent === "反面 (第 2 / 2 页)");
  console.log("✓ 试卷文件上传通道（.docx 标准答案 + .docx/多页 .pdf 批量自动评分 + 复核预览）全部通过！");

  // ---------- 17. 新功能验证：答卷批量删除 + 首页试卷批量删除 ----------
  await page.goto(`http://127.0.0.1:${APP_PORT}/index.html#exam:${uploadExamId}`);
  await page.waitForSelector("#screen-exam.active");
  await page.click("#exBatchBtn");
  await page.waitForSelector("#exBatchBar", { state: "visible" });
  await page.click("#exSelectAllBtn");
  await page.click("#exDelSelBtn");
  await page.waitForFunction(() => document.querySelector("#exKpiCount").textContent === "0");

  await page.goto(`http://127.0.0.1:${APP_PORT}/index.html#home`);
  await page.waitForSelector("#screen-home.active");
  const beforeCount = await page.locator("#homeExamList .exam-item").count();
  assert.equal(beforeCount, 3, "此时首页应有 3 份试卷");
  await page.click("#homeBatchBtn");
  await page.locator("#homeExamList .exam-item").nth(0).click();
  await page.locator("#homeExamList .exam-item").nth(1).click();
  await page.click("#homeDelSelBtn");
  await page.waitForFunction(() => document.querySelectorAll("#homeExamList .exam-item").length === 1);
  console.log("✓ 批量删除答卷与批量删除试卷全部通过！");

  // ---------- 18. 新功能验证：正反双面试卷自动合并批改（4 张图 → 2 位双面学生） + 补传反面 ----------
  const front1 = path.join(tmpDir, "同学甲_正面.png");
  const back1 = path.join(tmpDir, "同学甲_反面.png");
  const front2 = path.join(tmpDir, "同学乙_正面.png");
  const back2 = path.join(tmpDir, "同学乙_反面.png");
  for (const fp of [front1, back1, front2, back2]) fs.copyFileSync(keyImgPath, fp);

  await page.setInputFiles("#upAnsFile", ansDocxPath);
  await page.click('#upSideSeg button[data-pps="2"]');
  await page.setInputFiles("#upStuFile", [front1, back1, front2, back2]);
  assert.equal(await page.locator("#upStuCountBadge").textContent(), "2 份", "4 张图按正反双面应合并为 2 份答卷");
  await page.click("#upStartBtn");
  await page.waitForSelector("#screen-exam.active", { timeout: 20000 });
  const duplexExamId = await page.evaluate(() => location.hash.split(":")[1]);
  let duplexSubs = [];
  const d4 = Date.now() + 20000;
  while (Date.now() < d4) {
    duplexSubs = await page.evaluate((id) => Store.getSubmissions(id), duplexExamId);
    if (duplexSubs.length === 2 && duplexSubs.every((s) => s.status === "review" || s.status === "done")) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  assert.equal(duplexSubs.length, 2, "正反双面 4 张图应生成 2 位学生");
  assert.equal(duplexSubs[0].pageIds.length, 2, "每位双面学生应包含正反 2 页");
  assert.equal(duplexSubs[1].pageIds.length, 2);

  // 验证复核页可补传续页
  await page.goto(`http://127.0.0.1:${APP_PORT}/index.html#review:${duplexExamId}/${duplexSubs[0].id}`);
  await page.waitForSelector("#screen-review.active");
  await page.setInputFiles("#revAddPageFile", back1);
  await page.waitForFunction(
    async (sid) => {
      const s = await Store.getSubmission(sid);
      return s && s.pageIds && s.pageIds.length === 3;
    },
    duplexSubs[0].id,
    { timeout: 10000 },
  );
  console.log("✓ 正反双面试卷自动合并批改（4图→2人）与补传续页通过！");

  assert.equal(consoleErrors.length, 0, "存在控制台报错：" + consoleErrors.join("; "));
  assert.equal(pageErrors.length, 0, "存在页面异常：" + pageErrors.join("; "));
  console.log(`\n🎉 全部 18 项端到端测试通过！（大模型代理共处理 ${llmCalls} 次请求，零报错）`);
} finally {
  fs.rmSync(path.join(ROOT, "tests", "tmp"), { recursive: true, force: true });
  await browser.close();
  serverProc.kill();
  mockLlm.close();
}
