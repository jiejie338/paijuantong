/**
 * sheet.js - 按版面引擎生成可打印的 A4 答题卡
 */

(function () {
  const mm = (v) => v + "mm";
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  function el(page, cls, style, html) {
    const d = document.createElement("div");
    d.className = "abs " + cls;
    Object.entries(style).forEach(([k, v]) => (d.style[k] = typeof v === "number" ? mm(v) : v));
    if (html !== undefined) d.innerHTML = html;
    page.appendChild(d);
    return d;
  }

  /**
   * 渲染答题卡
   * @param {HTMLElement} page - 210mm×297mm 的容器
   * @param {object} exam
   * @param {string} schoolName
   */
  function render(page, exam, schoolName) {
    const L = Layout.computeLayout(exam);
    page.innerHTML = "";

    // 四角定位块 + 方向标记
    L.markers.forEach((p) =>
      el(page, "marker", { left: p.x - L.marker.size / 2, top: p.y - L.marker.size / 2, width: L.marker.size, height: L.marker.size }),
    );
    el(page, "marker", { left: L.orient.x, top: L.orient.y, width: L.orient.size, height: L.orient.size });

    // 标题
    el(
      page,
      "title",
      { left: 32, top: 8.5, width: 146 },
      `${schoolName ? `<div class="school">${esc(schoolName)}</div>` : ""}<div class="exam">${esc(exam.title || "答题卡")}</div>`,
    );

    // 考生信息
    const nb = L.nameBox;
    el(page, "box", { left: nb.x, top: nb.y, width: nb.w, height: nb.h }, `<span class="lbl">姓名</span>`);
    const cb = L.classBox;
    el(page, "box", { left: cb.x, top: cb.y, width: cb.w, height: cb.h }, `<span class="lbl">班级</span>`);
    if (L.idDigits) {
      // 学号涂卡
      el(page, "", { left: 104, top: L.contentTop - 0.5, fontSize: "8pt", fontWeight: "bold" }, "学号");
      el(page, "", { left: 112, top: L.contentTop - 0.3, fontSize: "6.5pt", color: "#555" }, "（左框写数字，右侧涂对应圆圈）");
      for (let d = 0; d < L.idDigits; d++) {
        const y = L.contentTop + 4 + d * L.idRowHeight + L.idRowHeight / 2;
        el(page, "idwrite", { left: 112.5, top: y, width: 6, height: 4.4 });
      }
      L.idBubbles.forEach((b) =>
        el(page, "bubble", { left: b.x, top: b.y, width: L.idBubbleD, height: L.idBubbleD, fontSize: "5.5pt" }, String(b.value)),
      );
      el(page, "box", {
        left: 102,
        top: L.contentTop - 1,
        width: L.contentW + L.marginX - 102,
        height: L.infoH + 1,
        border: "0.25mm solid #999",
      });
    }

    // 客观题
    if (L.objArea) {
      el(page, "sec-title", { left: L.marginX, top: L.objArea.titleY }, "一、选择题 / 判断题（涂卡）");
      const rows = L.objArea.rows;
      for (let r = 5; r < rows; r += 5) {
        el(page, "sep", { left: L.marginX, top: L.objArea.top + r * L.objRowHeight, width: L.contentW, height: 0 });
      }
      L.objective.forEach((q) => {
        el(page, "qlabel", { left: q.labelX, top: q.labelY }, q.no + ".");
        q.bubbles.forEach((b) => {
          const label = q.type === "tf" ? (b.opt === "T" ? "√" : "×") : b.opt;
          el(page, "bubble", { left: b.x, top: b.y, width: L.objBubbleD, height: L.objBubbleD, fontSize: "6.5pt" }, label);
        });
        if (q.type === "multi") {
          const last = q.bubbles[q.bubbles.length - 1];
          el(page, "", { left: last.x + 2.6, top: q.labelY - 1.6, fontSize: "5.5pt", color: "#777" }, "多");
        }
      });
    }

    // 手写作答框
    if (L.hwTitleY !== null) {
      el(page, "sec-title", { left: L.marginX, top: L.hwTitleY }, "二、非选择题（请在框内作答）");
      L.boxes.forEach((b) => {
        const t = Layout.TYPE_INFO[b.type].label.replace("题", "");
        el(page, "box", { left: b.x, top: b.y, width: b.w, height: b.h }, `<span class="lbl"><b>${b.no}.</b> ${t}</span>`);
      });
    }

    // 注意事项放在底部两个定位块之间
    el(
      page,
      "notes",
      { left: 22, top: 279.5, width: 166, height: 9 },
      `<b>注意事项：</b>选择题用 2B 铅笔把圆圈<b>涂满涂黑</b>，改答案要擦干净；判断题 √ 对、× 错；` +
        `非选择题用黑色笔在对应框内作答，超出框外无效；保持卡面平整，拍照时四角黑块要完整入镜。`,
    );

    return L;
  }

  window.SheetRender = { render };

  // 独立页面：根据 ?exam= 参数渲染
  const page = document.getElementById("page");
  if (page && window.Store) {
    const params = new URLSearchParams(location.search);
    const id = params.get("exam");
    const back = document.getElementById("backLink");
    if (back && id) back.href = "index.html#exam:" + id;
    if (id) {
      Store.getExam(id).then((exam) => {
        if (!exam) {
          page.innerHTML = '<p style="padding:20mm">找不到这份试卷</p>';
          return;
        }
        document.title = (exam.title || "答题卡") + " - 答题卡";
        const L = render(page, exam, Store.getSettings().schoolName);
        if (L.overflow) {
          const w = document.getElementById("overflowWarn");
          w.style.display = "";
          w.textContent = "⚠ 题目太多，答题卡超出一页。请回到“编辑试卷”减少题量或调小作答框高度。";
        }
      });
    }
  }
})();
