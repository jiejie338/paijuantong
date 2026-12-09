/**
 * storage.js - 本地数据存储
 * 试卷、答卷、图片都存在浏览器 IndexedDB（照片体积大，localStorage 放不下）；
 * 设置项存在 localStorage。所有数据只保存在本机。
 */

(function () {
  const DB_NAME = "ai-exam-grader";
  const DB_VERSION = 1;
  const LS_SETTINGS = "aeg_settings";

  const DEFAULT_SETTINGS = {
    // 大模型（OpenAI 兼容接口）
    llmPreset: "custom",
    llmBaseUrl: "",
    llmApiKey: "",
    llmModel: "",
    llmUseProxy: false, // 通过同源 /api/llm 代理转发（需运行 server.js）
    llmConcurrency: 2,
    // 识别参数
    fillThreshold: 0.42, // 气泡被判为“已涂”的最低涂黑比例
    doubtMargin: 0.12, // 低于此差距的判为“存疑”
    schoolName: "",
  };

  let dbPromise = null;

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("exams")) db.createObjectStore("exams", { keyPath: "id" });
        if (!db.objectStoreNames.contains("submissions")) {
          const s = db.createObjectStore("submissions", { keyPath: "id" });
          s.createIndex("examId", "examId", { unique: false });
        }
        if (!db.objectStoreNames.contains("images")) db.createObjectStore("images", { keyPath: "id" });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  async function tx(store, mode, fn) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const t = db.transaction(store, mode);
      const s = t.objectStore(store);
      let result;
      const r = fn(s);
      if (r && "onsuccess" in r) r.onsuccess = () => (result = r.result);
      t.oncomplete = () => resolve(result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  }

  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

  // ---------- 试卷 ----------
  const getExams = async () => {
    const list = (await tx("exams", "readonly", (s) => s.getAll())) || [];
    return list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  };
  const getExam = (id) => tx("exams", "readonly", (s) => s.get(id));
  const saveExam = async (exam) => {
    exam.updatedAt = Date.now();
    if (!exam.id) exam.id = uid();
    if (!exam.createdAt) exam.createdAt = exam.updatedAt;
    await tx("exams", "readwrite", (s) => s.put(exam));
    return exam;
  };
  const deleteExam = async (id) => {
    const subs = await getSubmissions(id);
    for (const sub of subs) await deleteSubmission(sub.id);
    await tx("exams", "readwrite", (s) => s.delete(id));
  };

  // ---------- 答卷 ----------
  const getSubmissions = async (examId) => {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const t = db.transaction("submissions", "readonly");
      const req = t.objectStore("submissions").index("examId").getAll(examId);
      req.onsuccess = () => resolve((req.result || []).sort((a, b) => a.createdAt - b.createdAt));
      req.onerror = () => reject(req.error);
    });
  };
  const getSubmission = (id) => tx("submissions", "readonly", (s) => s.get(id));
  const saveSubmission = async (sub) => {
    if (!sub.id) sub.id = uid();
    if (!sub.createdAt) sub.createdAt = Date.now();
    sub.updatedAt = Date.now();
    await tx("submissions", "readwrite", (s) => s.put(sub));
    return sub;
  };
  const deleteSubmission = async (id) => {
    const sub = await getSubmission(id);
    if (sub) {
      const imgIds = [
        sub.photoId,
        sub.warpedId,
        sub.nameCropId,
        ...(sub.pageIds || []),
        ...Object.values(sub.crops || {}),
      ].filter(Boolean);
      for (const iid of new Set(imgIds)) await deleteImage(iid);
    }
    await tx("submissions", "readwrite", (s) => s.delete(id));
  };

  // ---------- 图片（Blob） ----------
  const putImage = async (blob, id) => {
    const rec = { id: id || uid(), blob };
    await tx("images", "readwrite", (s) => s.put(rec));
    return rec.id;
  };
  const getImage = async (id) => {
    if (!id) return null;
    const rec = await tx("images", "readonly", (s) => s.get(id));
    return rec ? rec.blob : null;
  };
  const deleteImage = (id) => tx("images", "readwrite", (s) => s.delete(id));

  // ---------- 设置 ----------
  function getSettings() {
    try {
      return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(LS_SETTINGS) || "{}") };
    } catch (e) {
      return { ...DEFAULT_SETTINGS };
    }
  }
  function saveSettings(patch) {
    const merged = { ...getSettings(), ...patch };
    localStorage.setItem(LS_SETTINGS, JSON.stringify(merged));
    return merged;
  }

  async function clearAll() {
    for (const store of ["exams", "submissions", "images"]) {
      await tx(store, "readwrite", (s) => s.clear());
    }
  }

  window.Store = {
    uid,
    getExams,
    getExam,
    saveExam,
    deleteExam,
    getSubmissions,
    getSubmission,
    saveSubmission,
    deleteSubmission,
    putImage,
    getImage,
    deleteImage,
    getSettings,
    saveSettings,
    clearAll,
    DEFAULT_SETTINGS,
  };
})();
