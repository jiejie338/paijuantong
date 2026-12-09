/**
 * app.js - 拍卷通主控逻辑
 * 路由、主题、试卷编辑、双模式标准答案录入、批量连拍、单卷复核、统计与设置。
 */

(function () {
  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  // ---------------- Toast ----------------
  function toast(msg, ms = 2600) {
    const host = $("toastHost");
    const el = document.createElement("div");
    el.className = "toast";
    el.textContent = msg;
    host.appendChild(el);
    requestAnimationFrame(() => el.classList.add("show"));
    setTimeout(() => {
      el.classList.remove("show");
      setTimeout(() => el.remove(), 250);
    }, ms);
  }
  window.toast = toast;

  // ---------------- 主题 ----------------
  const THEME_KEY = "aeg_theme";
  function applyTheme(mode) {
    document.documentElement.setAttribute("data-theme", mode);
    document.querySelectorAll("#themeToggle button").forEach((b) => b.classList.toggle("active", b.dataset.themeChoice === mode));
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", mode === "dark" ? "#000000" : "#12A594");
  }
  const initThemeMode = localStorage.getItem(THEME_KEY) || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  applyTheme(initThemeMode);
  $("themeToggle").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-theme-choice]");
    if (!btn) return;
    localStorage.setItem(THEME_KEY, btn.dataset.themeChoice);
    applyTheme(btn.dataset.themeChoice);
  });

  // ---------------- PWA 安装 & SW（原生 Capacitor 壳内跳过） ----------------
  const isNativeApp = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
  if (!isNativeApp && "serviceWorker" in navigator && /^https?:$/.test(location.protocol)) {
    window.addEventListener("load", () => navigator.serviceWorker.register("service-worker.js").catch(() => {}));
  }
  let deferredPrompt = null;
  const installBtn = $("installBtn");
  window.addEventListener("beforeinstallprompt", (e) => {
    if (isNativeApp) return;
    e.preventDefault();
    deferredPrompt = e;
    installBtn.style.display = "";
  });
  installBtn.addEventListener("click", async () => {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    await deferredPrompt.userChoice;
    deferredPrompt = null;
    installBtn.style.display = "none";
  });

  // ---------------- 路由 ----------------
  const SCREENS = ["home", "editor", "answers", "exam", "review", "stats", "settings"];
  let route = { name: "home", param: "" };

  function parseHash() {
    const raw = (location.hash || "#home").slice(1);
    const idx = raw.indexOf(":");
    const name = idx >= 0 ? raw.slice(0, idx) : raw;
    const param = idx >= 0 ? raw.slice(idx + 1) : "";
    return { name: SCREENS.includes(name) ? name : "home", param };
  }
  function go(name, param) {
    const target = param ? `#${name}:${param}` : `#${name}`;
    if (location.hash === target) renderRoute();
    else location.hash = target;
  }
  async function renderRoute() {
    closeCamera(true);
    closeCmdModal();
    route = parseHash();
    SCREENS.forEach((s) => $("screen-" + s).classList.toggle("active", s === route.name));
    $("fabCmdBtn").classList.toggle("show", ["exam", "review", "answers", "stats"].includes(route.name));
    window.scrollTo(0, 0);
    if (route.name === "home") await renderHome();
    else if (route.name === "editor") await renderEditor(route.param || null);
    else if (route.name === "answers") await renderAnswers(route.param);
    else if (route.name === "exam") await renderExamHub(route.param);
    else if (route.name === "review") {
      const [examId, subId] = route.param.split("/");
      await renderReview(examId, subId);
    } else if (route.name === "stats") await renderStats(route.param);
    else if (route.name === "settings") renderSettings();
  }
  window.addEventListener("hashchange", renderRoute);
  document.querySelectorAll("[data-nav]").forEach((el) => el.addEventListener("click", () => go(el.dataset.nav)));

  // ================= 首页 =================
  let autoTriggerBlankScan = false;
  let homeBatchMode = false;
  let homeSelected = new Set();
  let homeExamIds = [];

  $("homeNewExamBtn").addEventListener("click", () => go("editor"));
  $("homeScanBlankBtn").addEventListener("click", () => {
    if (!LLM.isConfigured()) {
      toast("扫描空卷需先配置大模型接口，已为你打开设置");
      go("settings");
      return;
    }
    autoTriggerBlankScan = true;
    go("editor");
  });

  function updateHomeBatchBar() {
    $("homeBatchBar").style.display = homeBatchMode ? "flex" : "none";
    $("homeBatchBtn").style.display = !homeBatchMode && homeExamIds.length ? "" : "none";
    const n = homeSelected.size;
    $("homeSelInfo").textContent = `已选 ${n} 份`;
    $("homeDelSelBtn").disabled = n === 0;
    $("homeDelSelBtn").textContent = n ? `删除所选 (${n})` : "删除所选";
    $("homeSelectAllBtn").textContent = n && n === homeExamIds.length ? "取消全选" : "全选";
  }

  $("homeBatchBtn").addEventListener("click", () => {
    homeBatchMode = true;
    homeSelected.clear();
    renderHome(true);
  });
  $("homeBatchCancelBtn").addEventListener("click", () => {
    homeBatchMode = false;
    homeSelected.clear();
    renderHome(true);
  });
  $("homeSelectAllBtn").addEventListener("click", () => {
    if (homeSelected.size === homeExamIds.length) homeSelected.clear();
    else homeExamIds.forEach((id) => homeSelected.add(id));
    renderHome(true);
  });
  $("homeDelSelBtn").addEventListener("click", async () => {
    const ids = [...homeSelected];
    if (!ids.length) return;
    if (!confirm(`确定删除选中的 ${ids.length} 份试卷及其全部答卷吗？此操作不可撤销。`)) return;
    for (const id of ids) await Store.deleteExam(id);
    homeBatchMode = false;
    homeSelected.clear();
    toast(`已批量删除 ${ids.length} 份试卷`);
    await renderHome();
  });

  async function renderHome(keepBatch = false) {
    if (!keepBatch) {
      homeBatchMode = false;
      homeSelected.clear();
    }
    const settings = Store.getSettings();
    const aiOk = LLM.isConfigured(settings);
    const pill = $("homeAiPill");
    pill.classList.toggle("ok", aiOk);
    pill.textContent = aiOk ? (settings.llmUseProxy ? "● AI 代理就绪" : `● ${settings.llmModel || "AI 就绪"}`) : "⚠ 配 AI 接口";

    const exams = await Store.getExams();
    homeExamIds = exams.map((e) => e.id);
    if (!exams.length) {
      homeBatchMode = false;
      homeSelected.clear();
    }
    $("homeExamCount").textContent = exams.length ? `共 ${exams.length} 份` : "";
    const list = $("homeExamList");
    list.innerHTML = "";
    $("homeExamEmpty").style.display = exams.length ? "none" : "block";
    updateHomeBatchBar();

    for (const ex of exams) {
      const subs = await Store.getSubmissions(ex.id);
      const qs = Layout.expandQuestions(ex);
      const st = Exporter.computeStats(ex, subs);
      const checked = homeSelected.has(ex.id);
      const div = document.createElement("div");
      div.className = "card exam-item" + (homeBatchMode && checked ? " selected" : "");
      div.innerHTML = `
        ${homeBatchMode ? `<div class="sel-check ${checked ? "checked" : ""}">✓</div>` : ""}
        <div class="exam-dot">${ex.mode === "free" ? "AI" : "卡"}</div>
        <div class="exam-body">
          <div class="exam-title">${esc(ex.title || "未命名试卷")}</div>
          <div class="exam-meta">${qs.length} 题 · ${subs.length} 份${st.validCount ? ` · 均分 <b>${st.avg}</b>/${st.full}` : ` · 满分 ${st.full}`}${st.reviewCount ? ` · <span style="color:var(--sem-incorrect)">${st.reviewCount} 待复核</span>` : ""}</div>
        </div>
        ${homeBatchMode ? "" : subs.length ? `<button type="button" class="btn btn-secondary btn-xs" data-qexp="${ex.id}">⬇ 导出</button>` : `<span style="color:var(--text-tertiary)">›</span>`}
      `;
      const qexp = div.querySelector("[data-qexp]");
      if (qexp) {
        qexp.addEventListener("click", (e) => {
          e.stopPropagation();
          Exporter.exportExcel(ex, subs);
          toast(`已导出《${ex.title}》Excel 成绩单`);
        });
      }
      div.addEventListener("click", () => {
        if (homeBatchMode) {
          if (homeSelected.has(ex.id)) homeSelected.delete(ex.id);
          else homeSelected.add(ex.id);
          renderHome(true);
        } else {
          go("exam", ex.id);
        }
      });
      list.appendChild(div);
    }
  }

  // ================= 试卷文件上传通道 =================
  let upAnsFiles = [];
  let upBlankFiles = [];
  let upStuFiles = [];
  let upParsedBlueprint = null;
  let upPagesPerStudent = 1;
  let upBusy = false;

  function resetUploadChannel() {
    upAnsFiles = [];
    upBlankFiles = [];
    upStuFiles = [];
    upParsedBlueprint = null;
    $("upAnsText").value = "";
    $("upExamTitle").value = "";
    $("upPrompt").value = "";
    $("upAnsStatus").textContent = "";
    $("upParsedPreview").style.display = "none";
    $("upParsedPreview").innerHTML = "";
    $("upPasteWrap").style.display = "none";
    renderUploadLists();
  }

  $("upSideSeg").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-pps]");
    if (!btn) return;
    upPagesPerStudent = Number(btn.dataset.pps);
    document.querySelectorAll("#upSideSeg button").forEach((b) => b.classList.toggle("active", b === btn));
    renderUploadLists();
  });

  $("upTogglePasteBtn").addEventListener("click", () => {
    const w = $("upPasteWrap");
    const open = w.style.display === "none";
    w.style.display = open ? "block" : "none";
    if (open) $("upAnsText").focus();
  });
  $("upUseBlankAsKeyBtn").addEventListener("click", () => {
    $("upMoreOpts").open = true;
    $("upBlankFile").click();
  });

  function fileTag(file) {
    const k = DocParser.kindOf(file);
    return { pdf: "PDF", docx: "Word", text: "文本", image: "图片" }[k] || "文件";
  }

  function renderFileChips(containerId, list, onRemove) {
    const wrap = $(containerId);
    wrap.innerHTML = "";
    list.forEach((f, idx) => {
      const row = document.createElement("div");
      row.className = "file-chip";
      row.innerHTML = `
        <span class="badge badge-info">${fileTag(f)}</span>
        <span class="file-chip-name">${esc(f.name)}</span>
        <button type="button" class="btn btn-danger btn-xs" data-rm="${idx}">移除</button>
      `;
      row.querySelector("[data-rm]").addEventListener("click", () => onRemove(idx));
      wrap.appendChild(row);
    });
  }

  function renderUploadLists() {
    renderFileChips("upAnsList", upAnsFiles, (i) => {
      upAnsFiles.splice(i, 1);
      upParsedBlueprint = null;
      renderUploadLists();
    });
    renderFileChips("upBlankList", upBlankFiles, (i) => {
      upBlankFiles.splice(i, 1);
      upParsedBlueprint = null;
      renderUploadLists();
    });
    renderFileChips("upStuList", upStuFiles, (i) => {
      upStuFiles.splice(i, 1);
      renderUploadLists();
    });
    const ansReady = upAnsFiles.length > 0 || upBlankFiles.length > 0 || !!$("upAnsText").value.trim();
    $("upAnsZone").classList.toggle("has-files", ansReady);
    $("upAnsZoneTitle").textContent = upAnsFiles.length
      ? `✓ 已放 ${upAnsFiles.length} 个答案文件（点此继续添加）`
      : upBlankFiles.length
        ? `✓ 已放 ${upBlankFiles.length} 个空白卷（AI 将自动出答案）`
        : "📄 点击选择 或 拖入标准答案";
    $("upStuZone").classList.toggle("has-files", upStuFiles.length > 0);
    const imgCount = upStuFiles.filter((f) => DocParser.kindOf(f) === "image").length;
    const otherCount = upStuFiles.length - imgCount;
    let estSubs = otherCount;
    if (imgCount > 0) {
      estSubs += upPagesPerStudent === 0 ? 1 : Math.ceil(imgCount / upPagesPerStudent);
    }
    const subHintMap = {
      1: "单面模式：每 1 张图算 1 位学生（支持照片 / PDF / Word / TXT）",
      2: "正反双面：请按「正面、反面」顺序选图，每 2 张自动合并为 1 位学生",
      4: "两张正反：按顺序每 4 张图自动合并为 1 位学生",
      0: "合并模式：所有选中的图片自动合并为同一位学生的多页答卷",
    };
    $("upStuZoneSub").textContent = subHintMap[upPagesPerStudent] || subHintMap[1];
    if (upStuFiles.length) {
      const oddWarn = upPagesPerStudent >= 2 && imgCount > 0 && imgCount % upPagesPerStudent !== 0 ? `（最后1位缺${upPagesPerStudent - (imgCount % upPagesPerStudent)}页，仍可批改或补传）` : "";
      $("upStuZoneTitle").textContent =
        upPagesPerStudent !== 1 && imgCount > 0
          ? `✓ 已选 ${upStuFiles.length} 个文件 → 合并为 ${estSubs} 份答卷${oddWarn}`
          : `✓ 已选 ${upStuFiles.length} 份学生试卷（点此继续添加）`;
    } else {
      $("upStuZoneTitle").textContent = "📚 点击批量选择 或 拖入学生试卷";
    }
    $("upStuCountBadge").textContent = `${estSubs} 份`;
  }

  function bindDropZone(zoneId, inputId, onFiles) {
    const zone = $(zoneId);
    const input = $(inputId);
    zone.addEventListener("click", () => input.click());
    zone.addEventListener("dragover", (e) => {
      e.preventDefault();
      zone.classList.add("dragover");
    });
    zone.addEventListener("dragleave", () => zone.classList.remove("dragover"));
    zone.addEventListener("drop", (e) => {
      e.preventDefault();
      zone.classList.remove("dragover");
      const files = [...(e.dataTransfer?.files || [])];
      if (files.length) onFiles(files);
    });
    input.addEventListener("change", (e) => {
      const files = [...e.target.files];
      e.target.value = "";
      if (files.length) onFiles(files);
    });
  }

  bindDropZone("upAnsZone", "upAnsFile", (files) => {
    upAnsFiles.push(...files);
    upParsedBlueprint = null;
    if (!$("upExamTitle").value.trim() && files[0]) {
      $("upExamTitle").value = files[0].name.replace(/\.[^.]+$/, "").replace(/(参考)?答案|标准答案/g, "").trim();
    }
    renderUploadLists();
  });
  bindDropZone("upStuZone", "upStuFile", (files) => {
    upStuFiles.push(...files);
    renderUploadLists();
  });
  $("upBlankBtn").addEventListener("click", () => $("upBlankFile").click());
  $("upBlankFile").addEventListener("change", (e) => {
    const files = [...e.target.files];
    e.target.value = "";
    if (!files.length) return;
    upBlankFiles.push(...files);
    upParsedBlueprint = null;
    renderUploadLists();
  });
  $("upAnsText").addEventListener("input", () => (upParsedBlueprint = null));

  async function ensureUploadBlueprint() {
    if (upParsedBlueprint) return upParsedBlueprint;
    const pasted = $("upAnsText").value.trim();
    if (!upAnsFiles.length && !pasted && !upBlankFiles.length) {
      throw new Error("请先在第 1 步放入标准答案（或粘贴文字 / 上传空白卷）");
    }
    if (!LLM.isConfigured()) {
      throw new Error("请先点右上角“配 AI 接口”填好大模型 Key");
    }
    const st = $("upAnsStatus");
    st.textContent = "正在解析标准答案与分值…";
    const ansRef = upAnsFiles.length ? await DocParser.extractReferenceFiles(upAnsFiles) : { texts: [], images: [] };
    if (pasted) ansRef.texts.push("【粘贴的标准答案】\n" + pasted);
    const blankRef = upBlankFiles.length ? await DocParser.extractReferenceFiles(upBlankFiles) : { texts: [], images: [] };
    const titleHint = $("upExamTitle").value.trim() || upAnsFiles[0]?.name?.replace(/\.[^.]+$/, "") || upBlankFiles[0]?.name?.replace(/\.[^.]+$/, "") || "";
    const bp = await LLM.parseAnswerDocument({
      answerTexts: ansRef.texts,
      answerImages: ansRef.images,
      blankTexts: blankRef.texts,
      blankImages: blankRef.images,
      titleHint,
      instruction: $("upPrompt").value.trim(),
    });
    upParsedBlueprint = bp;
    if (!$("upExamTitle").value.trim()) $("upExamTitle").value = bp.title;
    renderParsedPreview(bp);
    return bp;
  }

  function renderParsedPreview(bp) {
    const qs = Layout.expandQuestions({ sections: bp.sections, questionTexts: bp.questionTexts, answers: bp.answers, rubrics: bp.rubrics });
    const full = Grader.fullMarks(qs);
    $("upAnsStatus").textContent = `✓ 已解析出 ${qs.length} 道题，满分 ${full} 分（试卷名称：${bp.title}）`;
    const box = $("upParsedPreview");
    box.style.display = "block";
    box.innerHTML = qs
      .map((q) => {
        const lbl = Layout.TYPE_INFO[q.type]?.label || q.type;
        return `<div class="parsed-q">
          <b>第 ${q.no} 题</b> <span class="ans-type">${lbl} · ${q.score}分</span>
          ${q.questionText ? `<div style="color:var(--text-secondary)">题干：${esc(q.questionText)}</div>` : ""}
          <div>答案：<b>${esc(String(q.answer || "未提取"))}</b></div>
          ${q.rubric ? `<div style="color:var(--text-secondary)">采分点：${esc(q.rubric)}</div>` : ""}
        </div>`;
      })
      .join("");
  }

  $("upParseAnsBtn").addEventListener("click", async () => {
    if (upBusy) return;
    upBusy = true;
    $("upParseAnsBtn").disabled = true;
    try {
      await ensureUploadBlueprint();
      toast("标准答案解析完成");
    } catch (e) {
      $("upAnsStatus").textContent = "✗ " + (e.message || e);
      toast(e.message || "解析失败");
    } finally {
      upBusy = false;
      $("upParseAnsBtn").disabled = false;
    }
  });

  $("upStartBtn").addEventListener("click", async () => {
    if (upBusy) return;
    if (!upStuFiles.length) return toast("请至少上传 1 份学生答卷文件");
    upBusy = true;
    const btn = $("upStartBtn");
    btn.disabled = true;
    const origText = btn.textContent;
    try {
      btn.textContent = "1/2 正在解析标准答案…";
      const bp = await ensureUploadBlueprint();
      const exam = await Store.saveExam({
        title: $("upExamTitle").value.trim() || bp.title,
        date: new Date().toISOString().slice(0, 10),
        mode: "free",
        pagesPerStudent: upPagesPerStudent,
        idDigits: 0,
        sections: bp.sections,
        options: { multiRule: "partial", partialRatio: 0.5, semanticFill: false },
        customPrompt: $("upPrompt").value.trim(),
        roster: "",
        questionTexts: bp.questionTexts,
        answers: bp.answers,
        rubrics: bp.rubrics,
      });

      btn.textContent = `2/2 正在解析 ${upStuFiles.length} 个学生答卷文件…`;
      const prepared = await DocParser.prepareStudentFiles(upStuFiles, {
        pdfMode: $("upPdfMode").value,
        pagesPerStudent: upPagesPerStudent,
      });
      await Pipeline.addSubmissions(exam.id, prepared);
      resetUploadChannel();
      toast(`已开始批改 ${prepared.length} 份答卷`);
      go("exam", exam.id);
    } catch (e) {
      $("upAnsStatus").textContent = "✗ " + (e.message || e);
      toast(e.message || "启动评分失败");
    } finally {
      upBusy = false;
      btn.disabled = false;
      btn.textContent = origText;
    }
  });

  // ================= 新建 / 编辑试卷 =================
  let editingExam = null;
  let editorSections = [];
  let editorQuestionTexts = {};
  let editorAnswers = {};
  let editorRubrics = {};

  function defaultSections() {
    return [
      { type: "single", count: 8, options: 4, score: 3 },
      { type: "multi", count: 2, options: 4, score: 4 },
      { type: "tf", count: 4, options: 2, score: 2 },
      { type: "fill", count: 4, score: 3, boxHeight: 12 },
      { type: "calc", count: 1, score: 10, boxHeight: 28 },
      { type: "essay", count: 1, score: 10, boxHeight: 36 },
    ];
  }

  async function renderEditor(examId) {
    editingExam = examId ? await Store.getExam(examId) : null;
    $("edTitle").textContent = editingExam ? "编辑试卷" : "新建试卷";
    $("edName").value = editingExam?.title || "";
    $("edDate").value = editingExam?.date || new Date().toISOString().slice(0, 10);
    $("edMode").value = editingExam?.mode || "sheet";
    $("edIdDigits").value = editingExam?.idDigits ?? 4;
    $("edMultiPartial").checked = (editingExam?.options?.multiRule ?? "partial") !== "strict";
    $("edSemanticFill").checked = !!editingExam?.options?.semanticFill;
    $("edCustomPrompt").value = editingExam?.customPrompt || "";
    $("edRoster").value = editingExam?.roster || "";
    $("edBlankHint").value = "";
    $("edBlankStatus").textContent = "拍一张空白试卷，AI 自动识别题型、题干、参考答案与问答题采分点，一键生成试卷。";
    editorSections = editingExam?.sections ? JSON.parse(JSON.stringify(editingExam.sections)) : defaultSections();
    editorQuestionTexts = { ...(editingExam?.questionTexts || {}) };
    editorAnswers = { ...(editingExam?.answers || {}) };
    editorRubrics = { ...(editingExam?.rubrics || {}) };
    $("edIdRow").style.display = $("edMode").value === "sheet" ? "" : "none";
    renderEditorSections();
    if (autoTriggerBlankScan) {
      autoTriggerBlankScan = false;
      setTimeout(() => $("edBlankFile").click(), 120);
    }
  }

  // 自动扫描空白试卷建卷
  $("edScanBlankBtn").addEventListener("click", () => {
    if (!LLM.isConfigured()) {
      toast("请先到“设置”里配置大模型接口");
      return;
    }
    $("edBlankFile").click();
  });
  $("edBlankFile").addEventListener("change", async (e) => {
    const files = [...e.target.files];
    e.target.value = "";
    if (!files.length) return;
    const st = $("edBlankStatus");
    const btn = $("edScanBlankBtn");
    btn.disabled = true;
    st.textContent = `正在扫描 ${files.length} 页空白试卷，AI 正在拆解题型、题干与评分细则…`;
    try {
      const urls = [];
      for (const f of files) {
        const c = await OMR.toCanvas(f, 2000);
        urls.push(await Pipeline.blobToDataUrl(await OMR.canvasToBlob(c, "image/jpeg", 0.88)));
      }
      const parsed = await LLM.parseBlankExam(urls, $("edBlankHint").value.trim());
      $("edName").value = parsed.title;
      // 扫描普通纸质空卷默认切为整页模式，方便直接拍学生原卷批改（也可手动切回答题卡模式）
      $("edMode").value = "free";
      $("edIdRow").style.display = "none";
      editorSections = parsed.sections;
      editorQuestionTexts = parsed.questionTexts;
      editorAnswers = parsed.answers;
      editorRubrics = parsed.rubrics;
      renderEditorSections();
      const essayCnt = Layout.expandQuestions(buildDraftExam()).filter((q) => q.type === "essay").length;
      st.textContent = `✓ 已自动识别 ${parsed.count} 道题（含 ${essayCnt} 道问答题），参考答案与采分点已生成，请核对后点底部“保存”。`;
      toast(`空卷扫描成功：识别出 ${parsed.count} 题`);
    } catch (err) {
      st.textContent = "✗ 空卷扫描失败：" + (err.message || err);
      toast("空卷扫描失败");
    } finally {
      btn.disabled = false;
    }
  });

  $("edMode").addEventListener("change", () => {
    $("edIdRow").style.display = $("edMode").value === "sheet" ? "" : "none";
    updateEditorSummary();
  });
  $("edIdDigits").addEventListener("input", updateEditorSummary);
  $("edBackBtn").addEventListener("click", () => (editingExam ? go("exam", editingExam.id) : go("home")));
  $("edCancelBtn").addEventListener("click", () => (editingExam ? go("exam", editingExam.id) : go("home")));
  $("edAddSecBtn").addEventListener("click", () => {
    editorSections.push({ type: "single", count: 5, options: 4, score: 2, boxHeight: 12 });
    renderEditorSections();
  });

  function renderEditorSections() {
    const wrap = $("edSections");
    wrap.innerHTML = "";
    editorSections.forEach((sec, idx) => {
      const info = Layout.TYPE_INFO[sec.type];
      const div = document.createElement("div");
      div.className = "sec-card";
      div.innerHTML = `
        <div class="sec-card-top">
          <select class="field" data-k="type" style="flex:1;padding:7px 10px">
            ${Object.entries(Layout.TYPE_INFO)
              .map(([k, v]) => `<option value="${k}" ${k === sec.type ? "selected" : ""}>${v.label}</option>`)
              .join("")}
          </select>
          <button class="btn btn-danger btn-xs" data-del="${idx}">删除</button>
        </div>
        <div class="sec-card-grid">
          <div><label>题数</label><input type="number" min="1" max="80" data-k="count" value="${sec.count}" /></div>
          <div><label>每题分值</label><input type="number" min="0" max="100" step="0.5" data-k="score" value="${sec.score}" /></div>
          ${
            sec.type === "single" || sec.type === "multi"
              ? `<div><label>选项数</label><input type="number" min="2" max="5" data-k="options" value="${sec.options || 4}" /></div>`
              : !info.objective
                ? `<div><label>作答框高(mm)</label><input type="number" min="8" max="90" data-k="boxHeight" value="${sec.boxHeight || info.defaultBox}" /></div>`
                : `<div><label>选项</label><input type="text" disabled value="√ / ×" /></div>`
          }
        </div>
      `;
      div.querySelector('[data-k="type"]').addEventListener("change", (e) => {
        sec.type = e.target.value;
        const ni = Layout.TYPE_INFO[sec.type];
        if (!ni.objective) sec.boxHeight = ni.defaultBox;
        else if (sec.type === "tf") sec.options = 2;
        else sec.options = sec.options || 4;
        renderEditorSections();
      });
      div.querySelectorAll("input[data-k]").forEach((inp) => {
        inp.addEventListener("input", () => {
          sec[inp.dataset.k] = Number(inp.value) || 0;
          updateEditorSummary();
        });
      });
      div.querySelector("[data-del]").addEventListener("click", () => {
        editorSections.splice(idx, 1);
        renderEditorSections();
      });
      wrap.appendChild(div);
    });
    updateEditorSummary();
  }

  function buildDraftExam() {
    return {
      ...(editingExam || {}),
      title: $("edName").value.trim() || "未命名试卷",
      date: $("edDate").value,
      mode: $("edMode").value,
      idDigits: Math.max(0, Math.min(10, parseInt($("edIdDigits").value, 10) || 0)),
      sections: editorSections.filter((s) => (Number(s.count) || 0) > 0),
      options: {
        multiRule: $("edMultiPartial").checked ? "partial" : "strict",
        partialRatio: 0.5,
        semanticFill: $("edSemanticFill").checked,
      },
      customPrompt: $("edCustomPrompt").value.trim(),
      roster: $("edRoster").value.trim(),
      questionTexts: editorQuestionTexts,
      answers: editorAnswers,
      rubrics: editorRubrics,
    };
  }

  function updateEditorSummary() {
    const draft = buildDraftExam();
    const L = Layout.computeLayout(draft);
    const full = Grader.fullMarks(L.questions);
    const objCount = L.objective.length;
    const hwCount = L.boxes.length;
    $("edSummary").textContent = `共 ${L.questions.length} 题（涂卡 ${objCount} 题，手写 ${hwCount} 题），满分 ${full} 分` +
      (draft.mode === "sheet" ? ` · 版面占用 ${Math.round(L.usedBottom)}/${L.contentBottom} mm` : "");
    $("edOverflowWarn").style.display = draft.mode === "sheet" && L.overflow ? "block" : "none";
  }

  $("edSaveBtn").addEventListener("click", async () => {
    const draft = buildDraftExam();
    if (!draft.sections.length) {
      toast("请至少添加一个题型");
      return;
    }
    const saved = await Store.saveExam(draft);
    toast("试卷已保存");
    go("answers", saved.id);
  });

  // ================= 标准答案录入 =================
  let ansExam = null;
  let draftQuestionTexts = {};
  let draftAnswers = {};
  let draftRubrics = {};

  async function renderAnswers(examId) {
    ansExam = await Store.getExam(examId);
    if (!ansExam) return go("home");
    draftQuestionTexts = { ...(ansExam.questionTexts || {}) };
    draftAnswers = { ...(ansExam.answers || {}) };
    draftRubrics = { ...(ansExam.rubrics || {}) };
    $("ansPhotoOmrBtn").style.display = ansExam.mode === "sheet" ? "" : "none";
    renderAnswerRows();
  }

  function renderAnswerRows() {
    const qs = Layout.expandQuestions(ansExam);
    const wrap = $("ansList");
    wrap.innerHTML = "";
    qs.forEach((q) => {
      const info = Layout.TYPE_INFO[q.type];
      const val = String(draftAnswers[q.no] ?? "");
      const stem = String(draftQuestionTexts[q.no] ?? "");
      const row = document.createElement("div");
      row.className = "ans-row";
      let inputHtml = "";
      if (q.type === "single" || q.type === "multi" || q.type === "tf") {
        const labels = Layout.optionLabels(q);
        const cur = q.type === "tf" ? Grader.normTF(val) : Grader.normChoice(val);
        inputHtml = `${stem ? `<div class="q-stem">${esc(stem)}</div>` : ""}<div class="opt-pills" data-no="${q.no}" data-type="${q.type}">
          ${labels
            .map((opt) => {
              const active = cur.includes(opt) ? "active" : "";
              const txt = q.type === "tf" ? (opt === "T" ? "√ 对" : "× 错") : opt;
              return `<button type="button" class="opt-pill ${active}" data-opt="${opt}">${txt}</button>`;
            })
            .join("")}
        </div>`;
      } else if (q.type === "essay") {
        inputHtml = `
          <input type="text" data-stem="${q.no}" value="${esc(stem)}" placeholder="原题题干（扫描空卷会自动提取，也可手填）" style="margin-bottom:6px" />
          <textarea class="field" data-ans="${q.no}" placeholder="输入参考答案要点…">${esc(val)}</textarea>
          <input type="text" data-rub="${q.no}" value="${esc(draftRubrics[q.no] || "")}" placeholder="采分点评分细则（如：要点1 5分；要点2 5分）" style="margin-top:6px" />
        `;
      } else {
        inputHtml = `${stem ? `<div class="q-stem">${esc(stem)}</div>` : ""}<input type="text" data-ans="${q.no}" value="${esc(val)}" placeholder="输入标准答案（多个等价答案用 | 分隔，如 0.5|1/2）" />`;
      }
      row.innerHTML = `
        <div class="ans-head">
          <span class="ans-no">第 ${q.no} 题</span>
          <span class="ans-type">${info.label} · ${q.score}分</span>
        </div>
        ${inputHtml}
      `;
      wrap.appendChild(row);
    });

    wrap.querySelectorAll(".opt-pills").forEach((box) => {
      const no = Number(box.dataset.no);
      const type = box.dataset.type;
      box.addEventListener("click", (e) => {
        const btn = e.target.closest(".opt-pill");
        if (!btn) return;
        const opt = btn.dataset.opt;
        if (type === "multi") {
          const set = new Set(Grader.normChoice(draftAnswers[no] || "").split("").filter(Boolean));
          if (set.has(opt)) set.delete(opt);
          else set.add(opt);
          draftAnswers[no] = [...set].sort().join("");
        } else {
          draftAnswers[no] = draftAnswers[no] === opt ? "" : opt;
        }
        const cur = draftAnswers[no] || "";
        box.querySelectorAll(".opt-pill").forEach((b) => b.classList.toggle("active", cur.includes(b.dataset.opt)));
      });
    });
    wrap.querySelectorAll("[data-stem]").forEach((el) => {
      el.addEventListener("input", () => (draftQuestionTexts[el.dataset.stem] = el.value));
    });
    wrap.querySelectorAll("[data-ans]").forEach((el) => {
      el.addEventListener("input", () => (draftAnswers[el.dataset.ans] = el.value));
    });
    wrap.querySelectorAll("[data-rub]").forEach((el) => {
      el.addEventListener("input", () => (draftRubrics[el.dataset.rub] = el.value));
    });
  }

  // 拍照录入标准答案：大模型提取答案页
  $("ansPhotoLlmBtn").addEventListener("click", () => {
    if (!LLM.isConfigured()) {
      toast("请先到“设置”里配置大模型接口");
      return;
    }
    $("ansLlmFile").click();
  });
  $("ansLlmFile").addEventListener("change", async (e) => {
    const files = [...e.target.files];
    e.target.value = "";
    if (!files.length) return;
    const status = $("ansImportStatus");
    status.textContent = `正在用大模型识别 ${files.length} 张答案页，请稍候…`;
    try {
      const urls = [];
      for (const f of files) {
        const c = await OMR.toCanvas(f, 2000);
        urls.push(await Pipeline.blobToDataUrl(await OMR.canvasToBlob(c, "image/jpeg", 0.88)));
      }
      const qs = Layout.expandQuestions(ansExam);
      const extracted = await LLM.extractAnswerKey(urls, qs);
      let count = 0;
      Object.entries(extracted).forEach(([no, v]) => {
        if (v) {
          draftAnswers[no] = v;
          count++;
        }
      });
      renderAnswerRows();
      status.textContent = `已识别并填入 ${count} 道题的答案，请核对后点击“保存”。`;
      toast(`识别到 ${count} 题答案`);
    } catch (err) {
      status.textContent = "识别失败：" + (err.message || err);
      toast("识别失败");
    }
  });

  // 离线扫标准答题卡录入客观题答案
  $("ansPhotoOmrBtn").addEventListener("click", () => $("ansOmrFile").click());
  $("ansOmrFile").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file) return;
    const status = $("ansImportStatus");
    status.textContent = "正在离线识别标准答题卡…";
    try {
      await OMR.loadCv();
      const canvas = await OMR.toCanvas(file, 2600);
      const layout = Layout.computeLayout(ansExam);
      const r = OMR.processSheet(canvas, layout, Store.getSettings());
      let count = 0;
      Object.entries(r.objective).forEach(([no, o]) => {
        if (o.answer) {
          draftAnswers[no] = o.answer;
          count++;
        }
      });
      renderAnswerRows();
      status.textContent = `已从答题卡导入 ${count} 道客观题答案，请核对后保存。`;
      toast(`导入 ${count} 题答案`);
    } catch (err) {
      status.textContent = "识别失败：" + (err.message || err);
      toast("未识别到答题卡");
    }
  });

  async function saveAnswers() {
    ansExam.questionTexts = draftQuestionTexts;
    ansExam.answers = draftAnswers;
    ansExam.rubrics = draftRubrics;
    await Store.saveExam(ansExam);
    const n = await Pipeline.regradeAll(ansExam.id);
    toast(n ? `答案已保存，已自动重算 ${n} 份答卷` : "标准答案已保存");
    go("exam", ansExam.id);
  }
  $("ansSaveBtn").addEventListener("click", saveAnswers);
  $("ansSaveTopBtn").addEventListener("click", saveAnswers);
  $("ansBackBtn").addEventListener("click", () => go("exam", ansExam.id));

  // ================= 试卷工作台 =================
  let hubExam = null;
  let hubFilter = "all";
  let hubBatchMode = false;
  let hubSelected = new Set();
  let hubVisibleSubIds = [];
  let hubErrorSubIds = [];

  function updateHubSideUi() {
    const pps = hubExam?.pagesPerStudent ?? 1;
    const labels = { 1: "单面（每张=1人）", 2: "正反双面（每2张=1人）", 4: "4页/人（每4张=1人）", 0: "全部合并为1人" };
    $("exSideHint").textContent = "传图/连拍按：" + (labels[pps] || labels[1]);
    $("exSideToggle").textContent = pps === 2 ? "切回单面" : "切换正反双面";
  }

  async function renderExamHub(examId) {
    hubBatchMode = false;
    hubSelected.clear();
    hubExam = await Store.getExam(examId);
    if (!hubExam) return go("home");
    $("exTitle").textContent = hubExam.title;
    $("exSheetBtn").style.display = hubExam.mode === "sheet" ? "" : "none";
    updateHubSideUi();
    await Pipeline.resume(examId);
    await refreshHubList();
  }

  $("exSideToggle").addEventListener("click", async () => {
    if (!hubExam) return;
    hubExam.pagesPerStudent = (hubExam.pagesPerStudent ?? 1) === 2 ? 1 : 2;
    await Store.saveExam(hubExam);
    updateHubSideUi();
    toast(hubExam.pagesPerStudent === 2 ? "已切换为正反双面（每 2 张合并为 1 位学生）" : "已切换为单面（每张算 1 位学生）");
  });

  function updateHubBatchBar(totalSubs) {
    $("exBatchBar").style.display = hubBatchMode ? "flex" : "none";
    $("exBatchBtn").style.display = !hubBatchMode && totalSubs > 0 ? "" : "none";
    const n = hubSelected.size;
    $("exSelInfo").textContent = `已选 ${n} 份`;
    $("exDelSelBtn").disabled = n === 0;
    $("exDelSelBtn").textContent = n ? `删除所选 (${n})` : "删除所选";
    const allVisSelected = hubVisibleSubIds.length > 0 && hubVisibleSubIds.every((id) => hubSelected.has(id));
    $("exSelectAllBtn").textContent = allVisSelected ? "取消全选" : "全选";
    $("exDelErrBtn").style.display = hubErrorSubIds.length ? "" : "none";
    $("exDelErrBtn").textContent = `删失败卷 (${hubErrorSubIds.length})`;
  }

  $("exBatchBtn").addEventListener("click", () => {
    hubBatchMode = true;
    hubSelected.clear();
    refreshHubList();
  });
  $("exBatchCancelBtn").addEventListener("click", () => {
    hubBatchMode = false;
    hubSelected.clear();
    refreshHubList();
  });
  $("exSelectAllBtn").addEventListener("click", () => {
    const allVisSelected = hubVisibleSubIds.length > 0 && hubVisibleSubIds.every((id) => hubSelected.has(id));
    if (allVisSelected) hubVisibleSubIds.forEach((id) => hubSelected.delete(id));
    else hubVisibleSubIds.forEach((id) => hubSelected.add(id));
    refreshHubList();
  });
  $("exDelSelBtn").addEventListener("click", async () => {
    const ids = [...hubSelected];
    if (!ids.length) return;
    if (!confirm(`确定删除选中的 ${ids.length} 份学生答卷吗？`)) return;
    for (const id of ids) await Store.deleteSubmission(id);
    hubBatchMode = false;
    hubSelected.clear();
    toast(`已批量删除 ${ids.length} 份答卷`);
    await refreshHubList();
  });
  $("exDelErrBtn").addEventListener("click", async () => {
    const ids = [...hubErrorSubIds];
    if (!ids.length) return;
    if (!confirm(`确定一键删除全部 ${ids.length} 份识别失败的答卷吗？`)) return;
    for (const id of ids) await Store.deleteSubmission(id);
    hubSelected.clear();
    toast(`已清理 ${ids.length} 份失败答卷`);
    await refreshHubList();
  });

  async function refreshHubList() {
    if (!hubExam) return;
    const subs = await Store.getSubmissions(hubExam.id);
    const st = Exporter.computeStats(hubExam, subs);
    $("exKpiCount").textContent = st.totalSubs;
    $("exKpiReview").textContent = st.reviewCount;
    $("exKpiAvg").textContent = st.validCount ? st.avg : "-";
    $("exKpiFull").textContent = st.full;

    const banner = $("exQueueBanner");
    if (st.pendingCount > 0) {
      const doneCnt = st.totalSubs - st.pendingCount;
      const pct = st.totalSubs ? Math.round((doneCnt / st.totalSubs) * 100) : 0;
      banner.style.display = "block";
      $("exQueueText").textContent = `AI 正在批改中：已完成 ${doneCnt} / ${st.totalSubs} 份`;
      $("exQueuePct").textContent = `${pct}%`;
      $("exQueueBar").style.width = `${Math.max(8, pct)}%`;
    } else {
      banner.style.display = "none";
    }

    const filtered = subs.filter((s) => {
      if (hubFilter === "all") return true;
      return s.status === hubFilter;
    });
    const allIds = new Set(subs.map((s) => s.id));
    for (const sid of [...hubSelected]) {
      if (!allIds.has(sid)) hubSelected.delete(sid);
    }
    hubVisibleSubIds = filtered.map((s) => s.id);
    hubErrorSubIds = subs.filter((s) => s.status === "error").map((s) => s.id);
    if (!subs.length) hubBatchMode = false;
    updateHubBatchBar(subs.length);

    const list = $("exSubList");
    list.innerHTML = "";
    $("exSubEmpty").style.display = filtered.length ? "none" : "block";
    list.style.display = filtered.length ? "block" : "none";

    filtered.forEach((s, i) => {
      const checked = hubSelected.has(s.id);
      const row = document.createElement("div");
      row.className = "sub-row" + (hubBatchMode && checked ? " selected" : "");
      const badgeCls =
        s.status === "done"
          ? "badge-ok"
          : s.status === "review"
            ? "badge-warn"
            : s.status === "error"
              ? "badge-err"
              : "badge-info";
      row.innerHTML = `
        ${hubBatchMode ? `<div class="sel-check ${checked ? "checked" : ""}">✓</div>` : ""}
        <div class="exam-body">
          <div class="exam-title">${esc(s.name || `第 ${i + 1} 份答卷`)} ${s.studentId ? `<span style="font-size:12px;color:var(--text-secondary);font-weight:500">#${esc(s.studentId)}</span>` : ""}</div>
          <div class="exam-meta">
            <span class="badge ${badgeCls}">${Exporter.statusText(s.status)}</span>
            ${s.error ? ` <span style="color:var(--sem-incorrect)">${esc(s.error.slice(0, 40))}</span>` : ""}
          </div>
        </div>
        <div class="sub-score">${s.status === "done" || s.status === "review" ? s.total : "—"}</div>
      `;
      row.addEventListener("click", () => {
        if (hubBatchMode) {
          if (hubSelected.has(s.id)) hubSelected.delete(s.id);
          else hubSelected.add(s.id);
          refreshHubList();
        } else {
          go("review", `${hubExam.id}/${s.id}`);
        }
      });
      list.appendChild(row);
    });
  }

  document.addEventListener("subupdate", (e) => {
    if (route.name === "exam" && hubExam && e.detail.examId === hubExam.id) refreshHubList();
    if (route.name === "review" && revSub && e.detail.subId === revSub.id) renderReview(revExam.id, revSub.id);
  });

  $("exFilters").addEventListener("click", (e) => {
    const btn = e.target.closest(".filter-chip");
    if (!btn) return;
    hubFilter = btn.dataset.filter;
    document.querySelectorAll("#exFilters .filter-chip").forEach((b) => b.classList.toggle("active", b === btn));
    refreshHubList();
  });

  $("exEditBtn").addEventListener("click", () => go("editor", hubExam.id));
  $("exAnsBtn").addEventListener("click", () => go("answers", hubExam.id));
  $("exCmdBtn").addEventListener("click", () => openCmdModal());
  $("exStatsBtn").addEventListener("click", () => go("stats", hubExam.id));
  $("exSheetBtn").addEventListener("click", () => (location.href = `sheet.html?exam=${encodeURIComponent(hubExam.id)}`));
  $("exDeleteBtn").addEventListener("click", async () => {
    if (!confirm(`确定删除试卷“${hubExam.title}”及其全部答卷吗？`)) return;
    await Store.deleteExam(hubExam.id);
    toast("已删除试卷");
    go("home");
  });
  $("exExportBtn").addEventListener("click", async () => {
    const subs = await Store.getSubmissions(hubExam.id);
    if (!subs.length) return toast("还没有答卷可导出");
    Exporter.exportExcel(hubExam, subs);
    toast("已导出 Excel 成绩单（含成绩明细与题目分析）");
  });
  $("exUploadBtn").addEventListener("click", () => $("exFileInput").click());
  $("exFileInput").addEventListener("change", async (e) => {
    const files = [...e.target.files];
    e.target.value = "";
    if (!files.length) return;
    try {
      const pps = hubExam.pagesPerStudent ?? 1;
      const prepared = await DocParser.prepareStudentFiles(files, { pdfMode: "per_file", pagesPerStudent: pps });
      await Pipeline.addSubmissions(hubExam.id, prepared);
      toast(`已加入 ${prepared.length} 份答卷到批改队列`);
      refreshHubList();
    } catch (err) {
      toast("导入失败：" + (err.message || err));
    }
  });
  $("exCamBtn").addEventListener("click", openCamera);

  // ================= 批量连拍相机（支持单面 / 正反双面连拍） =================
  let camStream = null;
  let camAuto = true;
  let camCount = 0;
  let camPagesPerStudent = 1;
  let camPageBuf = [];
  let camLoopId = null;
  let camLastCheck = 0;
  let camStable = 0;
  let camLastQuad = null;
  let camCooldownUntil = 0;
  let camCvReady = false;
  const camProbe = document.createElement("canvas");

  function updateCamLabels() {
    const pps = camPagesPerStudent >= 2 ? camPagesPerStudent : 1;
    $("camSideToggle").textContent = pps === 2 ? "正反双面" : pps === 4 ? "4页/人" : "单面";
    $("camCounter").textContent = pps >= 2 ? `已拍 ${camCount} 份 · 当前 ${camPageBuf.length}/${pps}页` : `已拍 ${camCount} 份`;
  }

  function flushCamBuffer() {
    if (camPageBuf.length && hubExam) {
      const blobs = [...camPageBuf];
      camPageBuf = [];
      camCount++;
      Pipeline.addSubmissions(hubExam.id, [{ blobs }]);
    }
  }

  async function openCamera() {
    if (!hubExam) return;
    camCount = 0;
    camPageBuf = [];
    camPagesPerStudent = hubExam.pagesPerStudent === 2 || hubExam.pagesPerStudent === 4 ? hubExam.pagesPerStudent : 1;
    camStable = 0;
    camLastQuad = null;
    camCooldownUntil = 0;
    updateCamLabels();
    $("camAutoToggle").style.display = hubExam.mode === "sheet" ? "" : "none";
    $("camAutoToggle").textContent = `自动：${camAuto ? "开" : "关"}`;
    $("camStatus").textContent = "正在打开相机…";
    $("cameraOverlay").classList.add("open");

    if (hubExam.mode === "sheet") {
      OMR.loadCv()
        .then(() => (camCvReady = true))
        .catch(() => (camCvReady = false));
    }

    try {
      camStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment", width: { ideal: 1920 }, height: { ideal: 1440 } },
        audio: false,
      });
      const v = $("camVideo");
      v.srcObject = camStream;
      await v.play();
      $("camStatus").textContent =
        camPagesPerStudent === 2
          ? "正反双面模式：请先拍第 1 位同学的【正面】"
          : hubExam.mode === "sheet"
            ? "请将答题卡四角黑块完整放入镜头"
            : "对准试卷，点击底部快门拍照";
      camLoopId = requestAnimationFrame(cameraTick);
    } catch (err) {
      $("camStatus").textContent = "无法打开相机（需 HTTPS 或 localhost），可点左下角“相册多选”";
    }
  }

  function closeCamera(silent = false) {
    flushCamBuffer();
    if (camLoopId) cancelAnimationFrame(camLoopId);
    camLoopId = null;
    if (camStream) {
      camStream.getTracks().forEach((t) => t.stop());
      camStream = null;
    }
    $("cameraOverlay").classList.remove("open");
    if (!silent && hubExam && route.name === "exam") refreshHubList();
  }

  $("camCloseBtn").addEventListener("click", () => closeCamera());
  $("camDoneBtn").addEventListener("click", () => closeCamera());
  $("camAlbumBtn").addEventListener("click", () => {
    closeCamera(true);
    $("exFileInput").click();
  });
  $("camSideToggle").addEventListener("click", () => {
    flushCamBuffer();
    camPagesPerStudent = camPagesPerStudent === 2 ? 1 : 2;
    updateCamLabels();
    $("camStatus").textContent = camPagesPerStudent === 2 ? "已切正反双面：请先拍【正面】" : "已切单面模式：每拍 1 张算 1 位同学";
  });
  $("camAutoToggle").addEventListener("click", () => {
    camAuto = !camAuto;
    $("camAutoToggle").textContent = `自动：${camAuto ? "开" : "关"}`;
  });
  $("camShutterBtn").addEventListener("click", captureOneFrame);

  async function captureOneFrame() {
    const v = $("camVideo");
    if (!v.videoWidth) return toast("相机尚未就绪");
    const c = document.createElement("canvas");
    c.width = v.videoWidth;
    c.height = v.videoHeight;
    c.getContext("2d").drawImage(v, 0, 0);
    const flash = $("camFlash");
    flash.classList.add("on");
    setTimeout(() => flash.classList.remove("on"), 60);
    const blob = await OMR.canvasToBlob(c, "image/jpeg", 0.9);
    const pps = camPagesPerStudent >= 2 ? camPagesPerStudent : 1;
    if (pps >= 2) {
      camPageBuf.push(blob);
      if (camPageBuf.length < pps) {
        updateCamLabels();
        $("camStatus").textContent =
          pps === 2
            ? "✓ 正面已拍！请翻到【反面】继续拍"
            : `✓ 已拍第 ${camPageBuf.length}/${pps} 页，请继续拍下一页`;
      } else {
        const blobs = [...camPageBuf];
        camPageBuf = [];
        camCount++;
        updateCamLabels();
        $("camStatus").textContent = `✓ 第 ${camCount} 位正反面已入队列！请换下一位【正面】`;
        Pipeline.addSubmissions(hubExam.id, [{ blobs }]);
      }
    } else {
      camCount++;
      updateCamLabels();
      $("camStatus").textContent = `已拍第 ${camCount} 份，后台识别中… 请换下一张`;
      Pipeline.addPhotos(hubExam.id, [blob]);
    }
  }

  function cameraTick(ts) {
    if (!$("cameraOverlay").classList.contains("open")) return;
    const v = $("camVideo");
    const draw = $("camDraw");
    if (hubExam?.mode === "sheet" && camCvReady && v.videoWidth && ts - camLastCheck > 180) {
      camLastCheck = ts;
      const scale = 420 / v.videoWidth;
      camProbe.width = 420;
      camProbe.height = Math.round(v.videoHeight * scale);
      camProbe.getContext("2d").drawImage(v, 0, 0, camProbe.width, camProbe.height);
      const found = OMR.findMarkers(camProbe, 420);

      draw.width = draw.clientWidth || v.clientWidth;
      draw.height = draw.clientHeight || v.clientHeight;
      const ctx = draw.getContext("2d");
      ctx.clearRect(0, 0, draw.width, draw.height);

      if (found.ok) {
        // 计算 video object-fit: cover 的映射
        const vr = v.videoWidth / v.videoHeight;
        const dr = draw.width / draw.height;
        const s = dr > vr ? draw.width / camProbe.width : draw.height / camProbe.height;
        const ox = (draw.width - camProbe.width * s) / 2;
        const oy = (draw.height - camProbe.height * s) / 2;
        ctx.strokeStyle = "#2fd3be";
        ctx.lineWidth = 3;
        ctx.beginPath();
        found.points.forEach((p, i) => {
          const x = p.x * s + ox;
          const y = p.y * s + oy;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.closePath();
        ctx.stroke();

        if (camAuto && ts > camCooldownUntil) {
          const drift = camLastQuad
            ? Math.max(...found.points.map((p, i) => Math.hypot(p.x - camLastQuad[i].x, p.y - camLastQuad[i].y)))
            : 999;
          camStable = drift < 8 ? camStable + 1 : 1;
          camLastQuad = found.points;
          if (camStable >= 5) {
            camStable = 0;
            camLastQuad = null;
            camCooldownUntil = ts + 2500;
            captureOneFrame();
          } else {
            $("camStatus").textContent = `已锁定四角，保持不动… (${camStable}/5)`;
          }
        }
      } else {
        camStable = 0;
        camLastQuad = null;
        if (ts > camCooldownUntil) {
          $("camStatus").textContent = found.count ? `已找到 ${found.count}/4 个定位块，请调整角度` : "请将答题卡四角黑块完整放入镜头";
        }
      }
    }
    camLoopId = requestAnimationFrame(cameraTick);
  }

  // ================= 单卷复核 =================
  let revExam = null;
  let revSub = null;
  let revSubs = [];
  let revFilter = "all";
  let revBlobUrls = [];
  let revPageIdx = 0;

  function revokeRevUrls() {
    revBlobUrls.forEach((u) => URL.revokeObjectURL(u));
    revBlobUrls = [];
  }

  async function renderReview(examId, subId) {
    revokeRevUrls();
    revPageIdx = 0;
    revExam = await Store.getExam(examId);
    if (!revExam) return go("home");
    revSubs = await Store.getSubmissions(examId);
    revSub = revSubs.find((s) => s.id === subId);
    if (!revSub) return go("exam", examId);

    const idx = revSubs.indexOf(revSub);
    $("revTitle").textContent = `答卷 ${idx + 1}/${revSubs.length}`;
    $("revTotalBadge").textContent = `${revSub.total ?? 0} / ${revSub.full ?? 0}`;
    $("revName").value = revSub.name || "";
    $("revSid").value = revSub.studentId || "";

    const err = $("revErrBanner");
    if (revSub.error || revSub.note) {
      err.style.display = "block";
      err.textContent = revSub.error || revSub.note;
    } else err.style.display = "none";

    const docBox = $("revTextDoc");
    if (revSub.studentText) {
      docBox.style.display = "block";
      docBox.textContent = `📄 学生电子答卷原文（${revSub.sourceFileName || "文档"}）：\n\n${revSub.studentText}`;
    } else {
      docBox.style.display = "none";
    }

    await drawReviewPreview();
    await renderReviewQuestions();
  }

  async function drawReviewPreview() {
    const wrap = $("revPreviewWrap");
    const pager = $("revPagePager");
    const pages = revSub.warpedId ? [revSub.warpedId] : revSub.pageIds && revSub.pageIds.length ? revSub.pageIds : revSub.photoId ? [revSub.photoId] : [];
    if (!pages.length) {
      wrap.style.display = "none";
      return;
    }
    revPageIdx = Math.max(0, Math.min(pages.length - 1, revPageIdx));
    pager.style.display = pages.length > 1 ? "flex" : "none";
    $("revPageInfo").textContent =
      pages.length === 2
        ? revPageIdx === 0
          ? "正面 (第 1 / 2 页)"
          : "反面 (第 2 / 2 页)"
        : `第 ${revPageIdx + 1} / ${pages.length} 页`;
    const blob = await Store.getImage(pages[revPageIdx]);
    if (!blob) {
      wrap.style.display = "none";
      return;
    }
    wrap.style.display = "block";
    const imgCanvas = await OMR.toCanvas(blob, 1400);
    const canvas = $("revCanvas");
    canvas.width = imgCanvas.width;
    canvas.height = imgCanvas.height;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(imgCanvas, 0, 0);

    // 仅在矫正图上画标注
    if (revSub.warpedId && revExam.mode === "sheet") {
      const L = Layout.computeLayout(revExam);
      const scale = canvas.width / Layout.canonicalSize().width;
      const PX = Layout.PX_PER_MM * scale;
      ctx.lineWidth = Math.max(2, 2.6 * scale);

      L.objective.forEach((q) => {
        const r = revSub.results?.[q.no];
        if (!r) return;
        const rad = (L.objBubbleD * 0.65) * PX;
        const key = q.type === "tf" ? Grader.normTF(revExam.answers?.[q.no]) : Grader.normChoice(revExam.answers?.[q.no]);
        const ans = q.type === "tf" ? Grader.normTF(r.answer) : Grader.normChoice(r.answer);
        q.bubbles.forEach((b) => {
          const picked = ans.includes(b.opt);
          const right = key.includes(b.opt);
          if (picked && right) {
            strokeCircle(ctx, b.x * PX, b.y * PX, rad, "#2fae60");
          } else if (picked && !right) {
            strokeCircle(ctx, b.x * PX, b.y * PX, rad, "#e5484d");
          } else if (!picked && right) {
            strokeCircle(ctx, b.x * PX, b.y * PX, rad, "#2fae60", 0.45);
          }
        });
        if (r.needsReview || r.status === "doubt") {
          const xs = q.bubbles.map((b) => b.x * PX);
          const y = q.labelY * PX;
          ctx.strokeStyle = "#e8791a";
          ctx.strokeRect(Math.min(...xs) - rad, y - rad, Math.max(...xs) - Math.min(...xs) + rad * 2, rad * 2);
        }
      });

      L.boxes.forEach((b) => {
        const r = revSub.results?.[b.no];
        if (!r) return;
        ctx.strokeStyle = r.needsReview ? "#e8791a" : r.correct ? "#2fae60" : r.partial ? "#d7a216" : "#e5484d";
        ctx.strokeRect(b.x * PX, b.y * PX, b.w * PX, b.h * PX);
      });
    }
  }

  function strokeCircle(ctx, x, y, r, color, alpha = 1) {
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = color;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  async function renderReviewQuestions() {
    const qs = Layout.expandQuestions(revExam);
    const wrap = $("revQList");
    wrap.innerHTML = "";
    for (const q of qs) {
      const r = revSub.results?.[q.no] || { answer: "", status: "pending", score: 0, max: q.score };
      const flagged = r.needsReview || r.correct === false || r.status === "error";
      if (revFilter === "flag" && !flagged) continue;

      const info = Layout.TYPE_INFO[q.type];
      const div = document.createElement("div");
      div.className = "q-review" + (r.needsReview ? " flag" : "");

      const statusBadge = r.needsReview
        ? `<span class="badge badge-warn">待复核</span>`
        : r.correct === true
          ? `<span class="badge badge-ok">正确</span>`
          : r.partial
            ? `<span class="badge badge-warn">部分得分</span>`
            : `<span class="badge badge-err">错误/0分</span>`;

      let cropHtml = "";
      if (!info.objective && revSub.crops?.[q.no]) {
        const blob = await Store.getImage(revSub.crops[q.no]);
        if (blob) {
          const url = URL.createObjectURL(blob);
          revBlobUrls.push(url);
          cropHtml = `<img class="crop-img" src="${url}" alt="第${q.no}题手写原图" />`;
        }
      }

      let editHtml = "";
      if (info.objective) {
        const labels = Layout.optionLabels(q);
        const cur = q.type === "tf" ? Grader.normTF(r.answer) : Grader.normChoice(r.answer);
        editHtml = `
          <div class="hint">标准答案：<b>${esc(q.type === "tf" ? (Grader.normTF(q.answer) === "T" ? "√" : "×") : q.answer || "未设")}</b> · 识别：${esc(r.answer || "空")}</div>
          <div class="opt-pills" style="margin-top:8px" data-q="${q.no}">
            ${labels
              .map((opt) => {
                const txt = q.type === "tf" ? (opt === "T" ? "√" : "×") : opt;
                return `<button type="button" class="opt-pill ${cur.includes(opt) ? "active" : ""}" data-opt="${opt}">${txt}</button>`;
              })
              .join("")}
          </div>
        `;
      } else {
        const confTxt = r.confidence != null ? ` · 置信度 ${Math.round(r.confidence * 100)}%` : "";
        const stemHtml = q.questionText ? `<div class="q-stem"><b>题目：</b>${esc(q.questionText)}</div>` : "";
        const bdHtml =
          Array.isArray(r.breakdown) && r.breakdown.length
            ? `<div class="breakdown-list">${r.breakdown
                .map(
                  (bd) => `
              <div class="bd-item">
                <div class="bd-head">
                  <span class="bd-dot ${bd.hit ? "hit" : "miss"}"></span>
                  <span>${esc(bd.criterion)}</span>
                  <div class="spacer"></div>
                  <span>${bd.score}${bd.max ? "/" + bd.max : ""}分</span>
                </div>
                ${bd.evidence ? `<div class="bd-ev">${esc(bd.evidence)}</div>` : ""}
              </div>`,
                )
                .join("")}</div>`
            : "";
        const txtField =
          q.type === "essay"
            ? `<textarea class="field" data-txt="${q.no}" placeholder="识别到的手写作答（可手动更正）">${esc(r.answer || "")}</textarea>`
            : `<input type="text" data-txt="${q.no}" value="${esc(r.answer || "")}" placeholder="识别到的学生作答（可手动更正）" />`;
        editHtml = `
          ${stemHtml}
          ${cropHtml}
          <div class="hint">参考答案：<b>${esc(q.answer || "未设")}</b>${confTxt}</div>
          ${q.rubric ? `<div class="hint">评分要点：${esc(q.rubric)}</div>` : ""}
          ${bdHtml}
          ${r.reason ? `<div class="hint" style="color:var(--text-primary);margin-top:6px">AI 评语：${esc(r.reason)}</div>` : ""}
          <div class="form-row" style="margin-top:8px;margin-bottom:4px">
            ${txtField}
          </div>
          <div class="score-quick" data-sq="${q.no}">
            <button type="button" class="btn btn-err-soft btn-xs" data-set="0">✗ 0分</button>
            ${q.score >= 2 ? `<button type="button" class="btn btn-secondary btn-xs" data-set="${Grader.round2(q.score / 2)}">½ ${Grader.round2(q.score / 2)}分</button>` : ""}
            <button type="button" class="btn btn-ok-soft btn-xs" data-set="${q.score}">✓ ${q.score}分</button>
            <input type="number" step="0.5" min="0" max="${q.score}" data-sc="${q.no}" value="${r.score ?? 0}" />
            ${q.type === "essay" ? `<button type="button" class="btn btn-ghost btn-xs" data-ask="${q.no}">💬 重评</button>` : ""}
          </div>
        `;
      }

      div.innerHTML = `
        <div class="ans-head">
          <span class="ans-no">第 ${q.no} 题</span>
          <span class="ans-type">${info.label}</span>
          ${statusBadge}
          <div class="spacer"></div>
          <b>${r.score ?? 0} / ${q.score}</b>
        </div>
        ${editHtml}
      `;
      wrap.appendChild(div);
    }

    if (!wrap.children.length) {
      wrap.innerHTML = `<div class="empty-box">没有存疑或错题 👍</div>`;
    }

    // 绑定修改事件
    wrap.querySelectorAll(".opt-pills[data-q]").forEach((box) => {
      const no = Number(box.dataset.q);
      const q = qs.find((x) => x.no === no);
      box.addEventListener("click", async (e) => {
        const btn = e.target.closest(".opt-pill");
        if (!btn) return;
        const opt = btn.dataset.opt;
        const r = revSub.results[no];
        if (q.type === "multi") {
          const set = new Set(Grader.normChoice(r.answer || "").split("").filter(Boolean));
          if (set.has(opt)) set.delete(opt);
          else set.add(opt);
          r.answer = [...set].sort().join("");
        } else {
          r.answer = r.answer === opt ? "" : opt;
        }
        r.status = r.answer ? "ok" : "blank";
        r.manualScore = undefined;
        await saveReviewChange();
      });
    });

    wrap.querySelectorAll("[data-txt]").forEach((inp) => {
      inp.addEventListener("change", async () => {
        const r = revSub.results[inp.dataset.txt];
        r.answer = inp.value.trim();
        r.status = r.answer ? "ok" : "blank";
        r.confidence = 1;
        r.manualScore = undefined;
        await saveReviewChange();
      });
    });

    wrap.querySelectorAll(".score-quick").forEach((box) => {
      const no = Number(box.dataset.sq);
      box.addEventListener("click", async (e) => {
        const ask = e.target.closest("[data-ask]");
        if (ask) {
          openCmdModal(`请重新评估第 ${no} 题：`);
          return;
        }
        const btn = e.target.closest("[data-set]");
        if (!btn) return;
        revSub.results[no].manualScore = Number(btn.dataset.set);
        await saveReviewChange();
      });
      box.querySelector("input[data-sc]").addEventListener("change", async (e) => {
        revSub.results[no].manualScore = Number(e.target.value);
        await saveReviewChange();
      });
    });
  }

  async function saveReviewChange() {
    Pipeline.regrade(revExam, revSub);
    await Store.saveSubmission(revSub);
    $("revTotalBadge").textContent = `${revSub.total} / ${revSub.full}`;
    await drawReviewPreview();
    await renderReviewQuestions();
  }

  $("revName").addEventListener("change", async () => {
    revSub.name = $("revName").value.trim();
    await Store.saveSubmission(revSub);
  });
  $("revSid").addEventListener("change", async () => {
    revSub.studentId = $("revSid").value.trim();
    const roster = Pipeline.parseRoster(revExam.roster);
    if (roster[revSub.studentId] && !revSub.name) {
      revSub.name = roster[revSub.studentId];
      $("revName").value = revSub.name;
    }
    await Store.saveSubmission(revSub);
  });
  $("revFilterSeg").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-rf]");
    if (!b) return;
    revFilter = b.dataset.rf;
    document.querySelectorAll("#revFilterSeg button").forEach((x) => x.classList.toggle("active", x === b));
    renderReviewQuestions();
  });
  $("revBackBtn").addEventListener("click", () => go("exam", revExam.id));
  $("revAddPageBtn").addEventListener("click", () => $("revAddPageFile").click());
  $("revAddPageFile").addEventListener("change", async (e) => {
    const files = [...e.target.files];
    e.target.value = "";
    if (!files.length || !revSub) return;
    await Pipeline.appendPages(revSub.id, files);
    toast(`已追加 ${files.length} 页反面/续页，正在重新合并评分…`);
    await renderReview(revExam.id, revSub.id);
  });
  $("revRetryBtn").addEventListener("click", async () => {
    await Pipeline.retry(revSub.id);
    toast("已重新加入识别队列");
  });
  $("revRetryLlmBtn").addEventListener("click", async () => {
    if (!LLM.isConfigured()) return toast("请先在设置里配置大模型");
    await Pipeline.retryLlm(revSub.id);
    toast("已重新提交 AI 识别");
  });
  $("revDelBtn").addEventListener("click", async () => {
    if (!confirm("确定删除这份答卷？")) return;
    await Store.deleteSubmission(revSub.id);
    toast("已删除");
    go("exam", revExam.id);
  });
  $("revPrevBtn").addEventListener("click", () => {
    const idx = revSubs.findIndex((s) => s.id === revSub.id);
    if (idx > 0) go("review", `${revExam.id}/${revSubs[idx - 1].id}`);
    else toast("已经是第一份");
  });
  $("revConfirmNextBtn").addEventListener("click", async () => {
    revSub.reviewed = true;
    Pipeline.regrade(revExam, revSub);
    await Store.saveSubmission(revSub);
    revSubs = await Store.getSubmissions(revExam.id);
    const nextReview = revSubs.find((s) => s.id !== revSub.id && s.status === "review");
    if (nextReview) return go("review", `${revExam.id}/${nextReview.id}`);
    const idx = revSubs.findIndex((s) => s.id === revSub.id);
    if (idx + 1 < revSubs.length) return go("review", `${revExam.id}/${revSubs[idx + 1].id}`);
    toast("全部答卷复核完成！");
    go("exam", revExam.id);
  });

  // 多页切换 & 放大查看
  $("revPagePrev").addEventListener("click", (e) => {
    e.stopPropagation();
    if (revPageIdx > 0) {
      revPageIdx--;
      drawReviewPreview();
    }
  });
  $("revPageNext").addEventListener("click", (e) => {
    e.stopPropagation();
    const pages = revSub?.pageIds || [];
    if (revPageIdx + 1 < pages.length) {
      revPageIdx++;
      drawReviewPreview();
    }
  });
  let zoomed = false;
  $("revPreviewWrap").addEventListener("click", () => {
    $("zoomImg").src = $("revCanvas").toDataURL("image/jpeg", 0.92);
    zoomed = false;
    $("zoomImg").style.width = "100%";
    $("zoomToggleScale").textContent = "放大 2x";
    $("zoomModal").classList.add("open");
  });
  $("zoomCloseBtn").addEventListener("click", () => $("zoomModal").classList.remove("open"));
  $("zoomToggleScale").addEventListener("click", () => {
    zoomed = !zoomed;
    $("zoomImg").style.width = zoomed ? "200%" : "100%";
    $("zoomToggleScale").textContent = zoomed ? "还原" : "放大 2x";
  });

  // ================= 统计 =================
  let statExam = null;
  let statSubs = [];

  async function renderStats(examId) {
    statExam = await Store.getExam(examId);
    if (!statExam) return go("home");
    statSubs = await Store.getSubmissions(examId);
    const st = Exporter.computeStats(statExam, statSubs);
    $("stAvg").textContent = st.validCount ? st.avg : "-";
    $("stMax").textContent = st.validCount ? st.max : "-";
    $("stMin").textContent = st.validCount ? st.min : "-";
    $("stPass").textContent = st.validCount ? st.passRate + "%" : "-";

    const list = $("stList");
    list.innerHTML = "";
    const ordered = [...st.perQuestion].sort((a, b) => a.scoreRate - b.scoreRate);
    ordered.forEach((p) => {
      const cls = p.scoreRate < 60 ? "low" : p.scoreRate < 80 ? "mid" : "";
      const topDist = Object.entries(p.dist)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([k, v]) => `${k}:${v}人`)
        .join(" / ");
      const div = document.createElement("div");
      div.className = "stat-row";
      div.innerHTML = `
        <div class="row">
          <b>第 ${p.q.no} 题</b>
          <span class="ans-type" style="margin-left:6px">${Layout.TYPE_INFO[p.q.type].label}</span>
          <div class="spacer"></div>
          <span style="font-size:13px;font-weight:700">得分率 ${p.scoreRate}%</span>
        </div>
        <div class="hint">均分 ${p.avgScore}/${p.q.score} · 满分 ${p.fullHit} 人 · 未答 ${p.blank} 人${topDist ? ` · 分布：${esc(topDist)}` : ""}</div>
        <div class="bar-track"><div class="bar-fill ${cls}" style="width:${p.scoreRate}%"></div></div>
      `;
      list.appendChild(div);
    });
  }
  $("stBackBtn").addEventListener("click", () => go("exam", statExam.id));
  $("stExportXlsBtn").addEventListener("click", () => Exporter.exportExcel(statExam, statSubs));
  $("stExportCsvBtn").addEventListener("click", () => Exporter.exportCsv(statExam, statSubs));

  // ================= 设置 =================
  function renderSettings() {
    const s = Store.getSettings();
    const sel = $("setPreset");
    sel.innerHTML = Object.entries(LLM.PRESETS)
      .map(([k, v]) => `<option value="${k}" ${k === s.llmPreset ? "selected" : ""}>${v.name}</option>`)
      .join("");
    $("setSchool").value = s.schoolName || "";
    $("setBaseUrl").value = s.llmBaseUrl || "";
    $("setModel").value = s.llmModel || "";
    $("setApiKey").value = s.llmApiKey || "";
    $("setConcurrency").value = s.llmConcurrency || 2;
    $("setUseProxy").checked = !!s.llmUseProxy;
    $("setFillThr").value = s.fillThreshold ?? 0.42;
    $("setDoubtMargin").value = s.doubtMargin ?? 0.12;
    $("setTestResult").textContent = "";
  }

  $("setPreset").addEventListener("change", () => {
    const p = LLM.PRESETS[$("setPreset").value];
    if (p && p.baseUrl) {
      $("setBaseUrl").value = p.baseUrl;
      $("setModel").value = p.model;
    }
  });

  function readSettingsForm() {
    return {
      schoolName: $("setSchool").value.trim(),
      llmPreset: $("setPreset").value,
      llmBaseUrl: $("setBaseUrl").value.trim(),
      llmModel: $("setModel").value.trim(),
      llmApiKey: $("setApiKey").value.trim(),
      llmConcurrency: Math.max(1, Math.min(6, parseInt($("setConcurrency").value, 10) || 2)),
      llmUseProxy: $("setUseProxy").checked,
      fillThreshold: Math.max(0.2, Math.min(0.8, Number($("setFillThr").value) || 0.42)),
      doubtMargin: Math.max(0.02, Math.min(0.3, Number($("setDoubtMargin").value) || 0.12)),
    };
  }

  $("setSaveBtn").addEventListener("click", () => {
    Store.saveSettings(readSettingsForm());
    toast("设置已保存");
    go("home");
  });

  $("setTestLlmBtn").addEventListener("click", async () => {
    const cfg = readSettingsForm();
    const out = $("setTestResult");
    out.textContent = "正在测试连接…";
    try {
      const r = await LLM.testConnection(cfg);
      out.textContent = `✓ 连接成功（${r.ms}ms），模型回复：${r.reply}`;
    } catch (e) {
      out.textContent = "✗ " + (e.message || e);
    }
  });

  $("setClearBtn").addEventListener("click", async () => {
    if (!confirm("确定清空全部本地试卷、答卷和照片吗？此操作不可撤销。")) return;
    await Store.clearAll();
    toast("本地数据已清空");
    go("home");
  });

  // ================= AI 阅卷指令对话框 =================
  let cmdBusy = false;

  async function currentCmdContext() {
    let examId = null;
    if (route.name === "exam") examId = hubExam?.id || route.param;
    else if (route.name === "review") examId = revExam?.id || route.param.split("/")[0];
    else if (route.name === "answers") examId = ansExam?.id || route.param;
    else if (route.name === "stats") examId = statExam?.id || route.param;
    const exam = examId ? await Store.getExam(examId) : null;
    const sub = route.name === "review" && revSub ? await Store.getSubmission(revSub.id) : null;
    return { exam, sub };
  }

  async function openCmdModal(prefill = "") {
    const { exam, sub } = await currentCmdContext();
    if (!exam) return toast("请先打开一份试卷");
    $("cmdCtxLabel").textContent = sub
      ? `当前答卷 · ${sub.name || "未命名"}（${sub.total ?? 0}/${sub.full ?? 0}分）`
      : `当前试卷 · ${exam.title}`;
    renderCmdPromptBar(exam);
    renderCmdMessages(exam);
    renderCmdChips(!!sub);
    $("cmdModal").classList.add("open");
    if (prefill) {
      $("cmdInput").value = prefill;
      $("cmdInput").focus();
    }
  }

  function closeCmdModal() {
    $("cmdModal").classList.remove("open");
  }

  function renderCmdPromptBar(exam) {
    const bar = $("cmdActivePrompt");
    if (exam.customPrompt) {
      bar.style.display = "block";
      bar.innerHTML = `<b>当前全局评分指令：</b>${esc(exam.customPrompt)}`;
    } else {
      bar.style.display = "none";
    }
  }

  function renderCmdMessages(exam) {
    const box = $("cmdMsgs");
    box.innerHTML = "";
    const hist = exam.cmdHistory || [];
    if (!hist.length) {
      const welcome = document.createElement("div");
      welcome.className = "cmd-bubble assistant";
      welcome.textContent =
        "你好！你可以直接向我下达阅卷指令，例如：\n" +
        "• 「问答题放宽口径，答出核心意思就给分，错别字不扣分」\n" +
        "• 「把第 12 题评分细则改成 2 个要点各 5 分，并重批全班」\n" +
        "• 「这个学生第 12 题大意正确，改判为 8 分」\n" +
        "• 「总结全班问答题的主要失分原因」";
      box.appendChild(welcome);
    } else {
      hist.forEach((m) => {
        const div = document.createElement("div");
        div.className = "cmd-bubble " + (m.role === "user" ? "user" : "assistant");
        div.textContent = m.text;
        if (Array.isArray(m.applied) && m.applied.length) {
          const log = document.createElement("div");
          log.className = "cmd-actions-log";
          m.applied.forEach((a) => {
            const tag = document.createElement("div");
            tag.className = "cmd-act-tag";
            tag.textContent = "✓ " + a;
            log.appendChild(tag);
          });
          div.appendChild(log);
        }
        box.appendChild(div);
      });
    }
    box.scrollTop = box.scrollHeight;
  }

  function renderCmdChips(inReview) {
    const chips = inReview
      ? [
          "问答题放宽口径，意思相近即给分，并重批当前答卷",
          "错别字不扣分，更新为全局指令",
          "给这位同学写一段简短学习评语",
        ]
      : [
          "问答题放宽口径：意思相近即给分，错别字不扣分",
          "严格按采分点扣分，未提及关键术语不得分",
          "按最新指令重新批改全部答卷",
          "总结全班问答题主要失分点",
        ];
    const wrap = $("cmdChips");
    wrap.innerHTML = "";
    chips.forEach((txt) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "cmd-chip";
      b.textContent = txt;
      b.addEventListener("click", () => {
        $("cmdInput").value = txt;
        sendCmdMessage();
      });
      wrap.appendChild(b);
    });
  }

  async function sendCmdMessage() {
    if (cmdBusy) return;
    const text = $("cmdInput").value.trim();
    if (!text) return;
    if (!LLM.isConfigured()) {
      toast("请先到“设置”里配置大模型接口");
      return;
    }
    const { exam, sub } = await currentCmdContext();
    if (!exam) return;

    cmdBusy = true;
    $("cmdSendBtn").disabled = true;
    $("cmdInput").value = "";

    exam.cmdHistory = [...(exam.cmdHistory || []), { role: "user", text }].slice(-30);
    renderCmdMessages(exam);

    const thinking = document.createElement("div");
    thinking.className = "cmd-bubble assistant";
    thinking.textContent = "正在理解并执行指令…";
    $("cmdMsgs").appendChild(thinking);
    $("cmdMsgs").scrollTop = $("cmdMsgs").scrollHeight;

    try {
      const subs = sub ? [] : await Store.getSubmissions(exam.id);
      // 若在复核页且指令提到看图/重评/某题，附带手写图或整页原图供大模型复看
      const images = [];
      if (sub && /(重评|重看|看图|笔迹|原图|第\s*\d+\s*题)/.test(text)) {
        const m = text.match(/第\s*(\d+)\s*题/);
        const targetNo = m ? Number(m[1]) : null;
        if (targetNo && sub.crops?.[targetNo]) {
          const blob = await Store.getImage(sub.crops[targetNo]);
          if (blob) images.push(await Pipeline.blobToDataUrl(blob));
        } else if (sub.photoId) {
          const blob = await Store.getImage(sub.photoId);
          if (blob) images.push(await Pipeline.blobToDataUrl(blob));
        }
      }

      const res = await LLM.runCommand({
        instruction: text,
        exam,
        sub,
        subs,
        history: exam.cmdHistory.slice(0, -1),
        images,
      });

      const applied = [];
      let examDirty = false;
      let subDirty = false;
      const questions = Layout.expandQuestions(exam);

      for (const act of res.actions || []) {
        if (!act || !act.type) continue;
        if (act.type === "update_prompt" && act.prompt !== undefined) {
          exam.customPrompt = String(act.prompt || "").trim();
          examDirty = true;
          applied.push(exam.customPrompt ? "已更新全局评分指令" : "已清空全局评分指令");
        } else if (act.type === "update_rubric" && act.no) {
          const no = Number(act.no);
          if (act.rubric !== undefined) {
            exam.rubrics = { ...(exam.rubrics || {}), [no]: String(act.rubric).trim() };
            examDirty = true;
            applied.push(`已更新第 ${no} 题评分细则`);
          }
          if (act.answer !== undefined && String(act.answer).trim()) {
            exam.answers = { ...(exam.answers || {}), [no]: String(act.answer).trim() };
            examDirty = true;
            applied.push(`已更新第 ${no} 题参考答案`);
          }
        } else if (act.type === "set_score" && sub && act.no) {
          const no = Number(act.no);
          const q = questions.find((x) => x.no === no);
          if (q) {
            const sc = Math.max(0, Math.min(q.score, Number(act.score) || 0));
            const r = sub.results[no] || (sub.results[no] = { answer: "", status: "ok" });
            r.manualScore = sc;
            if (act.reason) r.reason = String(act.reason);
            subDirty = true;
            applied.push(`已修改第 ${no} 题得分 → ${sc}/${q.score} 分`);
          }
        } else if (act.type === "regrade_current" && sub) {
          if (examDirty) {
            await Store.saveExam(exam);
            examDirty = false;
          }
          await Pipeline.retryLlm(sub.id);
          applied.push("已按最新指令重新提交当前答卷 AI 评分");
        } else if (act.type === "regrade_all") {
          if (examDirty) {
            await Store.saveExam(exam);
            examDirty = false;
          }
          const n = await Pipeline.retryAllLlm(exam.id);
          applied.push(`已按最新指令重批全班 ${n} 份答卷`);
        }
      }

      exam.cmdHistory = [...exam.cmdHistory, { role: "assistant", text: res.reply, applied }].slice(-30);
      await Store.saveExam(exam);

      if (subDirty && sub) {
        Pipeline.regrade(exam, sub);
        await Store.saveSubmission(sub);
      }

      // 同步刷新背后界面
      if (route.name === "exam" && hubExam?.id === exam.id) {
        hubExam = exam;
        await refreshHubList();
      } else if (route.name === "review" && revExam?.id === exam.id && revSub) {
        revExam = exam;
        if (subDirty) revSub = sub;
        await renderReview(exam.id, revSub.id);
      } else if (route.name === "answers" && ansExam?.id === exam.id) {
        await renderAnswers(exam.id);
      }

      renderCmdPromptBar(exam);
      renderCmdMessages(exam);
      if (subDirty && sub) {
        $("cmdCtxLabel").textContent = `当前答卷 · ${sub.name || "未命名"}（${sub.total ?? 0}/${sub.full ?? 0}分）`;
      }
    } catch (e) {
      exam.cmdHistory = [...exam.cmdHistory, { role: "assistant", text: "执行失败：" + (e.message || e) }].slice(-30);
      await Store.saveExam(exam);
      renderCmdMessages(exam);
    } finally {
      cmdBusy = false;
      $("cmdSendBtn").disabled = false;
    }
  }

  $("fabCmdBtn").addEventListener("click", () => openCmdModal());
  $("cmdCloseBtn").addEventListener("click", closeCmdModal);
  $("cmdModal").addEventListener("click", (e) => {
    if (e.target === $("cmdModal")) closeCmdModal();
  });
  $("cmdSendBtn").addEventListener("click", sendCmdMessage);
  $("cmdInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendCmdMessage();
    }
  });
  $("cmdClearBtn").addEventListener("click", async () => {
    const { exam } = await currentCmdContext();
    if (!exam) return;
    exam.cmdHistory = [];
    await Store.saveExam(exam);
    renderCmdMessages(exam);
    toast("对话记录已清空");
  });

  // 启动
  renderRoute();
})();
