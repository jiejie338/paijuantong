/**
 * omr.js - 本地图像识别（OpenCV.js）
 * 1. 在照片里找到答题卡四角的实心定位块（支持任意旋转方向的照片）
 * 2. 透视矫正成标准 A4 画布，并做光照归一化（去阴影）
 * 3. 读取客观题 / 学号的涂卡结果
 * 4. 裁切手写作答框，供大模型识别
 *
 * 定位块检测与透视矫正思路源自 LazyOMR (c) 2026 Dilshan-H, MIT License，
 * 本文件在其基础上重写：增加方向自动判别、光照归一化、多选 / 判断 / 学号识别和存疑判定。
 */

(function () {
  let cvPromise = null;

  /** 懒加载 OpenCV.js（优先本地 vendor 文件，失败再走 CDN） */
  function loadCv() {
    if (window.cv && window.cv.Mat) return Promise.resolve();
    if (cvPromise) return cvPromise;
    const sources = ["js/vendor/opencv.js", "https://docs.opencv.org/4.9.0/opencv.js"];
    cvPromise = new Promise((resolve, reject) => {
      const tryLoad = (i) => {
        if (i >= sources.length) {
          cvPromise = null;
          reject(new Error("识别引擎（OpenCV.js）加载失败，请检查网络后重试"));
          return;
        }
        const s = document.createElement("script");
        s.src = sources[i];
        s.async = true;
        s.onload = () => {
          const done = () => resolve();
          if (window.cv && window.cv.Mat) return done();
          if (window.cv instanceof Promise) {
            window.cv.then((m) => {
              window.cv = m;
              done();
            });
          } else if (window.cv) {
            window.cv.onRuntimeInitialized = done;
          } else tryLoad(i + 1);
        };
        s.onerror = () => {
          s.remove();
          tryLoad(i + 1);
        };
        document.head.appendChild(s);
      };
      tryLoad(0);
    });
    return cvPromise;
  }

  /** 把 Blob / File / Image / Canvas 转成画布，并限制最长边 */
  async function toCanvas(src, maxSide = 2600) {
    let bitmap = src;
    if (src instanceof Blob) {
      bitmap = await createImageBitmap(src, { imageOrientation: "from-image" }).catch(async () => {
        const url = URL.createObjectURL(src);
        const img = new Image();
        img.src = url;
        await img.decode();
        URL.revokeObjectURL(url);
        return img;
      });
    }
    const w = bitmap.width || bitmap.videoWidth;
    const h = bitmap.height || bitmap.videoHeight;
    const scale = Math.min(1, maxSide / Math.max(w, h));
    const c = document.createElement("canvas");
    c.width = Math.round(w * scale);
    c.height = Math.round(h * scale);
    c.getContext("2d").drawImage(bitmap, 0, 0, c.width, c.height);
    if (bitmap.close) bitmap.close();
    return c;
  }

  // ---------------- 定位块检测 ----------------

  function collectCandidates(gray, bin, w, h) {
    const contours = new cv.MatVector();
    const hierarchy = new cv.Mat();
    cv.findContours(bin, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
    const minArea = 0.00025 * w * h;
    const maxArea = 0.03 * w * h;
    const out = [];
    for (let i = 0; i < contours.size(); i++) {
      const cnt = contours.get(i);
      const area = cv.contourArea(cnt);
      if (area >= minArea && area <= maxArea) {
        const peri = cv.arcLength(cnt, true);
        const approx = new cv.Mat();
        cv.approxPolyDP(cnt, approx, 0.05 * peri, true);
        const rect = cv.boundingRect(cnt);
        const aspect = rect.width / rect.height;
        const solidity = area / (rect.width * rect.height);
        if (approx.rows === 4 && aspect > 0.6 && aspect < 1.65 && solidity > 0.55 && cv.isContourConvex(approx)) {
          // 实心检查：内部必须大部分是黑的
          const inset = Math.max(1, Math.round(Math.min(rect.width, rect.height) * 0.2));
          const r = new cv.Rect(rect.x + inset, rect.y + inset, Math.max(1, rect.width - 2 * inset), Math.max(1, rect.height - 2 * inset));
          const roi = gray.roi(r);
          const mean = cv.mean(roi)[0];
          roi.delete();
          const m = cv.moments(cnt);
          out.push({ area, mean, cx: m.m10 / m.m00, cy: m.m01 / m.m00, w: rect.width, h: rect.height });
        }
        approx.delete();
      }
      cnt.delete();
    }
    contours.delete();
    hierarchy.delete();
    return out;
  }

  function pickCorners(cands, w, h, pageMean) {
    // 只保留明显比纸面暗的实心方块
    const dark = cands.filter((c) => c.mean < pageMean * 0.55);
    const q = { tl: [], tr: [], br: [], bl: [] };
    dark.forEach((c) => {
      const key = (c.cy < h / 2 ? "t" : "b") + (c.cx < w / 2 ? "l" : "r");
      q[key].push(c);
    });
    const corner = { tl: [0, 0], tr: [w, 0], br: [w, h], bl: [0, h] };
    const best = {};
    for (const k of Object.keys(q)) {
      if (!q[k].length) continue;
      // 面积大、离画面中心远的优先
      const maxA = Math.max(...q[k].map((c) => c.area));
      const big = q[k].filter((c) => c.area > maxA * 0.45);
      big.sort((a, b) => Math.hypot(a.cx - corner[k][0], a.cy - corner[k][1]) - Math.hypot(b.cx - corner[k][0], b.cy - corner[k][1]));
      best[k] = big[0];
    }
    const found = { tl: !!best.tl, tr: !!best.tr, br: !!best.br, bl: !!best.bl };
    const allFound = found.tl && found.tr && found.br && found.bl;
    let ok = allFound;
    if (allFound) {
      const areas = [best.tl, best.tr, best.br, best.bl].map((c) => c.area);
      if (Math.max(...areas) / Math.min(...areas) > 5) ok = false;
    }
    return {
      ok,
      found,
      count: Object.values(found).filter(Boolean).length,
      points: ok ? [best.tl, best.tr, best.br, best.bl].map((c) => ({ x: c.cx, y: c.cy })) : null,
      markerSize: ok ? Math.sqrt(best.tl.area) : 0,
    };
  }

  /**
   * 在画布里寻找四个定位块
   * @param {HTMLCanvasElement} canvas
   * @param {number} searchWidth - 检测时缩放到的宽度（越小越快）
   */
  function findMarkers(canvas, searchWidth = 800) {
    const scale = Math.min(1, searchWidth / canvas.width);
    const small = document.createElement("canvas");
    small.width = Math.round(canvas.width * scale);
    small.height = Math.round(canvas.height * scale);
    small.getContext("2d").drawImage(canvas, 0, 0, small.width, small.height);

    const src = cv.imread(small);
    const gray = new cv.Mat();
    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
    const blurred = new cv.Mat();
    cv.GaussianBlur(gray, blurred, new cv.Size(5, 5), 0);
    const w = gray.cols;
    const h = gray.rows;
    const pageMean = cv.mean(gray)[0] * 1.15;

    let result = null;
    // 方案一：全局 Otsu；方案二：自适应阈值（应对阴影 / 光照不均）
    for (const mode of ["otsu", "adaptive"]) {
      const bin = new cv.Mat();
      if (mode === "otsu") cv.threshold(blurred, bin, 0, 255, cv.THRESH_BINARY_INV + cv.THRESH_OTSU);
      else {
        let block = Math.round(Math.min(w, h) / 6) | 1;
        if (block < 31) block = 31;
        cv.adaptiveThreshold(blurred, bin, 255, cv.ADAPTIVE_THRESH_MEAN_C, cv.THRESH_BINARY_INV, block, 15);
      }
      const cands = collectCandidates(blurred, bin, w, h);
      bin.delete();
      const r = pickCorners(cands, w, h, Math.min(255, pageMean));
      if (!result || r.count > result.count) result = r;
      if (r.ok) {
        result = r;
        break;
      }
    }
    src.delete();
    gray.delete();
    blurred.delete();

    if (result.ok) {
      result.points = result.points.map((p) => ({ x: p.x / scale, y: p.y / scale }));
      result.markerSize /= scale;
    }
    return result;
  }

  // ---------------- 方向判别 + 透视矫正 ----------------

  function applyH(M, x, y) {
    const d = M.data64F;
    const den = d[6] * x + d[7] * y + d[8];
    return { x: (d[0] * x + d[1] * y + d[2]) / den, y: (d[3] * x + d[4] * y + d[5]) / den };
  }

  function meanAt(gray, x, y, r) {
    const x0 = Math.max(0, Math.round(x - r));
    const y0 = Math.max(0, Math.round(y - r));
    const x1 = Math.min(gray.cols, Math.round(x + r));
    const y1 = Math.min(gray.rows, Math.round(y + r));
    if (x1 - x0 < 1 || y1 - y0 < 1) return 255;
    const roi = gray.roi(new cv.Rect(x0, y0, x1 - x0, y1 - y0));
    const m = cv.mean(roi)[0];
    roi.delete();
    return m;
  }

  /**
   * 判断照片里答题卡的朝向：依次假设 4 种旋转，看方向标记（左上角小方块）落点是否为黑
   * @returns {Array<{x,y}>} 按 [左上, 右上, 右下, 左下] 重新排列后的定位块中心
   */
  function orientQuad(gray, points, layout) {
    const mm = layout.markers;
    const dst = cv.matFromArray(4, 1, cv.CV_32FC2, mm.flatMap((p) => [p.x, p.y]));
    let best = null;
    for (let r = 0; r < 4; r++) {
      const rot = [0, 1, 2, 3].map((i) => points[(i + r) % 4]);
      const srcTri = cv.matFromArray(4, 1, cv.CV_32FC2, rot.flatMap((p) => [p.x, p.y]));
      const M = cv.getPerspectiveTransform(dst, srcTri); // 毫米坐标 → 照片坐标
      const c = applyH(M, layout.orient.cx, layout.orient.cy);
      const e = applyH(M, layout.orient.cx + layout.orient.size, layout.orient.cy); // 估算尺度
      const rad = Math.max(2, Math.hypot(e.x - c.x, e.y - c.y) * 0.3);
      const dark = meanAt(gray, c.x, c.y, rad);
      // 对照：方向标记下方同尺寸的空白处
      const ref = applyH(M, layout.orient.cx, layout.orient.cy + 8);
      const light = meanAt(gray, ref.x, ref.y, rad);
      const score = light - dark;
      if (!best || score > best.score) best = { score, rot };
      srcTri.delete();
      M.delete();
    }
    dst.delete();
    return best.rot;
  }

  /**
   * 完整的单张答题卡处理
   * @param {HTMLCanvasElement} canvas - 原始照片
   * @param {object} layout - Layout.computeLayout(exam)
   * @param {object} settings - 识别参数
   */
  function processSheet(canvas, layout, settings) {
    const found = findMarkers(canvas);
    if (!found.ok) {
      const err = new Error(`没有找到答题卡的 4 个定位块（找到 ${found.count}/4），请让整张卡完整入镜、光线均匀后重拍`);
      err.code = "NO_MARKERS";
      throw err;
    }
    const src = cv.imread(canvas);
    const graySrc = new cv.Mat();
    cv.cvtColor(src, graySrc, cv.COLOR_RGBA2GRAY);
    const quad = orientQuad(graySrc, found.points, layout);
    graySrc.delete();

    const PX = Layout.PX_PER_MM;
    const size = Layout.canonicalSize();
    const srcTri = cv.matFromArray(4, 1, cv.CV_32FC2, quad.flatMap((p) => [p.x, p.y]));
    const dstTri = cv.matFromArray(4, 1, cv.CV_32FC2, layout.markers.flatMap((p) => [p.x * PX, p.y * PX]));
    const M = cv.getPerspectiveTransform(srcTri, dstTri);
    const warped = new cv.Mat();
    cv.warpPerspective(src, warped, M, new cv.Size(size.width, size.height), cv.INTER_LINEAR, cv.BORDER_CONSTANT, new cv.Scalar(255, 255, 255, 255));
    src.delete();
    srcTri.delete();
    dstTri.delete();
    M.delete();

    // 光照归一化：用大核膨胀估计纸面背景亮度，再相除，去掉阴影和渐变
    const gray = new cv.Mat();
    cv.cvtColor(warped, gray, cv.COLOR_RGBA2GRAY);
    const small = new cv.Mat();
    cv.resize(gray, small, new cv.Size(Math.round(size.width / 4), Math.round(size.height / 4)), 0, 0, cv.INTER_AREA);
    const kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(15, 15));
    cv.dilate(small, small, kernel);
    cv.GaussianBlur(small, small, new cv.Size(15, 15), 0);
    const bg = new cv.Mat();
    cv.resize(small, bg, new cv.Size(size.width, size.height), 0, 0, cv.INTER_LINEAR);
    const norm = new cv.Mat();
    cv.divide(gray, bg, norm, 255);
    small.delete();
    kernel.delete();
    bg.delete();
    gray.delete();

    const warpedCanvas = document.createElement("canvas");
    cv.imshow(warpedCanvas, warped);
    warped.delete();

    const bubbles = readBubbles(norm, layout, settings);
    norm.delete();

    // 裁切手写区
    const crops = {};
    if (layout.nameBox) crops.name = cropMm(warpedCanvas, layout.nameBox, 0.6);
    layout.boxes.forEach((b) => (crops[b.no] = cropMm(warpedCanvas, b, 0.6)));

    return { warpedCanvas, ...bubbles, crops };
  }

  // ---------------- 涂卡读取 ----------------

  function fillAt(norm, xMm, yMm, dMm) {
    const PX = Layout.PX_PER_MM;
    const half = (dMm * 0.5 * PX) / 2; // 只取圆内中心方块，避开印刷圆圈
    // 在 ±0.5mm 范围内（上下左右）微调，容忍纸张轻微弯曲带来的偏移
    const step = 0.5 * PX;
    const offsets = [[0, 0], [-step, 0], [step, 0], [0, -step], [0, step]];
    let best = 0;
    for (const [dx, dy] of offsets) {
      const m = meanAt(norm, xMm * PX + dx, yMm * PX + dy, half);
      const f = 1 - m / 255;
      if (f > best) best = f;
      if (dx === 0 && dy === 0 && f < 0.04) return f; // 中心几乎全白：直接视为空
    }
    return best;
  }

  function readBubbles(norm, layout, settings) {
    const thr = settings.fillThreshold ?? 0.42;
    const margin = settings.doubtMargin ?? 0.12;

    // 先测所有气泡的原始涂黑度
    const raw = layout.objective.map((q) => q.bubbles.map((b) => fillAt(norm, b.x, b.y, layout.objBubbleD)));
    const idRaw = layout.idBubbles.map((b) => fillAt(norm, b.x, b.y, layout.idBubbleD));
    // 以全卡气泡涂黑度的中位数作为“空白气泡”的基线（印刷字母、纸张底色）
    const all = raw.flat().concat(idRaw).sort((a, b) => a - b);
    const base = all.length ? Math.min(0.3, all[Math.floor(all.length * 0.4)]) : 0;
    const adj = (f) => Math.max(0, (f - base) / (1 - base));

    const objective = {};
    layout.objective.forEach((q, qi) => {
      const fills = q.bubbles.map((b, k) => ({ opt: b.opt, f: adj(raw[qi][k]) }));
      const fillMap = Object.fromEntries(fills.map((x) => [x.opt, +x.f.toFixed(3)]));
      const sorted = [...fills].sort((a, b) => b.f - a.f);
      let answer = "";
      let status = "ok";
      if (q.type === "multi") {
        const marked = fills.filter((x) => x.f >= thr).map((x) => x.opt);
        const unsure = fills.some((x) => x.f >= thr - margin && x.f < thr + margin * 0.5);
        answer = marked.join("");
        status = !marked.length ? (unsure ? "doubt" : "blank") : unsure ? "doubt" : "ok";
      } else {
        const top = sorted[0];
        const second = sorted[1];
        if (top.f < thr - margin) {
          status = "blank";
        } else {
          answer = top.opt;
          if (second.f >= thr) {
            status = "doubt"; // 多涂
            answer = fills.filter((x) => x.f >= thr).map((x) => x.opt).join("");
          } else if (top.f < thr || top.f - second.f < margin) {
            status = "doubt";
          }
        }
      }
      objective[q.no] = { answer, status, fills: fillMap };
    });

    // 学号
    let studentId = "";
    let idStatus = layout.idDigits ? "ok" : "none";
    for (let d = 0; d < layout.idDigits; d++) {
      const row = layout.idBubbles
        .map((b, i) => ({ v: b.value, digit: b.digit, f: adj(idRaw[i]) }))
        .filter((x) => x.digit === d)
        .sort((a, b) => b.f - a.f);
      if (row[0].f < thr - margin) {
        studentId += "?";
        idStatus = "doubt";
      } else {
        studentId += row[0].v;
        if (row[0].f < thr || row[0].f - row[1].f < margin) idStatus = "doubt";
      }
    }
    return { objective, studentId, idStatus, fillBase: base };
  }

  /** 按毫米坐标裁切矫正后的画布，返回新画布 */
  function cropMm(canvas, box, insetMm = 0) {
    const PX = Layout.PX_PER_MM;
    const x = Math.round((box.x + insetMm) * PX);
    const y = Math.round((box.y + insetMm) * PX);
    const w = Math.round((box.w - insetMm * 2) * PX);
    const h = Math.round((box.h - insetMm * 2) * PX);
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    c.getContext("2d").drawImage(canvas, x, y, w, h, 0, 0, w, h);
    return c;
  }

  function canvasToBlob(canvas, type = "image/jpeg", quality = 0.85) {
    return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
  }

  window.OMR = { loadCv, toCanvas, findMarkers, processSheet, cropMm, canvasToBlob };
})();
