/**
 * llm.js - 多模态大模型客户端（OpenAI 兼容接口）
 * 可接通义千问 VL、智谱 GLM-4V、豆包视觉、Gemini（OpenAI 兼容端点）、OpenAI 等。
 *
 * 能力：
 *   1. parseBlankExam：自动扫描空白试卷 → 识别标题、题型结构、题干、参考答案与问答题评分细则
 *   2. recognizeHandwriting / recognizeWholePage：识别学生手写内容并对问答题按采分点评分（带逐条明细）
 *   3. extractAnswerKey：拍照提取标准答案页
 *   4. runCommand：AI 阅卷指令对话框（支持自然语言改评分口径、改细则、单题改分、重批、学情分析）
 *
 * 客观性原则：
 *   - 填空 / 计算题只让模型“转写”手写内容，不把标准答案发给模型，对错由 grader.js 的规则判定。
 *   - 问答题结合原题题干、参考答案、采分点细则与老师指令打分，并强制老师复核。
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

  const TYPE_LABEL = { single: "单选题", multi: "多选题", tf: "判断题", fill: "填空题", calc: "计算题", essay: "问答题", name: "姓名" };
  const VALID_TYPES = new Set(["single", "multi", "tf", "fill", "calc", "essay"]);

  function cleanBaseUrl(raw) {
    return String(raw || "")
      .trim()
      .replace(/\/+$/, "")
      .replace(/\/chat\/completions$/i, "");
  }

  function cleanApiKey(raw) {
    return String(raw || "")
      .trim()
      .replace(/^Bearer\s+/i, "");
  }

  function isConfigured(settings = Store.getSettings()) {
    if (settings.llmUseProxy) return true;
    return !!(cleanBaseUrl(settings.llmBaseUrl) && String(settings.llmModel || "").trim() && cleanApiKey(settings.llmApiKey));
  }

  function friendlyHttpError(status, txt) {
    const snippet = String(txt || "").slice(0, 260);
    if (status === 401) return `认证失败 (401)：请检查 API Key 是否填对、是否过期或余额不足。详情：${snippet}`;
    if (status === 403) return `无权限访问 (403)：该 Key 可能未开通此模型或账号受限。详情：${snippet}`;
    if (status === 404) return `地址或模型不存在 (404)：请检查“接口地址”和“视觉模型名称”是否正确。详情：${snippet}`;
    if (status === 429) return `请求过多或额度已用尽 (429)：请检查账号余额/限速。详情：${snippet}`;
    return `大模型接口返回 ${status}：${snippet}`;
  }

  async function chat(messages, { settings = Store.getSettings(), timeoutMs = 120000, json = true } = {}) {
    if (!isConfigured(settings)) throw new Error("还没有配置完整的大模型接口，请到“设置”填写接口地址、模型名称和 API Key");
    const base = cleanBaseUrl(settings.llmBaseUrl);
    const key = cleanApiKey(settings.llmApiKey);
    const model = String(settings.llmModel || "").trim();
    if (model.includes("填写推理接入点")) {
      throw new Error("豆包模型需要先在火山方舟控制台创建推理接入点，并把“视觉模型名称”改成你的接入点 ID（ep-...）");
    }

    const isNative = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
    const canFallbackProxy = !isNative && /^https?:$/.test(location.protocol) && !settings.llmUseProxy;
    let useProxy = !!settings.llmUseProxy;

    const buildReq = (proxyMode) => {
      const url = proxyMode ? "api/llm/chat/completions" : base + "/chat/completions";
      const headers = { "Content-Type": "application/json" };
      if (key) headers.Authorization = "Bearer " + key;
      if (proxyMode && base) headers["X-Target-Base-Url"] = base;
      const body = { model: model || undefined, messages, temperature: 0 };
      return { url, headers, body };
    };

    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      const { url, headers, body } = buildReq(useProxy);
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: ctrl.signal });
        clearTimeout(timer);
        if (!res.ok) {
          const txt = await res.text().catch(() => "");
          const err = new Error(friendlyHttpError(res.status, txt));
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
        if (e instanceof TypeError && !useProxy && canFallbackProxy) {
          // 浏览器直连遇到 CORS 跨域或网络阻断时，自动回退同源本地代理转发
          useProxy = true;
          continue;
        }
        if (e.name === "AbortError") lastErr = new Error("大模型请求超时，请检查网络或代理连接");
        else if (e instanceof TypeError) lastErr = new Error("无法连接大模型接口（网络不通、浏览器跨域拦截，或未通过 node server.js 启动本地代理）");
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
      return JSON.parse(body.replace(/\\(?!["\\/bfnrtu])/g, "\\\\"));
    }
  }

  const SYSTEM_RECOGNIZE = `你是一名严谨、客观的阅卷老师，负责识别学生答卷上的手写内容并对问答题按采分点评分。
规则：
1. 【姓名】条目：只转写姓名文字。
2. 【填空题】【计算题】条目：只做“转写”，不要判断对错、不要纠正错别字、不要补全学生没写的内容。
   - 填空题：转写学生写下的答案原文。
   - 计算题：只提取学生写出的最终结果（有“答：”、画框或写在最后的结果为准），不要自己计算。
   - 数学写法统一为纯文本：分数写 a/b，乘方写 x^2，根号写 sqrt(2)，π 写 π。
   - 被划掉、涂改作废的内容不算。没有作答时 text 填 ""。
3. 【问答题】条目：
   - 先完整、忠实地转写学生手写作答内容到 text（未作答填 ""）；
   - 再结合原题题干、参考答案、评分采分点以及老师自定义指令逐条评分；
   - score 不得超过满分，最小步长 0.5 分；不得把模糊无法辨认或学生未写出的内容当作正确；
   - 与参考答案意思等价且逻辑成立的表述可以给分；
   - breakdown 给出逐条采分点得分明细数组：[{"criterion":"采分点","hit":true,"score":4,"max":5,"evidence":"学生作答依据"}]，各项 score 之和应等于总 score；
   - reason 用一两句话总结得分点、扣分原因与改进建议。
4. confidence 为 0~1 的小数，表示你对“认字”是否准确的把握；字迹潦草看不清时要给低分。
5. 只输出一个合法 JSON 对象，不要输出任何额外文字或 Markdown 代码块，格式：
{"items":[{"id":"条目ID","text":"转写内容","confidence":0.95,"score":null,"reason":"","breakdown":[]}]}
（非问答题的 score 填 null，breakdown 填 []）`;

  function normalizeBreakdown(arr) {
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((x) => x && typeof x === "object")
      .map((x) => ({
        criterion: String(x.criterion || x.point || "").trim(),
        hit: x.hit !== undefined ? !!x.hit : (Number(x.score) || 0) > 0,
        score: Number(x.score) || 0,
        max: Number(x.max) || 0,
        evidence: String(x.evidence || "").trim(),
      }))
      .filter((x) => x.criterion);
  }

  function normalizeItem(r) {
    let conf = Number(r.confidence);
    if (!isFinite(conf)) conf = 0.5;
    if (conf > 1) conf = conf / 100;
    const score = r.score === null || r.score === undefined || r.score === "" ? null : Number(r.score);
    return {
      text: String(r.text ?? "").trim(),
      confidence: conf,
      score: isFinite(score) ? score : null,
      reason: String(r.reason ?? "").trim(),
      breakdown: normalizeBreakdown(r.breakdown),
    };
  }

  function normalizeExamBlueprint(res, fallbackTitle = "上传导入试卷") {
    const rawQs = Array.isArray(res.questions) ? res.questions : [];
    if (!rawQs.length) throw new Error("未能在上传的文件中识别出题目与答案，请检查文件内容后重试");

    const sections = [];
    const questionTexts = {};
    const answers = {};
    const rubrics = {};

    rawQs.forEach((q, idx) => {
      const no = idx + 1;
      const type = VALID_TYPES.has(q.type) ? q.type : "essay";
      const info = Layout.TYPE_INFO[type];
      const options = type === "tf" ? 2 : type === "single" || type === "multi" ? Math.max(2, Math.min(5, parseInt(q.options, 10) || 4)) : 0;
      const score = Number(q.score) > 0 ? Number(q.score) : type === "essay" || type === "calc" ? 10 : 3;

      const last = sections[sections.length - 1];
      if (last && last.type === type && last.score === score && (last.options || 0) === options) {
        last.count += 1;
      } else {
        sections.push({
          type,
          count: 1,
          score,
          ...(type === "single" || type === "multi" || type === "tf" ? { options } : { boxHeight: info.defaultBox }),
        });
      }
      if (q.questionText) questionTexts[no] = String(q.questionText).trim();
      if (q.answer !== undefined && q.answer !== null) answers[no] = String(q.answer).trim();
      if (q.rubric) rubrics[no] = String(q.rubric).trim();
    });

    return {
      title: String(res.title || fallbackTitle).trim(),
      count: rawQs.length,
      sections,
      questionTexts,
      answers,
      rubrics,
    };
  }

  /**
   * 1. 自动扫描空白试卷：识别标题、题型结构、每题题干、参考答案与问答题评分细则
   * @param {string[]} images - 空白试卷照片 dataURL 列表（支持多页）
   * @param {string} instruction - 老师补充说明（如分值或筛选要求）
   */
  async function parseBlankExam(images, instruction = "", settings) {
    const extra = instruction ? `\n老师补充要求：${instruction}` : "";
    const content = [
      {
        type: "text",
        text: `下面是一份【空白试卷】的照片（共 ${images.length} 页）。请你完整识别整份试卷的结构与所有题目，并生成可直接用于阅卷的标准结构。${extra}

要求：
1. 识别试卷标题 title（没有则根据学科/内容起一个简短标题）。
2. 按卷面题号顺序列出每一道小题 questions（大题含多个小题时，按小题拆开并连续编号 1, 2, 3...）：
   - type 只能是以下 6 种之一：
     * single（单选题）
     * multi（多选题）
     * tf（判断题）
     * fill（填空题）
     * calc（数学/理科只判最终结果的计算题）
     * essay（简答/问答/论述/材料分析/证明等主观题）
   - options：选择题的选项个数（通常为 4），非选择题填 0。
   - score：卷面标注的该题分值；若卷面未标分值，给出合理默认分（如单选 3、多选 4、判断 2、填空 3、计算 10、问答 10）。
   - questionText：该题题干的简洁完整文字（问答题/简答题务必提取清楚，方便后续判卷参考）。
   - answer：你解答出的参考答案（单选写大写字母如 A；多选连写如 AC；判断写 T 或 F；填空/计算写最终结果；问答题写标准答案要点）。
   - rubric：仅问答题（essay）填写清晰的采分点与分值分配（例如“要点1：能量转化（5分）；要点2：释放氧气（5分）”），其他题型填 ""。
3. 只输出一个合法 JSON 对象，格式：
{"title":"试卷名称","questions":[{"no":1,"type":"single","options":4,"score":3,"questionText":"题干","answer":"A","rubric":""}]}`,
      },
      ...images.map((url) => ({ type: "image_url", image_url: { url } })),
    ];

    const res = await chat([{ role: "user", content }], { settings, timeoutMs: 180000 });
    return normalizeExamBlueprint(res, "扫描导入试卷");
  }

  /**
   * 1B. 根据上传的标准答案文件（+ 可选空白试卷文件）直接构建完整评分标准与试卷结构
   */
  async function parseAnswerDocument({ answerTexts = [], answerImages = [], blankTexts = [], blankImages = [], titleHint = "", instruction = "", settings }) {
    const parts = [];
    let prompt = `老师通过【试卷文件上传通道】上传了标准答案资料（可能同时附带空白试卷）。请你严格以老师提供的标准答案为准，整理出可直接用于自动评分的结构化试卷与评分标准。`;
    if (titleHint) prompt += `\n参考文件名/标题：${titleHint}`;
    if (instruction) prompt += `\n老师补充评分要求：${instruction}`;
    prompt += `

要求：
1. 识别试卷标题 title（若未写明，根据文件名或内容概括）。
2. 按题号顺序列出每一道小题 questions（连续编号 1, 2, 3...）：
   - type 只能是 single（单选）、multi（多选）、tf（判断）、fill（填空）、calc（计算）、essay（问答/简答/论述/证明）。
   - options：选择题填选项数（默认 4），判断题填 2，其他填 0。
   - score：按文件中标注的分值；若未标注给出合理分值（单选3、多选4、判断2、填空3、计算10、问答10）。
   - questionText：若资料中含原题题干请提取，没有则填 ""。
   - answer：严格使用老师上传的【标准答案】（单选写大写字母如 A；多选连写如 AC；判断写 T 或 F；填空/计算写标准结果，多个等价答案用 | 分隔；问答题写完整标准答案要点）。严禁擅自篡改老师的标准答案！
   - rubric：问答题（essay）按标准答案拆出清晰的采分点与各点分值（例如“要点1：xxx（5分）；要点2：xxx（5分）”）；其他题型填 ""。
3. 只输出一个合法 JSON 对象，不要输出 Markdown 代码块，格式：
{"title":"试卷名称","questions":[{"no":1,"type":"single","options":4,"score":3,"questionText":"","answer":"A","rubric":""}]}`;

    parts.push({ type: "text", text: prompt });
    if (blankTexts.length) {
      parts.push({ type: "text", text: `【空白试卷文本】\n${blankTexts.join("\n\n").slice(0, 20000)}` });
    }
    if (blankImages.length) {
      parts.push({ type: "text", text: `【空白试卷图片（共 ${blankImages.length} 页）】` });
      blankImages.forEach((url) => parts.push({ type: "image_url", image_url: { url } }));
    }
    if (answerTexts.length) {
      parts.push({ type: "text", text: `【老师上传的标准答案文本（权威依据）】\n${answerTexts.join("\n\n").slice(0, 24000)}` });
    }
    if (answerImages.length) {
      parts.push({ type: "text", text: `【老师上传的标准答案图片（共 ${answerImages.length} 页，权威依据）】` });
      answerImages.forEach((url) => parts.push({ type: "image_url", image_url: { url } }));
    }

    const res = await chat([{ role: "user", content: parts }], { settings, timeoutMs: 180000 });
    return normalizeExamBlueprint(res, titleHint || "文件导入试卷");
  }

  /**
   * 2. 识别一批手写作答框（答题卡模式）
   */
  async function recognizeHandwriting(items, settings, customPrompt = "") {
    const out = {};
    const CHUNK = 6;
    const extraPrompt = customPrompt ? `\n【老师特别阅卷指令（必须遵守）】\n${customPrompt}` : "";
    for (let i = 0; i < items.length; i += CHUNK) {
      const part = items.slice(i, i + CHUNK);
      const content = [{ type: "text", text: `下面共 ${part.length} 个作答框，请逐个识别并按要求输出 JSON。${extraPrompt}` }];
      part.forEach((it) => {
        let desc = `【条目ID：${it.id}】`;
        if (it.type === "name") desc += "姓名栏";
        else desc += `第 ${it.no} 题（${TYPE_LABEL[it.type]}）`;
        if (it.type === "essay") {
          desc += `，满分 ${it.score} 分。`;
          if (it.questionText) desc += `\n原题题干：${it.questionText}`;
          desc += `\n参考答案：${it.key || "（未提供，请结合题干客观作答评分）"}`;
          if (it.rubric) desc += `\n评分采分点：${it.rubric}`;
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

  /**
   * 语义等价判断（仅在试卷开启“填空题允许语义等价”时使用，只发送文字）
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
        let t = `第${q.no}题：${TYPE_LABEL[q.type]}（${q.score}分）`;
        if (q.type === "single" || q.type === "multi") t += `，选项 ${Layout.optionLabels(q).join("/")}`;
        if (q.type === "tf") t += "，答案用 T 表示对，F 表示错";
        if (q.questionText) t += `，题干：${q.questionText.slice(0, 120)}`;
        return t;
      })
      .join("\n");
  }

  /**
   * 从标准答案页照片中提取答案
   */
  async function extractAnswerKey(images, questions, settings) {
    const content = [
      {
        type: "text",
        text: `下面是一份试卷的标准答案（可能是答案页、教师用卷或已作答的样卷）。试卷结构如下：\n${describeStructure(questions)}\n\n请找出每道题的标准答案：选择题只输出大写字母（多选题按字母顺序连写，如 ABD）；判断题输出 T 或 F；填空 / 计算题输出最终答案（分数写 a/b）；问答题输出参考答案要点。看不到的题输出空字符串。\n只输出 JSON：{"answers":{"1":"A","2":"T"}}`,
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
   * 3. 整页 / 文件模式：直接拍普通试卷（支持多页图片）或上传电子答卷文本（.docx/.txt），交给大模型识别与评分
   */
  async function recognizeWholePage(images, questions, settings, customPrompt = "", studentText = "") {
    const essays = questions.filter((q) => q.type === "essay");
    let essayInfo = "";
    if (essays.length) {
      essayInfo =
        "\n\n问答题评分依据：\n" +
        essays
          .map(
            (q) =>
              `第${q.no}题（满分 ${q.score} 分）${q.questionText ? "\n  原题题干：" + q.questionText : ""}\n  参考答案：${q.answer || "（未提供，请结合题干评分）"}${q.rubric ? "\n  评分采分点：" + q.rubric : ""}`,
          )
          .join("\n");
    }
    const extraPrompt = customPrompt ? `\n\n【老师特别阅卷指令（必须遵守）】\n${customPrompt}` : "";
    const pageNote =
      images.length === 2
        ? "（共 2 页：第 1 张为试卷正面，第 2 张为试卷背面/反面，均为同一名学生的完整答卷，请通读正反两面汇总全部题目答案，切勿遗漏背面题目）"
        : images.length > 2
          ? `（共 ${images.length} 页，按顺序均为同一名学生的完整正反面答卷，请通读全部页面汇总每道题答案，切勿遗漏任何一页）`
          : "";
    const sourceDesc = studentText
      ? `下面是一名学生的电子答卷内容：\n【学生答卷文本开始】\n${studentText.slice(0, 24000)}\n【学生答卷文本结束】`
      : `下面是一名学生的作答试卷照片${pageNote}。`;
    const content = [
      {
        type: "text",
        text: `${sourceDesc}\n试卷结构如下：\n${describeStructure(questions)}${essayInfo}${extraPrompt}

请识别：
1. 学生姓名 name、学号 studentId（没有则填 ""）。
2. 每道题学生作答/勾选的答案：选择题输出大写字母（多选连写）；判断题输出 T 或 F；填空题转写原文；计算题只提取最终结果；不要判断对错，不要纠正，没作答填 ""。
3. 问答题（essay）必须完整提取学生作答内容到 text，并给出 score（不超过满分，步长 0.5）、reason、以及逐条采分点 breakdown；其他题 score 填 null、breakdown 填 []。
4. confidence 为 0~1，表示你对识别准确的把握。
只输出 JSON：{"name":"","studentId":"","answers":{"1":{"text":"A","confidence":0.95,"score":null,"reason":"","breakdown":[]}}}`,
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

  /**
   * 4. AI 阅卷指令对话框：理解老师自然语言指令，返回回复与可执行动作
   */
  async function runCommand({ instruction, exam, sub = null, subs = [], history = [], images = [], settings }) {
    const questions = Layout.expandQuestions(exam);
    const qLines = questions
      .map((q) => {
        let s = `第${q.no}题(${TYPE_LABEL[q.type]}, ${q.score}分)`;
        if (q.questionText) s += ` 题干:${q.questionText.slice(0, 80)}`;
        if (q.answer) s += ` 答案:${String(q.answer).slice(0, 80)}`;
        if (q.rubric) s += ` 细则:${q.rubric.slice(0, 80)}`;
        return s;
      })
      .join("\n");

    let ctx = `【当前试卷】${exam.title}（${exam.mode === "free" ? "整页模式" : "答题卡模式"}，共 ${questions.length} 题，满分 ${Grader.fullMarks(questions)} 分）\n`;
    ctx += `【当前全局阅卷指令】${exam.customPrompt || "（无）"}\n【题目清单】\n${qLines}\n`;

    if (sub) {
      const sLines = questions
        .map((q) => {
          const r = sub.results?.[q.no];
          return `第${q.no}题: 学生作答="${r?.answer || "未答"}" | 当前得分=${r?.score ?? 0}/${q.score}${r?.reason ? " | 评语=" + r.reason : ""}`;
        })
        .join("\n");
      ctx += `\n【当前正在复核的学生答卷】姓名=${sub.name || "未命名"} 学号=${sub.studentId || "无"} 总分=${sub.total ?? 0}/${sub.full ?? 0}\n${sLines}\n`;
    } else if (subs.length) {
      const st = Exporter.computeStats(exam, subs);
      const topWrong = [...st.perQuestion]
        .sort((a, b) => a.scoreRate - b.scoreRate)
        .slice(0, 6)
        .map((p) => `第${p.q.no}题(${TYPE_LABEL[p.q.type]}) 得分率${p.scoreRate}% 均分${p.avgScore}/${p.q.score}`)
        .join("；");
      ctx += `\n【全班概览】已收 ${st.totalSubs} 份，有效 ${st.validCount} 份，均分 ${st.avg}，最高 ${st.max}，最低 ${st.min}。低分题：${topWrong}\n`;
    }

    const system = `你是「阿昕酱拍卷通」的 AI 阅卷指令助手。老师会通过自然语言向你下达阅卷指令、调整评分口径、修改某题细则、重新判分或询问班级学情。
你必须只输出一个合法 JSON 对象，格式如下：
{
  "reply": "用简洁、专业的简体中文直接回答老师，并说明执行了什么操作",
  "actions": []
}

支持的 actions 动作（按需返回 0 个或多个，不要臆造未要求的修改）：
1. 更新整份试卷的全局评分指令（后续批改和重批都会遵守）：
   {"type":"update_prompt","prompt":"完整的新全局评分指令（如有旧指令且老师是追加，请合并保留）"}
2. 更新某道题的评分细则或参考答案：
   {"type":"update_rubric","no":12,"rubric":"新的采分点细则","answer":"可选：若老师要改参考答案才填，否则省略"}
3. 直接修改当前正在复核的学生某道题得分（仅当上下文提供了“当前正在复核的学生答卷”且老师明确要求改分/重算该题分值时使用，分数不能超过该题满分）：
   {"type":"set_score","no":12,"score":8,"reason":"调整依据"}
4. 立即用大模型按最新指令重新批改当前学生的答卷：
   {"type":"regrade_current"}
5. 立即用大模型按最新指令重新批改本试卷全部答卷：
   {"type":"regrade_all"}

如果老师只是提问、总结、分析或要评语，actions 返回空数组 []，把内容写在 reply 里。只输出 JSON，不要输出 Markdown 代码块。`;

    const messages = [{ role: "system", content: system }];
    history.slice(-6).forEach((h) => messages.push({ role: h.role === "assistant" ? "assistant" : "user", content: h.text }));
    const userContent = [{ type: "text", text: `${ctx}\n【老师指令】\n${instruction}` }];
    images.forEach((url) => userContent.push({ type: "image_url", image_url: { url } }));
    messages.push({ role: "user", content: userContent });

    const res = await chat(messages, { settings, timeoutMs: 120000 });
    return {
      reply: String(res.reply || "已收到指令。").trim(),
      actions: Array.isArray(res.actions) ? res.actions : [],
    };
  }

  async function testConnection(settings) {
    const t0 = Date.now();
    const txt = await chat([{ role: "user", content: "请只回复两个字：正常" }], { settings, json: false, timeoutMs: 30000 });
    return { reply: String(txt).slice(0, 50), ms: Date.now() - t0 };
  }

  window.LLM = {
    PRESETS,
    isConfigured,
    chat,
    parseBlankExam,
    parseAnswerDocument,
    recognizeHandwriting,
    judgeEquivalent,
    extractAnswerKey,
    recognizeWholePage,
    runCommand,
    testConnection,
    parseJson,
  };
})();
