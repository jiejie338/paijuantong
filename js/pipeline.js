/**
 * pipeline.js - 批量批改流水线
 * 照片入库 → 本地识别（OpenCV，逐张串行）→ 大模型识别手写（并发）→ 规则判分 → 待复核 / 完成
 * 每一步的结果都写回 IndexedDB，关掉页面再打开可以继续。
 */

(function () {
  const localQueue = [];
  const llmQueue = [];
  let localRunning = false;
  let llmRunning = 0;
  const examCache = new Map();
  const REVIEW_CONFIDENCE = 0.75;

  function emit(sub) {
    document.dispatchEvent(new CustomEvent("subupdate", { detail: { examId: sub.examId, subId: sub.id, status: sub.status } }));
  }

  async function getExamCached(id) {
    const exam = await Store.getExam(id);
    examCache.set(id, exam);
    return exam;
  }

  function parseRoster(text) {
    const map = {};
    String(text || "")
      .split(/\r?\n/)
      .forEach((line) => {
        const m = line.trim().match(/^(\S+)[\s,，\t]+(.+)$/);
        if (m) map[m[1].trim()] = m[2].trim();
      });
    return map;
  }

  async function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }

  async function shrinkBlob(blob, maxSide, quality = 0.85) {
    const c = await OMR.toCanvas(blob, maxSide);
    return OMR.canvasToBlob(c, "image/jpeg", quality);
  }

  // ---------------- 入口 ----------------

  /** 新增一批照片（拍照或相册导入） */
  async function addPhotos(examId, blobs) {
    return addSubmissions(
      examId,
      blobs.map((b) => ({ fileName: b.name ? b.name.replace(/\.[^.]+$/, "") : "", blobs: [b] })),
    );
  }

  /**
   * 新增一批通用答卷（支持多页图片/PDF 渲染页，也支持 .docx / .txt 电子答卷）
   * @param {string} examId
   * @param {Array<{fileName?:string, blobs?:Blob[], text?:string}>} items
   */
  async function addSubmissions(examId, items) {
    const subs = [];
    for (const item of items) {
      const pageIds = [];
      if (item.blobs && item.blobs.length) {
        for (const blob of item.blobs) {
          const small = await shrinkBlob(blob, 2600, 0.88);
          pageIds.push(await Store.putImage(small));
        }
      }
      const sub = await Store.saveSubmission({
        examId,
        photoId: pageIds[0] || null,
        pageIds,
        studentText: item.text || "",
        sourceFileName: item.fileName || "",
        status: "queued",
        results: {},
        crops: {},
      });
      subs.push(sub);
      localQueue.push(sub.id);
      emit(sub);
    }
    pumpLocal();
    return subs;
  }

  /** 给已有答卷追加反面/续页图片，并立即重新用 AI 合并正反面评分 */
  async function appendPages(subId, blobs) {
    const sub = await Store.getSubmission(subId);
    if (!sub) return null;
    const ids = sub.pageIds && sub.pageIds.length ? [...sub.pageIds] : sub.photoId ? [sub.photoId] : [];
    for (const b of blobs) {
      const small = await shrinkBlob(b, 2600, 0.88);
      ids.push(await Store.putImage(small));
    }
    sub.pageIds = ids;
    if (!sub.photoId && ids[0]) sub.photoId = ids[0];
    sub.warpedId = null;
    sub.status = "llm";
    sub.error = "";
    sub.reviewed = false;
    await Store.saveSubmission(sub);
    emit(sub);
    if (!llmQueue.includes(sub.id)) llmQueue.push(sub.id);
    pumpLlm();
    return sub;
  }

  /** 恢复上次未完成的任务 */
  async function resume(examId) {
    const subs = await Store.getSubmissions(examId);
    subs.forEach((s) => {
      if ((s.status === "queued" || s.status === "processing") && !localQueue.includes(s.id)) localQueue.push(s.id);
      if (s.status === "llm" && !llmQueue.includes(s.id)) llmQueue.push(s.id);
    });
    pumpLocal();
    pumpLlm();
  }

  /** 重新处理某一份（例如识别失败后重试） */
  async function retry(subId) {
    const sub = await Store.getSubmission(subId);
    if (!sub) return;
    sub.status = "queued";
    sub.error = "";
    await Store.saveSubmission(sub);
    emit(sub);
    localQueue.push(sub.id);
    pumpLocal();
  }

  /** 只重跑大模型识别 */
  async function retryLlm(subId) {
    const sub = await Store.getSubmission(subId);
    if (!sub) return;
    sub.status = "llm";
    sub.error = "";
    sub.reviewed = false;
    // 清除手动覆盖分，以便按新指令重新评分
    Object.values(sub.results || {}).forEach((r) => {
      if (r && r.source === "llm") r.manualScore = undefined;
    });
    await Store.saveSubmission(sub);
    emit(sub);
    if (!llmQueue.includes(sub.id)) llmQueue.push(sub.id);
    pumpLlm();
  }

  /** 批量重跑整场考试的全部答卷 AI 识别/评分 */
  async function retryAllLlm(examId) {
    const subs = await Store.getSubmissions(examId);
    let count = 0;
    for (const sub of subs) {
      if (sub.status === "error" && !sub.photoId && !sub.studentText) continue;
      await retryLlm(sub.id);
      count++;
    }
    return count;
  }

  function queueStats() {
    return { local: localQueue.length + (localRunning ? 1 : 0), llm: llmQueue.length + llmRunning };
  }

  // ---------------- 本地识别 ----------------

  async function pumpLocal() {
    if (localRunning) return;
    localRunning = true;
    try {
      while (localQueue.length) {
        const id = localQueue.shift();
        const sub = await Store.getSubmission(id);
        if (!sub) continue;
        try {
          sub.status = "processing";
          emit(sub);
          await runLocal(sub);
        } catch (e) {
          console.error(e);
          sub.status = "error";
          sub.error = e.message || String(e);
          await Store.saveSubmission(sub);
          emit(sub);
        }
        await new Promise((r) => setTimeout(r, 30)); // 让出主线程，保持界面流畅
      }
    } finally {
      localRunning = false;
    }
  }

  async function runLocal(sub) {
    const exam = await getExamCached(sub.examId);
    if (!exam) throw new Error("试卷已被删除");
    const settings = Store.getSettings();
    const questions = Layout.expandQuestions(exam);

    if (exam.mode === "free" || sub.studentText || (sub.pageIds && sub.pageIds.length > 1)) {
      // 整页 / 文件模式：全部交给大模型
      sub.results = {};
      questions.forEach((q) => (sub.results[q.no] = { answer: "", status: "pending", source: "llm" }));
      sub.status = LLM.isConfigured(settings) ? "llm" : "review";
      if (sub.status === "review") sub.error = "文件/整页模式需要先在设置里配置大模型";
      regrade(exam, sub);
      await Store.saveSubmission(sub);
      emit(sub);
      if (sub.status === "llm") {
        llmQueue.push(sub.id);
        pumpLlm();
      }
      return;
    }

    await OMR.loadCv();
    const layout = Layout.computeLayout(exam);
    const photo = await Store.getImage(sub.photoId);
    const canvas = await OMR.toCanvas(photo, 2600);
    const r = OMR.processSheet(canvas, layout, settings);

    // 保存矫正图与手写区裁切
    if (sub.warpedId) await Store.deleteImage(sub.warpedId);
    sub.warpedId = await Store.putImage(await OMR.canvasToBlob(r.warpedCanvas, "image/jpeg", 0.85));
    for (const old of Object.values(sub.crops || {})) await Store.deleteImage(old);
    sub.crops = {};
    for (const [key, c] of Object.entries(r.crops)) {
      sub.crops[key] = await Store.putImage(await OMR.canvasToBlob(c, "image/jpeg", 0.9));
    }

    // 学号 & 姓名
    sub.studentId = r.studentId;
    sub.idStatus = r.idStatus;
    const roster = parseRoster(exam.roster);
    if (r.studentId && roster[r.studentId]) {
      sub.name = roster[r.studentId];
      sub.nameSource = "roster";
    }

    // 客观题
    sub.results = {};
    questions.forEach((q) => {
      if (Layout.TYPE_INFO[q.type].objective) {
        const o = r.objective[q.no] || { answer: "", status: "blank" };
        sub.results[q.no] = { answer: o.answer, status: o.status, source: "omr", fills: o.fills };
      } else {
        sub.results[q.no] = { answer: "", status: "pending", source: "llm" };
      }
    });

    const hasHandwriting = questions.some((q) => !Layout.TYPE_INFO[q.type].objective);
    const needNameByLlm = !sub.name;
    if ((hasHandwriting || needNameByLlm) && LLM.isConfigured(settings)) {
      sub.status = "llm";
    } else {
      if (hasHandwriting) sub.note = "未配置大模型，手写题请人工判分";
      sub.status = "review";
    }
    regrade(exam, sub);
    await Store.saveSubmission(sub);
    emit(sub);
    if (sub.status === "llm") {
      llmQueue.push(sub.id);
      pumpLlm();
    }
  }

  // ---------------- 大模型识别 ----------------

  function pumpLlm() {
    const settings = Store.getSettings();
    const max = Math.max(1, Math.min(6, parseInt(settings.llmConcurrency, 10) || 2));
    while (llmRunning < max && llmQueue.length) {
      const id = llmQueue.shift();
      llmRunning++;
      runLlm(id)
        .catch((e) => console.error(e))
        .finally(() => {
          llmRunning--;
          pumpLlm();
        });
    }
  }

  async function runLlm(id) {
    const sub = await Store.getSubmission(id);
    if (!sub) return;
    const exam = await getExamCached(sub.examId);
    const settings = Store.getSettings();
    const questions = Layout.expandQuestions(exam);
    try {
      if (exam.mode === "free" || sub.studentText || (sub.pageIds && sub.pageIds.length > 1)) {
        await runFreePage(exam, sub, questions, settings);
      } else {
        await runHandwriting(exam, sub, questions, settings);
      }
      sub.error = "";
    } catch (e) {
      sub.error = "大模型识别失败：" + (e.message || e);
      Object.values(sub.results).forEach((r) => {
        if (r.status === "pending") r.status = "error";
      });
    }
    sub.status = "review"; // 由 regrade 决定是否可以直接完成
    regrade(exam, sub);
    await Store.saveSubmission(sub);
    emit(sub);
  }

  async function runHandwriting(exam, sub, questions, settings) {
    const items = [];
    if (!sub.name && sub.crops.name) {
      items.push({ id: "name", type: "name", image: await blobToDataUrl(await Store.getImage(sub.crops.name)) });
    }
    for (const q of questions) {
      if (Layout.TYPE_INFO[q.type].objective) continue;
      const cropId = sub.crops[q.no];
      if (!cropId) continue;
      items.push({
        id: "q" + q.no,
        no: q.no,
        type: q.type,
        image: await blobToDataUrl(await Store.getImage(cropId)),
        questionText: q.type === "essay" ? q.questionText : undefined,
        key: q.type === "essay" ? String(q.answer || "") : undefined,
        rubric: q.type === "essay" ? q.rubric : undefined,
        score: q.score,
      });
    }
    if (!items.length) return;
    const rec = await LLM.recognizeHandwriting(items, settings, exam.customPrompt || "");

    if (rec.name && !sub.name) {
      sub.name = rec.name.text;
      sub.nameSource = "llm";
      sub.nameConfidence = rec.name.confidence;
    }
    for (const q of questions) {
      if (Layout.TYPE_INFO[q.type].objective) continue;
      const r = rec["q" + q.no];
      const res = sub.results[q.no];
      if (!r) {
        res.status = "error";
        continue;
      }
      res.answer = r.text;
      res.confidence = r.confidence;
      res.status = r.text ? "ok" : "blank";
      if (q.type === "essay") {
        res.llmScore = r.score;
        res.reason = r.reason;
        res.breakdown = r.breakdown || [];
      }
    }
    await semanticPass(exam, sub, questions, settings);
  }

  /** 可选：填空 / 计算严格比对不一致时，让模型判断是否语义等价（只发文字） */
  async function semanticPass(exam, sub, questions, settings) {
    if (!exam.options?.semanticFill) return;
    const pairs = [];
    questions.forEach((q) => {
      if (q.type !== "fill" && q.type !== "calc") return;
      const res = sub.results[q.no];
      if (!res.answer || !q.answer) return;
      if (Grader.matchText(res.answer, q.answer).correct) return;
      pairs.push({ id: "q" + q.no, type: q.type, key: q.answer, student: res.answer });
    });
    if (!pairs.length) return;
    const j = await LLM.judgeEquivalent(pairs, settings);
    pairs.forEach((p) => {
      const res = sub.results[p.id.slice(1)];
      if (j[p.id]) {
        res.equivalent = j[p.id].equivalent;
        res.reason = j[p.id].reason;
      }
    });
  }

  async function runFreePage(exam, sub, questions, settings) {
    const urls = [];
    if (!sub.studentText) {
      const ids = sub.pageIds && sub.pageIds.length ? sub.pageIds : sub.photoId ? [sub.photoId] : [];
      for (const pid of ids) {
        const photo = await Store.getImage(pid);
        if (photo) urls.push(await blobToDataUrl(await shrinkBlob(photo, 2000, 0.85)));
      }
    }
    const rec = await LLM.recognizeWholePage(urls, questions, settings, exam.customPrompt || "", sub.studentText || "");
    if (rec.studentId) sub.studentId = rec.studentId;
    const roster = parseRoster(exam.roster);
    if (sub.studentId && roster[sub.studentId]) {
      sub.name = roster[sub.studentId];
      sub.nameSource = "roster";
    } else if (rec.name) {
      sub.name = rec.name;
      sub.nameSource = "llm";
    } else if (!sub.name && sub.sourceFileName) {
      sub.name = sub.sourceFileName;
      sub.nameSource = "file";
    }
    questions.forEach((q) => {
      const r = rec.answers[q.no];
      const res = (sub.results[q.no] = { source: "llm", answer: "", status: "error" });
      if (!r) return;
      let ans = r.text;
      if (q.type === "single" || q.type === "multi") ans = Grader.normChoice(ans);
      if (q.type === "tf") ans = Grader.normTF(ans);
      res.answer = ans;
      res.confidence = r.confidence;
      res.status = ans ? "ok" : "blank";
      if (q.type === "essay") {
        res.llmScore = r.score;
        res.reason = r.reason;
        res.breakdown = r.breakdown || [];
      }
    });
    await semanticPass(exam, sub, questions, settings);
  }

  // ---------------- 判分（可随时重算） ----------------

  /**
   * 根据学生答案 + 标准答案重新计算每题得分、总分和状态。
   * 老师修改了标准答案或学生答案后调用即可。
   */
  function regrade(exam, sub) {
    const questions = Layout.expandQuestions(exam);
    let needReview = false;
    questions.forEach((q) => {
      const r = sub.results[q.no] || (sub.results[q.no] = { answer: "", status: "pending" });
      r.max = q.score;
      r.partial = false;
      let review = false;
      if (r.status === "pending" || r.status === "error") {
        r.correct = null;
        r.score = 0;
        review = true;
      } else if (Layout.TYPE_INFO[q.type].objective) {
        const s = Grader.scoreObjective(q, r.answer, exam.options);
        r.correct = s.correct;
        r.partial = !!s.partial;
        r.score = s.score;
        if (r.status === "doubt") review = true;
        if (r.source === "llm" && (r.confidence ?? 1) < REVIEW_CONFIDENCE) review = true;
      } else if (q.type === "essay") {
        r.score = clamp(r.llmScore ?? 0, 0, q.score);
        r.correct = r.score >= q.score ? true : r.score > 0 ? null : false;
        r.partial = r.score > 0 && r.score < q.score;
        review = r.manualScore === undefined && r.status !== "blank";
      } else {
        // 填空 / 计算：规则判定
        const m = Grader.matchText(r.answer, q.answer);
        r.correct = m.correct || r.equivalent === true;
        r.score = r.correct ? q.score : 0;
        if ((r.confidence ?? 1) < REVIEW_CONFIDENCE && r.status !== "blank") review = true;
        if (r.equivalent === true && !m.correct) review = true; // 语义判定通过的也请老师看一眼
      }
      if (r.manualScore !== undefined && r.manualScore !== null && r.manualScore !== "") {
        r.score = clamp(Number(r.manualScore), 0, q.score);
        r.correct = r.score >= q.score ? true : r.score > 0 ? null : false;
        r.partial = r.score > 0 && r.score < q.score;
        review = false;
      }
      r.needsReview = review;
      if (review) needReview = true;
    });
    if (exam.mode !== "free" && exam.idDigits > 0 && sub.idStatus === "doubt") needReview = true;
    sub.total = Grader.totalOf(sub.results);
    sub.full = Grader.fullMarks(questions);
    if (sub.status === "review" || sub.status === "done") {
      sub.status = needReview && !sub.reviewed ? "review" : "done";
    }
    return sub;
  }

  const clamp = (v, a, b) => Math.max(a, Math.min(b, Number(v) || 0));

  /** 试卷答案改动后，批量重新判分 */
  async function regradeAll(examId) {
    const exam = await getExamCached(examId);
    const subs = await Store.getSubmissions(examId);
    for (const sub of subs) {
      regrade(exam, sub);
      await Store.saveSubmission(sub);
    }
    return subs.length;
  }

  window.Pipeline = { addPhotos, addSubmissions, appendPages, resume, retry, retryLlm, retryAllLlm, regrade, regradeAll, queueStats, parseRoster, blobToDataUrl };
})();
