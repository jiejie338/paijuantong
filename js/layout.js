/**
 * layout.js - 答题卡版面引擎（单位：毫米）
 * 根据试卷结构（题目分组）计算 A4 答题卡上每个元素的位置，
 * 打印页（sheet.html）和识别模块（omr.js）共用同一套坐标，保证“印在哪就读哪”。
 *
 * 基于 LazyOMR (c) 2026 Dilshan-H, MIT License 的版面思路重写扩展：
 * 支持单选 / 多选 / 判断涂卡、学号涂卡、手写作答框（填空 / 计算 / 简答）。
 */

(function () {
  const PAGE = { width: 210, height: 297 };
  const MARKER = { size: 10, inset: 8 }; // 四角实心定位块
  const ORIENT = { size: 5, x: 21, y: 10.5 }; // 方向标记：紧挨左上定位块右侧的小方块
  const MARGIN_X = 12;
  const CONTENT_TOP = 22;
  const CONTENT_BOTTOM = 277;
  const CONTENT_W = PAGE.width - MARGIN_X * 2; // 186

  // 识别用的标准画布分辨率：每毫米 6 像素（A4 → 1260×1782）
  const PX_PER_MM = 6;

  const OBJ = {
    columns: 4,
    rowHeight: 7,
    labelWidth: 8,
    bubbleD: 4.2,
    bubbleGap: 6.6,
  };
  const ID = { rowHeight: 5.2, bubbleD: 3.6, bubbleGap: 7.3, startX: 124 };

  const TYPE_INFO = {
    single: { label: "单选题", objective: true },
    multi: { label: "多选题", objective: true },
    tf: { label: "判断题", objective: true },
    fill: { label: "填空题", objective: false, defaultBox: 12 },
    calc: { label: "计算题", objective: false, defaultBox: 30 },
    essay: { label: "问答题", objective: false, defaultBox: 45 },
  };

  const LETTERS = ["A", "B", "C", "D", "E", "F"];

  function optionLabels(q) {
    if (q.type === "tf") return ["T", "F"];
    return LETTERS.slice(0, Math.max(2, Math.min(5, q.options || 4)));
  }

  /**
   * 把题目分组展开成逐题列表（题号连续编号）
   * @param {object} exam
   * @returns {Array<{no:number,type:string,options:number,score:number,boxHeight:number,answer:any,rubric:string}>}
   */
  function expandQuestions(exam) {
    const list = [];
    let no = 1;
    (exam.sections || []).forEach((sec, si) => {
      const count = Math.max(0, parseInt(sec.count, 10) || 0);
      for (let i = 0; i < count; i++) {
        const info = TYPE_INFO[sec.type] || TYPE_INFO.single;
        list.push({
          no,
          sectionIndex: si,
          type: sec.type,
          options: sec.type === "tf" ? 2 : Math.max(2, Math.min(5, sec.options || 4)),
          score: Number(sec.score) || 0,
          boxHeight: Number(sec.boxHeight) || info.defaultBox || 0,
          questionText: (exam.questionTexts || {})[no] ?? "",
          answer: (exam.answers || {})[no] ?? "",
          rubric: (exam.rubrics || {})[no] ?? "",
        });
        no++;
      }
    });
    return list;
  }

  /**
   * 计算整张答题卡的版面
   * @param {object} exam
   */
  function computeLayout(exam) {
    const questions = expandQuestions(exam);
    const idDigits = Math.max(0, Math.min(10, parseInt(exam.idDigits, 10) || 0));
    const half = MARKER.size / 2;
    const markers = [
      { x: MARKER.inset + half, y: MARKER.inset + half },
      { x: PAGE.width - MARKER.inset - half, y: MARKER.inset + half },
      { x: PAGE.width - MARKER.inset - half, y: PAGE.height - MARKER.inset - half },
      { x: MARKER.inset + half, y: PAGE.height - MARKER.inset - half },
    ];

    // ---- 考生信息区 ----
    const infoH = Math.max(22, idDigits ? 4 + idDigits * ID.rowHeight + 2 : 0);
    const nameBox = { x: MARGIN_X, y: CONTENT_TOP, w: 88, h: 11 };
    const classBox = { x: MARGIN_X, y: CONTENT_TOP + 12.5, w: 88, h: 9 };
    const idBubbles = [];
    for (let d = 0; d < idDigits; d++) {
      const y = CONTENT_TOP + 4 + d * ID.rowHeight + ID.rowHeight / 2;
      for (let v = 0; v <= 9; v++) {
        idBubbles.push({ digit: d, value: v, x: ID.startX + v * ID.bubbleGap, y });
      }
    }

    let y = CONTENT_TOP + infoH + 4;

    // ---- 客观题涂卡区 ----
    const objQs = questions.filter((q) => TYPE_INFO[q.type]?.objective);
    const objective = [];
    let objArea = null;
    if (objQs.length) {
      const titleY = y;
      y += 5;
      const rows = Math.ceil(objQs.length / OBJ.columns);
      const colW = CONTENT_W / OBJ.columns;
      objQs.forEach((q, i) => {
        const col = Math.floor(i / rows);
        const row = i % rows;
        const colLeft = MARGIN_X + col * colW;
        const cy = y + row * OBJ.rowHeight + OBJ.rowHeight / 2;
        const labels = optionLabels(q);
        objective.push({
          no: q.no,
          type: q.type,
          labelX: colLeft + 1,
          labelY: cy,
          bubbles: labels.map((opt, k) => ({
            opt,
            x: colLeft + OBJ.labelWidth + OBJ.bubbleD / 2 + 1 + k * OBJ.bubbleGap,
            y: cy,
          })),
        });
      });
      objArea = { titleY, top: y, rows, bottom: y + rows * OBJ.rowHeight };
      y = objArea.bottom + 4;
    }

    // ---- 手写作答区 ----
    const hwQs = questions.filter((q) => !TYPE_INFO[q.type]?.objective);
    const boxes = [];
    let hwTitleY = null;
    if (hwQs.length) {
      hwTitleY = y;
      y += 5;
      let pendingFill = null; // 填空题两个一行
      hwQs.forEach((q) => {
        const h = Math.max(8, q.boxHeight || TYPE_INFO[q.type].defaultBox);
        if (q.type === "fill") {
          const w = (CONTENT_W - 4) / 2;
          if (pendingFill && pendingFill.h === h) {
            boxes.push({ no: q.no, type: q.type, x: MARGIN_X + w + 4, y: pendingFill.y, w, h });
            y = pendingFill.y + h + 3;
            pendingFill = null;
          } else {
            if (pendingFill) pendingFill = null;
            boxes.push({ no: q.no, type: q.type, x: MARGIN_X, y, w, h });
            pendingFill = { y, h };
            y += h + 3;
          }
        } else {
          pendingFill = null;
          boxes.push({ no: q.no, type: q.type, x: MARGIN_X, y, w: CONTENT_W, h });
          y += h + 3;
        }
      });
    }

    return {
      page: PAGE,
      marker: MARKER,
      markers,
      orient: { ...ORIENT, cx: ORIENT.x + ORIENT.size / 2, cy: ORIENT.y + ORIENT.size / 2 },
      marginX: MARGIN_X,
      contentTop: CONTENT_TOP,
      contentW: CONTENT_W,
      infoH,
      nameBox,
      classBox,
      idDigits,
      idBubbles,
      idBubbleD: ID.bubbleD,
      idStartX: ID.startX,
      idBubbleGap: ID.bubbleGap,
      idRowHeight: ID.rowHeight,
      objective,
      objArea,
      objBubbleD: OBJ.bubbleD,
      objRowHeight: OBJ.rowHeight,
      boxes,
      hwTitleY,
      usedBottom: y,
      overflow: y > CONTENT_BOTTOM,
      contentBottom: CONTENT_BOTTOM,
      questions,
    };
  }

  const mmToPx = (mm) => mm * PX_PER_MM;

  window.Layout = {
    PAGE,
    PX_PER_MM,
    TYPE_INFO,
    LETTERS,
    optionLabels,
    expandQuestions,
    computeLayout,
    mmToPx,
    canonicalSize: () => ({ width: Math.round(PAGE.width * PX_PER_MM), height: Math.round(PAGE.height * PX_PER_MM) }),
  };
})();
