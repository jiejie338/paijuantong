/**
 * llm.js - 多模态大模型客户端（OpenAI 兼容接口）
 * 可接通义千问 VL、智谱 GLM-4V、豆包视觉、Gemini（OpenAI 兼容端点）、OpenAI 等。
 *
 * 客观性原则：
 *   - 填空 / 计算题只让模型“转写”手写内容，不把标准答案发给模型，避免模型被答案带偏；
 *     对错由 grader.js 的规则判定。
 *   - 只有简答题才把参考要点发给模型，由模型给参考分，并强制老师复核。
 *
 * 提示词设计参考了 NeuroMark (c) BobH233, MIT License 的结构化阅卷思路。
 */

(function () {
  const PRESETS = {
    custom: { name: "自定义", baseUrl: "", model: "" },
    qwen: { name: "通义千问（阿里云百炼）", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-vl-max" },
    zhipu: { name: "智谱 GLM-4V", baseUrl: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4v-plus" },
    doubao: { name: "豆包（火山方舟）", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", model: "填写推理接入点 ID" },
    gemini: { name: "Google Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", model: "gemini-2.5-flash" },
    openai: { name: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4o" },
  };

  const TYPE_LABEL = { single: "单选题", multi: "多选题", tf: "判断题", fill: "填空题", calc: "计算题", essay: "简答题", name: "姓名" };

  function isConfigured(settings = Store.getSettings()) {
    if (settings.llmUseProxy) return true;
    return !!(settings.llmBaseUrl && settings.llmModel && settings.llmApiKey);
  }

  async function chat(messages, { settings = Store.getSettings(), timeoutMs = 120000, json = true } = {}) {
    if (!isConfigured(settings)) throw new Error("还没有配置大模型接口，请到“设置”里填写");
    const url = settings.llmUseProxy ? "api/llm/chat/completions" : settings.llmBaseUrl.replace(/\/+$/, "") + "/chat/completions";
    const headers = { "Content-Type": "application/json" };
    if (settings.llmApiKey) headers.Authorization = "Bearer " + settings.llmApiKey;
    if (settings.llmUseProxy && settings.llmBaseUrl) headers["X-Target-Base-Url"] = settings.llmBaseUrl.replace(/\/+$/, "");
    const body = { model: settings.llmModel || undefined, messages, temperature: 0 };

    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: ctrl.signal });
        clearTimeout(timer);
        if (!res.ok) {
          const txt = await res.text().catch(() => "");
          const err = new Error(`大模型接口返回 ${res.status}：${txt.slice(0, 300)}`);
          err.status = res.status;
          if (res.status === 429 || res.status >= 500) {
            lastErr = err;
            await sleep(1500 * (attempt + 1));
            continue;
          }
          throw err;
        }
        const data = await res.json();
        let content = data?.choices?.[0]?.message?.content ?? "";
        if (Array.isArray(content)) content = content.map((c) => c.text || "").join("");
        return json ? parseJson(content) : content;
      } catch (e) {
        clearTimeout(timer);
        if (e.name === "AbortError") lastErr = new Error("大模型请求超时");
        else if (e instanceof TypeError) lastErr = new Error("无法连接大模型接口（网络不通或该服务不允许浏览器跨域调用，可在设置里开启“通过代理转发”）");
        else throw e;
      }
    }
    throw lastErr;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /** 从模型输出里稳健地取出 JSON */
  function parseJson(text) {
    let t = String(text || "").trim();
    t = t.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
    const s = t.indexOf("{");
    const e = t.lastIndexOf("}");
    if (s < 0 || e < 0) throw new Error("大模型没有返回 JSON：" + t.slice(0, 200));
    const body = t.slice(s, e + 1);
    try {
      return JSON.parse(body);
    } catch (err) {
      // 常见问题：LaTeX 单反斜杠
      return JSON.parse(body.replace(/\\(?!["\\/bfnrtu])/g, "\\\\"));
    }
  }

  const SYSTEM_RECOGNIZE = `你是一名严谨、客观的阅卷助手，负责识别学生在答题卡上的手写内容。
规则：
1. 每张图片是答题卡上的一个作答框，图片前的文字说明了它对应的题号和题型。
2. 【姓名】条目：只转写姓名文字。
3. 【填空题】【计算题】条目：只做“转写”，不要判断对错、不要纠正错别字、不要补全学生没写的内容。
   - 填空题：转写学生写下的答案原文。
   - 计算题：只提取学生写出的最终结果（有“答：”、画框或写在最后的结果为准），不要自己计算。
   - 数学写法统一为纯文本：分数写 a/b，乘方写 x^2，根号写 sqrt(2)，π 写 π。
   - 被划掉、涂改作废的内容不算。没有作答时 text 填 ""。
4. 【简答题】条目：先转写学生作答要点，再严格依据给出的参考答案与评分要点打分；
   - 分数不能超过满分，最小步长 0.5 分；不能把模糊、无法辨认的内容当作正确；
   - 与参考答案意思等价的表述可以得分；reason 用一两句话说明得分点和扣分点。
5. confidence 为 0~1 的小数，表示你对“认字”是否准确的把握；字迹潦草、看不清时要给低分。
6. 只输出一个 JSON 对象，不要输出任何其他文字，格式：
{"items":[{"id":"条目ID","text":"转写内容","confidence":0.95,"score":null,"reason":""}]}
（非简答题的 score 填 null）`;

  /**
   * 识别一批手写作答框
   * @param {Array<{id:string,type:string,no?:number,image:string,key?:string,rubric?:string,score?:number}>} items
   * @returns {Promise<Object<string,{text:string,confidence:number,score:number|null,reason:string}>>}
   */
  async function recognizeHandwriting(items, settings) {
    const out = {};
    const CHUNK = 6;
    for (let i = 0; i < items.length; i += CHUNK) {
      const part = items.slice(i, i + CHUNK);
      const content = [{ type: "text", text: `下面共 ${part.length} 个作答框，请逐个识别，并按要求输出 JSON。` }];
      part.forEach((it) => {
        let desc = `【条目ID：${it.id}】`;
        if (it.type === "name") desc += "姓名栏";
        else desc += `第 ${it.no} 题（${TYPE_LABEL[it.type]}）`;
        if (it.type === "essay") {
          desc += `，满分 ${it.score} 分。\n参考答案：${it.key || "（未提供）"}`;
          if (it.rubric) desc += `\n评分要点：${it.rubric}`;
        }
        content.push({ type: "text", text: desc });
        content.push({ type: "image_url", image_url: { url: it.image } });
      });
      const res = await chat([{ role: "system", content: SYSTEM_RECOGNIZE }, { role: "user", content }], { settings });
      (res.items || []).forEach((r) => {
        if (r && r.id != null) out[String(r.id)] = normalizeItem(r);
      });
    }
    return out;
  }

  function normalizeItem(r) {
    let conf = Number(r.confidence);
    if (!isFinite(conf)) conf = 0.5;
    if (conf > 1) conf = conf / 100;
    const score = r.score === null || r.score === undefined || r.score === "" ? null : Number(r.score);
    return { text: String(r.text ?? "").trim(), confidence: conf, score: isFinite(score) ? score : null, reason: String(r.reason ?? "") };
  }

  /**
   * 语义等价判断（仅在试卷开启“填空题允许语义等价”时使用，只发送文字）
   * @param {Array<{id:string,type:string,key:string,student:string}>} pairs
   */
  async function judgeEquivalent(pairs, settings) {
    if (!pairs.length) return {};
    const lines = pairs.map((p) => `ID=${p.id}｜题型=${TYPE_LABEL[p.type]}｜标准答案=${p.key}｜学生答案=${p.student}`).join("\n");
    const res = await chat(
      [
        {
          role: "system",
          content:
            '你是客观的阅卷老师。判断学生答案与标准答案是否“意思完全等价”（同义词、等价数学表达、单位换算后相等算等价；多写、少写、概念不同不算）。只输出 JSON：{"items":[{"id":"","equivalent":true,"reason":""}]}',
        },
        { role: "user", content: lines },
      ],
      { settings },
    );
    const out = {};
    (res.items || []).forEach((r) => (out[String(r.id)] = { equivalent: !!r.equivalent, reason: String(r.reason || "") }));
    return out;
  }

  function describeStructure(questions) {
    return questions
      .map((q) => {
        let t = `第${q.no}题：${TYPE_LABEL[q.type]}`;
        if (q.type === "single" || q.type === "multi") t += `（选项 ${Layout.optionLabels(q).join("/")}）`;
        if (q.type === "tf") t += "（答案用 T 表示对，F 表示错）";
        return t;
      })
      .join("\n");
  }

  /**
   * 从标准答案页照片中提取答案
   * @param {string[]} images - dataURL 列表
   * @param {Array} questions - Layout.expandQuestions(exam)
   * @returns {Promise<Object<number,string>>}
   */
  async function extractAnswerKey(images, questions, settings) {
    const content = [
      {
        type: "text",
        text: `下面是一份试卷的标准答案（可能是答案页、教师用卷或已作答的样卷）。试卷结构如下：\n${describeStructure(questions)}\n\n请找出每道题的标准答案：选择题只输出大写字母（多选题按字母顺序连写，如 ABD）；判断题输出 T 或 F；填空 / 计算题输出最终答案（分数写 a/b）；简答题输出参考答案要点。看不到的题输出空字符串。\n只输出 JSON：{"answers":{"1":"A","2":"T"}}`,
      },
      ...images.map((url) => ({ type: "image_url", image_url: { url } })),
    ];
    const res = await chat([{ role: "user", content }], { settings, timeoutMs: 180000 });
    const out = {};
    Object.entries(res.answers || {}).forEach(([k, v]) => {
      const no = parseInt(String(k).replace(/\D/g, ""), 10);
      if (no) out[no] = String(v ?? "").trim();
    });
    return out;
  }

  /**
   * 整页模式：没有答题卡时，把整页作答交给大模型识别
   * 选择 / 判断 / 填空 / 计算只识别学生答案，对错仍由规则判定；简答题给参考分
   */
  async function recognizeWholePage(images, questions, settings) {
    const essays = questions.filter((q) => q.type === "essay");
    let essayInfo = "";
    if (essays.length) {
      essayInfo =
        "\n\n简答题评分依据：\n" +
        essays.map((q) => `第${q.no}题（满分 ${q.score} 分）参考答案：${q.answer || "（未提供）"}${q.rubric ? "；评分要点：" + q.rubric : ""}`).join("\n");
    }
    const content = [
      {
        type: "text",
        text: `下面是一名学生的作答试卷照片。试卷结构如下：\n${describeStructure(questions)}${essayInfo}

请识别：
1. 学生姓名 name、学号 studentId（没有则填 ""）。
2. 每道题学生写下 / 选择的答案：选择题输出大写字母（多选连写）；判断题输出 T 或 F；填空题转写原文；计算题只提取最终结果；不要判断对错，不要纠正，没作答填 ""。
3. 简答题额外给出 score（不超过满分，步长 0.5）和 reason；其他题 score 填 null。
4. confidence 为 0~1，表示你对识别准确的把握。
只输出 JSON：{"name":"","studentId":"","answers":{"1":{"text":"A","confidence":0.95,"score":null,"reason":""}}}`,
      },
      ...images.map((url) => ({ type: "image_url", image_url: { url } })),
    ];
    const res = await chat([{ role: "system", content: SYSTEM_RECOGNIZE }, { role: "user", content }], { settings, timeoutMs: 180000 });
    const answers = {};
    Object.entries(res.answers || {}).forEach(([k, v]) => {
      const no = parseInt(String(k).replace(/\D/g, ""), 10);
      if (!no) return;
      answers[no] = normalizeItem(typeof v === "object" && v ? v : { text: v, confidence: 0.6 });
    });
    return { name: String(res.name || "").trim(), studentId: String(res.studentId || "").trim(), answers };
  }

  async function testConnection(settings) {
    const t0 = Date.now();
    const txt = await chat([{ role: "user", content: "请只回复两个字：正常" }], { settings, json: false, timeoutMs: 30000 });
    return { reply: String(txt).slice(0, 50), ms: Date.now() - t0 };
  }

  window.LLM = { PRESETS, isConfigured, chat, recognizeHandwriting, judgeEquivalent, extractAnswerKey, recognizeWholePage, testConnection, parseJson };
})();
