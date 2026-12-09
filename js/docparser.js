/**
 * docparser.js - 通用试卷/答案文件解析模块（100% 本地离线）
 * 支持格式：
 *   - 图片（JPG / PNG / WebP 等）
 *   - PDF（本地 pdf.js：提取文字 + 逐页渲染高清图）
 *   - Word（.docx：纯前端 ZIP + XML 解析，零外部依赖）
 *   - 文本（.txt / .md / .csv：自动兼容 UTF-8 与 GB18030）
 */

(function () {
  let pdfjsPromise = null;

  async function loadPdfJs() {
    if (pdfjsPromise) return pdfjsPromise;
    pdfjsPromise = import(new URL("js/vendor/pdf.min.mjs", location.href).href).then((mod) => {
      if (mod.GlobalWorkerOptions) {
        mod.GlobalWorkerOptions.workerSrc = new URL("js/vendor/pdf.worker.min.mjs", location.href).href;
      }
      return mod;
    });
    return pdfjsPromise;
  }

  function extOf(name) {
    const m = String(name || "").toLowerCase().match(/\.([a-z0-9]+)$/);
    return m ? m[1] : "";
  }

  function kindOf(file) {
    const ext = extOf(file.name);
    const mime = String(file.type || "").toLowerCase();
    if (mime === "application/pdf" || ext === "pdf") return "pdf";
    if (ext === "docx" || mime.includes("wordprocessingml")) return "docx";
    if (["txt", "md", "markdown", "csv", "json"].includes(ext) || mime.startsWith("text/")) return "text";
    if (mime.startsWith("image/") || ["jpg", "jpeg", "png", "webp", "bmp", "gif", "heic", "heif"].includes(ext)) return "image";
    return "unknown";
  }

  /** 读取文本文件，自动处理 UTF-8 与中文 Windows GBK/GB18030 */
  async function readTextFile(file) {
    const buf = await file.arrayBuffer();
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(buf);
    } catch {
      try {
        return new TextDecoder("gb18030").decode(buf);
      } catch {
        return new TextDecoder("utf-8").decode(buf);
      }
    }
  }

  /** 纯前端零依赖解析 .docx 文本（ZIP Central Directory + DecompressionStream） */
  async function parseDocx(file) {
    const buf = await file.arrayBuffer();
    const view = new DataView(buf);
    const bytes = new Uint8Array(buf);

    // 从文件末尾找 End of Central Directory (0x06054b50)
    let eocd = -1;
    const minPos = Math.max(0, bytes.length - 65557);
    for (let i = bytes.length - 22; i >= minPos; i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new Error(`文件「${file.name}」不是有效的 .docx 格式`);

    const cdCount = view.getUint16(eocd + 10, true);
    let offset = view.getUint32(eocd + 16, true);
    const dec = new TextDecoder("utf-8");

    let target = null;
    for (let i = 0; i < cdCount; i++) {
      if (view.getUint32(offset, true) !== 0x02014b50) break;
      const method = view.getUint16(offset + 10, true);
      const compSize = view.getUint32(offset + 20, true);
      const nameLen = view.getUint16(offset + 28, true);
      const extraLen = view.getUint16(offset + 30, true);
      const commentLen = view.getUint16(offset + 32, true);
      const localOff = view.getUint32(offset + 42, true);
      const name = dec.decode(bytes.subarray(offset + 46, offset + 46 + nameLen));
      if (name === "word/document.xml") {
        target = { method, compSize, localOff };
        break;
      }
      offset += 46 + nameLen + extraLen + commentLen;
    }
    if (!target) throw new Error(`「${file.name}」中未找到正文内容（word/document.xml）`);

    const lhNameLen = view.getUint16(target.localOff + 26, true);
    const lhExtraLen = view.getUint16(target.localOff + 28, true);
    const dataStart = target.localOff + 30 + lhNameLen + lhExtraLen;
    const raw = bytes.subarray(dataStart, dataStart + target.compSize);

    let xmlBytes;
    if (target.method === 0) {
      xmlBytes = raw;
    } else if (target.method === 8) {
      if (typeof DecompressionStream === "undefined") {
        throw new Error("当前浏览器版本不支持直接解压 .docx，请另存为 PDF 或文本后上传");
      }
      const ds = new DecompressionStream("deflate-raw");
      const stream = new Blob([raw]).stream().pipeThrough(ds);
      xmlBytes = new Uint8Array(await new Response(stream).arrayBuffer());
    } else {
      throw new Error(`不支持的 .docx 压缩方式（${target.method}）`);
    }

    const xml = dec.decode(xmlBytes);
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const paras = [...doc.getElementsByTagName("w:p")];
    const lines = paras
      .map((p) => {
        const texts = [...p.getElementsByTagName("w:t")].map((t) => t.textContent || "");
        return texts.join("").trim();
      })
      .filter(Boolean);
    return lines.join("\n");
  }

  /**
   * 解析 PDF：可提取文本、也可逐页渲染成 JPEG Blob / dataURL
   * @param {File} file
   * @param {{ renderImages?: boolean|'auto', maxPages?: number, scale?: number }} opts
   */
  async function parsePdf(file, { renderImages = "auto", maxPages = 30, scale = 1.8 } = {}) {
    const pdfjs = await loadPdfJs();
    const data = new Uint8Array(await file.arrayBuffer());
    const pdf = await pdfjs.getDocument({ data, disableFontFace: true }).promise;
    const numPages = Math.min(pdf.numPages, maxPages);

    const pageTexts = [];
    for (let i = 1; i <= numPages; i++) {
      const page = await pdf.getPage(i);
      const tc = await page.getTextContent();
      const txt = tc.items.map((it) => it.str || "").join(" ").replace(/\s+/g, " ").trim();
      pageTexts.push(txt);
    }

    const totalChars = pageTexts.reduce((s, t) => s + t.length, 0);
    const needImages = renderImages === true || (renderImages === "auto" && totalChars / Math.max(1, numPages) < 40);

    const pageBlobs = [];
    if (needImages) {
      for (let i = 1; i <= numPages; i++) {
        const page = await pdf.getPage(i);
        const vp = page.getViewport({ scale });
        const c = document.createElement("canvas");
        c.width = Math.round(vp.width);
        c.height = Math.round(vp.height);
        const ctx = c.getContext("2d");
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, c.width, c.height);
        await page.render({ canvasContext: ctx, viewport: vp }).promise;
        const blob = await OMR.canvasToBlob(c, "image/jpeg", 0.88);
        pageBlobs.push(blob);
      }
    }

    return {
      numPages,
      totalPages: pdf.numPages,
      text: pageTexts.map((t, i) => `【第${i + 1}页】\n${t}`).join("\n\n").trim(),
      pageTexts,
      pageBlobs,
    };
  }

  async function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }

  /**
   * 打包一批参考文档（标准答案 / 空白试卷）为 { texts: string[], images: string[] }
   */
  async function extractReferenceFiles(files) {
    const texts = [];
    const images = [];
    for (const file of files) {
      const k = kindOf(file);
      if (k === "text") {
        const t = (await readTextFile(file)).trim();
        if (t) texts.push(`【文件：${file.name}】\n${t}`);
      } else if (k === "docx") {
        const t = (await parseDocx(file)).trim();
        if (t) texts.push(`【文件：${file.name}】\n${t}`);
      } else if (k === "pdf") {
        const r = await parsePdf(file, { renderImages: "auto", maxPages: 20 });
        if (r.pageBlobs.length) {
          for (const b of r.pageBlobs) images.push(await blobToDataUrl(b));
        }
        if (r.text && r.text.replace(/【第\d+页】|\s/g, "").length >= 20) {
          texts.push(`【PDF：${file.name}】\n${r.text}`);
        }
      } else if (k === "image") {
        const c = await OMR.toCanvas(file, 2000);
        const b = await OMR.canvasToBlob(c, "image/jpeg", 0.88);
        images.push(await blobToDataUrl(b));
      } else {
        throw new Error(`暂不支持的文件类型：${file.name}（请上传 图片 / PDF / Word .docx / TXT）`);
      }
    }
    return { texts, images };
  }

  function cleanFileStudentName(name) {
    return String(name || "")
      .replace(/\.[^.]+$/, "")
      .replace(/[-_\s]*(正面|反面|背面|首页|次页|第?\d+页|p\d+|page\d+|\(\d+\)|_\d+)$/i, "")
      .trim();
  }

  /**
   * 解析一批学生答卷文件，转换为标准化待批改条目列表：
   *   [{ fileName, blobs?: Blob[], text?: string }]
   * 支持单面(pagesPerStudent=1)、正反双面(2)、两张正反(4)、全部合并为1份(0)。
   * @param {File[]} files
   * @param {{ pdfMode?: 'per_file'|'per_page', pagesPerStudent?: number }} opts
   */
  async function prepareStudentFiles(files, { pdfMode = "per_file", pagesPerStudent = 1 } = {}) {
    const pps = Math.max(0, parseInt(pagesPerStudent, 10) || 0);
    const items = [];
    const imgBuf = [];

    const flushImages = () => {
      if (!imgBuf.length) return;
      if (pps === 0) {
        items.push({ fileName: cleanFileStudentName(imgBuf[0].name), blobs: imgBuf.map((f) => f) });
      } else {
        for (let i = 0; i < imgBuf.length; i += pps) {
          const group = imgBuf.slice(i, i + pps);
          items.push({ fileName: cleanFileStudentName(group[0].name), blobs: group });
        }
      }
      imgBuf.length = 0;
    };

    for (const file of files) {
      const k = kindOf(file);
      const baseName = file.name.replace(/\.[^.]+$/, "");
      if (k === "image") {
        imgBuf.push(file);
      } else if (k === "pdf") {
        flushImages();
        const r = await parsePdf(file, { renderImages: true, maxPages: 80 });
        if (pdfMode === "per_page") {
          const step = pps >= 2 ? pps : 1;
          for (let i = 0; i < r.pageBlobs.length; i += step) {
            const slice = r.pageBlobs.slice(i, i + step);
            const idx = Math.floor(i / step) + 1;
            items.push({ fileName: `${baseName}-第${idx}份`, blobs: slice });
          }
        } else {
          items.push({ fileName: baseName, blobs: r.pageBlobs });
        }
      } else if (k === "docx") {
        flushImages();
        const t = (await parseDocx(file)).trim();
        if (!t) throw new Error(`答卷「${file.name}」没有可读取的文字内容`);
        items.push({ fileName: baseName, text: t });
      } else if (k === "text") {
        flushImages();
        const t = (await readTextFile(file)).trim();
        if (!t) throw new Error(`答卷「${file.name}」为空`);
        items.push({ fileName: baseName, text: t });
      } else {
        throw new Error(`不支持的答卷文件格式：${file.name}`);
      }
    }
    flushImages();
    return items;
  }

  window.DocParser = {
    kindOf,
    readTextFile,
    parseDocx,
    parsePdf,
    extractReferenceFiles,
    prepareStudentFiles,
  };
})();
