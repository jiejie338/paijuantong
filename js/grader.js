/**
 * grader.js - 判分规则（纯代码，结果可复现）
 * 选择 / 判断：与标准答案逐项比对
 * 填空 / 计算：大模型只负责“把手写字认出来”，是否正确由这里的规则判定：
 *   - 文本归一化（全半角、空格、标点、大小写）
 *   - 数值等价（0.5 = 1/2 = 50% = \frac{1}{2}，x=3 与 3 等价）
 *   - 多个可接受答案用 | 分隔
 * 简答：采用大模型按要点给出的参考分，并标记为待复核
 */

(function () {
  const FULL = "０１２３４５６７８９ＡＢＣＤＥＦＧＨＩＪＫＬＭＮＯＰＱＲＳＴＵＶＷＸＹＺａｂｃｄｅｆｇｈｉｊｋｌｍｎｏｐｑｒｓｔｕｖｗｘｙｚ（）．，：；＝＋－／％";
  const HALF = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz().,:;=+-/%";

  function toHalfWidth(s) {
    let out = "";
    for (const ch of s) {
      const i = FULL.indexOf(ch);
      out += i >= 0 ? HALF[i] : ch;
    }
    return out;
  }

  /** 文本归一化：用于填空题严格比对 */
  function normalizeText(s) {
    return toHalfWidth(String(s ?? ""))
      .replace(/[\u2212\u2013\u2014]/g, "-")
      .replace(/[×✕✖]/g, "*")
      .replace(/÷/g, "/")
      .replace(/\$/g, "")
      .replace(/\\left|\\right|\\,|\\;|\\!/g, "")
      .replace(/[\s\u3000]+/g, "")
      .replace(/^[,.;:，。；：、"'“”‘’《》]+|[,.;:，。；：、"'“”‘’!！?？]+$/g, "")
      .replace(/[“”]/g, '"')
      .replace(/[‘’]/g, "'")
      .toLowerCase();
  }

  /** 尝试把字符串解析成数值，失败返回 null */
  function parseNumber(s) {
    let t = normalizeText(s);
    if (!t) return null;
    // 去掉 “x=” “答:” 之类的前缀
    t = t.replace(/^(答|解|结果|得)[:：]?/, "");
    const eq = t.match(/^[a-z\u4e00-\u9fa5]{1,3}=(.+)$/);
    if (eq) t = eq[1];
    // LaTeX 分数
    t = t.replace(/\\[dt]?frac\{([^{}]+)\}\{([^{}]+)\}/g, "($1)/($2)");
    t = t.replace(/\\cdot|\\times/g, "*").replace(/\\div/g, "/");
    t = t.replace(/[{}]/g, "");
    let percent = false;
    if (/%$/.test(t)) {
      percent = true;
      t = t.slice(0, -1);
    }
    // 只允许数字、小数点、正负号、括号、分数线、乘号
    if (!/^[-+0-9.()/*]+$/.test(t)) return null;
    if (!/[0-9]/.test(t)) return null;
    let v;
    try {
      // 受限字符集下的安全求值
      v = Function(`"use strict";return (${t});`)();
    } catch (e) {
      return null;
    }
    if (typeof v !== "number" || !isFinite(v)) return null;
    return percent ? v / 100 : v;
  }

  function numbersEqual(a, b) {
    const tol = Math.max(1e-9, Math.abs(b) * 1e-6);
    return Math.abs(a - b) <= tol;
  }

  function splitAccepted(key) {
    return String(key ?? "")
      .split(/[|｜]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  /**
   * 判断手写答案是否与标准答案一致（严格规则）
   * @returns {{correct:boolean, matched:string|null}}
   */
  function matchText(studentText, key) {
    const accepted = splitAccepted(key);
    const sNorm = normalizeText(studentText);
    if (!sNorm) return { correct: false, matched: null };
    const sNum = parseNumber(studentText);
    for (const a of accepted) {
      if (normalizeText(a) === sNorm) return { correct: true, matched: a };
      const aNum = parseNumber(a);
      if (aNum !== null && sNum !== null && numbersEqual(sNum, aNum)) return { correct: true, matched: a };
    }
    return { correct: false, matched: null };
  }

  /** 规范化选择题答案：去掉非字母、排序、去重 */
  function normChoice(s) {
    return [...new Set(String(s ?? "").toUpperCase().replace(/[^A-F]/g, "").split(""))].sort().join("");
  }
  function normTF(s) {
    const t = String(s ?? "").trim().toUpperCase();
    if (/^(T|√|✓|✔|对|正确|是|Y|TRUE)$/.test(t)) return "T";
    if (/^(F|×|X|✗|✘|错|错误|否|N|FALSE)$/.test(t)) return "F";
    return "";
  }

  /**
   * 给单道客观题判分
   * @param {object} q - 题目（含 type / score / answer）
   * @param {string} student - 学生作答
   * @param {object} opts - 试卷计分规则 {multiRule:'partial'|'strict', partialRatio}
   */
  function scoreObjective(q, student, opts = {}) {
    if (q.type === "tf") {
      const s = normTF(student);
      const k = normTF(q.answer);
      if (!s) return { correct: false, score: 0 };
      return { correct: s === k, score: s === k ? q.score : 0 };
    }
    const s = normChoice(student);
    const k = normChoice(q.answer);
    if (!s || !k) return { correct: false, score: 0 };
    if (q.type === "single") return { correct: s === k, score: s === k ? q.score : 0 };
    // 多选
    if (s === k) return { correct: true, score: q.score };
    const wrongPick = [...s].some((c) => !k.includes(c));
    if (!wrongPick && opts.multiRule !== "strict") {
      const ratio = opts.partialRatio ?? 0.5;
      return { correct: false, partial: true, score: round2(q.score * ratio) };
    }
    return { correct: false, score: 0 };
  }

  const round2 = (x) => Math.round(x * 100) / 100;

  /** 汇总总分 */
  function totalOf(results) {
    return round2(Object.values(results || {}).reduce((s, r) => s + (Number(r.score) || 0), 0));
  }

  function fullMarks(questions) {
    return round2(questions.reduce((s, q) => s + (Number(q.score) || 0), 0));
  }

  window.Grader = {
    normalizeText,
    parseNumber,
    matchText,
    normChoice,
    normTF,
    scoreObjective,
    totalOf,
    fullMarks,
    round2,
    splitAccepted,
  };
})();
