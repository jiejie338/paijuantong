/**
 * export.js - 统计分析与成绩单导出（CSV / Excel）
 */

(function () {
  function computeStats(exam, subs) {
    const questions = Layout.expandQuestions(exam);
    const full = Grader.fullMarks(questions);
    const valid = subs.filter((s) => s.status === "done" || s.status === "review");
    const scores = valid.map((s) => Number(s.total) || 0);
    const avg = scores.length ? Grader.round2(scores.reduce((a, b) => a + b, 0) / scores.length) : 0;
    const max = scores.length ? Math.max(...scores) : 0;
    const min = scores.length ? Math.min(...scores) : 0;
    const passLine = full * 0.6;
    const passCount = scores.filter((v) => v >= passLine).length;
    const passRate = scores.length ? Math.round((passCount / scores.length) * 1000) / 10 : 0;

    const perQuestion = questions.map((q) => {
      let fullHit = 0;
      let partialHit = 0;
      let blank = 0;
      let sum = 0;
      const dist = {};
      valid.forEach((s) => {
        const r = s.results?.[q.no];
        if (!r || r.status === "blank" || !String(r.answer || "").trim()) blank++;
        if (r) {
          const sc = Number(r.score) || 0;
          sum += sc;
          if (q.score > 0 && sc >= q.score) fullHit++;
          else if (sc > 0) partialHit++;
          const ans = String(r.answer || "未答").trim() || "未答";
          dist[ans] = (dist[ans] || 0) + 1;
        }
      });
      const n = valid.length || 1;
      const accuracy = valid.length ? Math.round((fullHit / n) * 1000) / 10 : 0;
      const avgScore = valid.length ? Grader.round2(sum / n) : 0;
      const scoreRate = valid.length && q.score > 0 ? Math.round((avgScore / q.score) * 1000) / 10 : 0;
      return { q, fullHit, partialHit, blank, avgScore, accuracy, scoreRate, dist };
    });

    return {
      totalSubs: subs.length,
      validCount: valid.length,
      reviewCount: subs.filter((s) => s.status === "review").length,
      errorCount: subs.filter((s) => s.status === "error").length,
      pendingCount: subs.filter((s) => s.status === "queued" || s.status === "processing" || s.status === "llm").length,
      full,
      avg,
      max,
      min,
      passRate,
      perQuestion,
    };
  }

  function csvCell(v) {
    const s = String(v ?? "");
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function safeFilename(name) {
    return (name || "成绩单").replace(/[\\/:*?"<>|]+/g, "_");
  }

  async function download(blob, filename) {
    // 在 iOS App / 移动端优先使用系统分享面板（可直接存“文件”或发微信）
    const isNative = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
    if (isNative && navigator.share && typeof File !== "undefined") {
      try {
        const file = new File([blob], filename, { type: blob.type || "application/octet-stream" });
        if (!navigator.canShare || navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title: filename });
          return;
        }
      } catch (e) {
        if (e && e.name === "AbortError") return;
      }
    }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(a.href);
      a.remove();
    }, 1000);
  }

  /** 导出 UTF-8 BOM CSV（Excel 打开不乱码） */
  function exportCsv(exam, subs) {
    const questions = Layout.expandQuestions(exam);
    const sorted = [...subs].sort((a, b) => (b.total || 0) - (a.total || 0));
    const header = [
      "排名",
      "姓名",
      "学号",
      "总分",
      "满分",
      "状态",
      ...questions.flatMap((q) => [`第${q.no}题作答`, `第${q.no}题得分`]),
    ];
    const rows = sorted.map((s, idx) => [
      idx + 1,
      s.name || "未命名",
      s.studentId || "",
      s.total ?? 0,
      s.full ?? Grader.fullMarks(questions),
      statusText(s.status),
      ...questions.flatMap((q) => {
        const r = s.results?.[q.no];
        return [r?.answer ?? "", r?.score ?? 0];
      }),
    ]);
    const csv = "\uFEFF" + [header, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n");
    download(new Blob([csv], { type: "text/csv;charset=utf-8" }), `${safeFilename(exam.title)}_成绩单.csv`);
  }

  function xmlEsc(v) {
    return String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  }

  function sheetXml(name, rows) {
    const body = rows
      .map((row, ri) => {
        const cells = row
          .map((cell) => {
            const isNum = typeof cell === "number" && isFinite(cell);
            const style = ri === 0 ? ' ss:StyleID="hdr"' : "";
            return `<Cell${style}><Data ss:Type="${isNum ? "Number" : "String"}">${xmlEsc(cell)}</Data></Cell>`;
          })
          .join("");
        return `<Row>${cells}</Row>`;
      })
      .join("");
    return `<Worksheet ss:Name="${xmlEsc(name)}"><Table>${body}</Table></Worksheet>`;
  }

  /** 导出 Excel（SpreadsheetML .xls，含“成绩明细”和“题目分析”两个工作表） */
  function exportExcel(exam, subs) {
    const questions = Layout.expandQuestions(exam);
    const stats = computeStats(exam, subs);
    const sorted = [...subs].sort((a, b) => (b.total || 0) - (a.total || 0));

    const detailRows = [
      ["排名", "姓名", "学号", "总分", "满分", "状态", ...questions.flatMap((q) => [`第${q.no}题作答`, `第${q.no}题得分`])],
      ...sorted.map((s, idx) => [
        idx + 1,
        s.name || "未命名",
        s.studentId || "",
        Number(s.total) || 0,
        Number(s.full) || stats.full,
        statusText(s.status),
        ...questions.flatMap((q) => {
          const r = s.results?.[q.no];
          return [r?.answer ?? "", Number(r?.score) || 0];
        }),
      ]),
    ];

    const statRows = [
      ["题号", "题型", "满分", "标准答案", "满分人数", "部分得分人数", "未答人数", "满分率(%)", "平均分", "得分率(%)"],
      ...stats.perQuestion.map((p) => [
        p.q.no,
        Layout.TYPE_INFO[p.q.type]?.label || p.q.type,
        p.q.score,
        String(p.q.answer || ""),
        p.fullHit,
        p.partialHit,
        p.blank,
        p.accuracy,
        p.avgScore,
        p.scoreRate,
      ]),
    ];

    const xml =
      `<?xml version="1.0" encoding="UTF-8"?>` +
      `<?mso-application progid="Excel.Sheet"?>` +
      `<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">` +
      `<Styles><Style ss:ID="hdr"><Font ss:Bold="1"/><Interior ss:Color="#E6F4F1" ss:Pattern="Solid"/></Style></Styles>` +
      sheetXml("成绩明细", detailRows) +
      sheetXml("题目分析", statRows) +
      `</Workbook>`;
    download(new Blob([xml], { type: "application/vnd.ms-excel;charset=utf-8" }), `${safeFilename(exam.title)}_成绩单.xls`);
  }

  function statusText(st) {
    return (
      {
        queued: "排队中",
        processing: "识别涂卡",
        llm: "AI 识别中",
        review: "待复核",
        done: "已完成",
        error: "识别失败",
      }[st] || st
    );
  }

  window.Exporter = { computeStats, exportCsv, exportExcel, statusText };
})();
