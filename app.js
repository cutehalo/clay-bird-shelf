/**
 * 鸟羽集 · 鸟类粘土收藏架（纯静态 Web 版）
 *
 * 核心特性（与桌面版 100% 像素级对齐）：
 * 1. 模块化 9-Slice 无限堆叠橡木展架（无缝共享层间实木隔板）
 * 2. 4 阶段分层 Canvas 渲染（木架 -> 铭牌 -> 粘土模型与底座阴影 -> 参考线/选框），彻底消除跨层遮挡
 * 3. 预置模型库（models_manifest.json）+ 别名匹配（sticker_aliases.json）+ 按名录粘贴生成
 * 4. 位置微调模式（三组对齐参考线 + 外移四角缩放控制点 + 自适应防吞噬命中 + clay_offsets.json 导入/导出）
 * 5. 离屏 Canvas 高清出图（1600 / 2400 / 3200 px，PNG / JPEG / WebP 一键下载）
 */

const SHELF_SRC_W = 2000;
const SHELF_SRC_H = 500;
const SHELF_TOP_PLANK_H = 40;
const SHELF_REPEAT_START_Y = 40;
const SHELF_REPEAT_H = SHELF_SRC_H - SHELF_REPEAT_START_Y; // 460
const SHELF_INNER_TOP_Y = 63;
const SHELF_SURFACE_FRONT_Y = 460;
const SHELF_LEDGER_STAND_Y = 458;
const SHELF_LEFT_CAP = 110;
const SHELF_RIGHT_CAP = 110;
const SHELF_INNER_LEFT_X = 86;
const SHELF_INNER_RIGHT_X = 1914;

const LS_OFFSETS_KEY = "bird_clay_shelf_offsets_v1";
const LS_PREFS_KEY = "bird_clay_shelf_prefs_v1";
const DEFAULT_FEEDBACK_DOC_URL = "https://f.wps.cn/g/12ppeDmk/";

const DEMO_FALLBACK_NAMES = [
  ["仓鸮", 0.98], ["普通翠鸟", 0.84], ["戴胜", 0.92], ["北长尾山雀", 0.78],
  ["红胁蓝尾鸲", 0.82], ["仙八色鸫", 0.88], ["栗喉蜂虎", 0.90], ["寿带", 0.94],
  ["红嘴蓝鹊", 0.96], ["斑头鸺鹠", 0.90], ["暗绿绣眼鸟", 0.76], ["黄腹山雀", 0.80],
  ["北红尾鸲", 0.83], ["白鹡鸰", 0.85], ["红耳鹎", 0.86], ["大斑啄木鸟", 0.91],
  ["太平鸟", 0.88], ["灰喜鹊", 0.93], ["黑枕黄鹂", 0.90], ["赤红山椒鸟", 0.89],
];

// ---- Normalization & Checklist Parser ----

const LEADING_NUM_RE = /^\s*(?:[\(\[（【]?\d+[\)\]）】]?[\.\、\-\s:：]+|\d+\s+)/;
const TRAILING_COUNT_RE = /(?:[\s\t]+(?:[xX×\*]?\s*\d+\s*(?:只|羽|对|群|ind\.?)?|\(\d+\)|（\d+）)|[xX×\*]\s*\d+)\s*$/;
const FILE_PREFIX_RE = /^\s*\d+[\s_\-\.]+/;
const CN_EXTRACT_RE = /[\u4e00-\u9fff·䴙䴘鹲䴕䴓䳭鸺鹠鹀鹨鹡鸰鹬鸻鳽]+/g;
const PURE_CN_SPACE_RE = /^[\u4e00-\u9fff·䴙䴘鹲䴕䴓䳭鸺鹠鹀鹨鹡鸰鹬鸻鳽\s]+$/;
const IGNORE_HEADERS = new Set(["鸟种", "中文名", "物种", "名称", "数量", "备注", "Species", "Common Name"]);

function normToken(s) {
  return String(s || "")
    .trim()
    .replace(/[\s_\-\.\(\)（）【】\[\]'"]+/g, "")
    .toLowerCase();
}

function parseChecklistText(text, deduplicate = true) {
  const results = [];
  const seen = new Set();
  const rawTokens = String(text || "").split(/[\r\n,，、;；\t]+/);
  for (const raw of rawTokens) {
    let s = raw.trim();
    if (!s) continue;
    s = s.replace(LEADING_NUM_RE, "").trim();
    s = s.replace(TRAILING_COUNT_RE, "").trim();
    s = s.replace(/^[•·\-—*\s]+/, "").trim();
    if (!s) continue;

    let subItems = [s];
    if (s.includes(" ") && PURE_CN_SPACE_RE.test(s)) {
      subItems = s.split(/\s+/).map((t) => t.trim()).filter(Boolean);
    }
    for (const item of subItems) {
      if (/^\d+$/.test(item) || IGNORE_HEADERS.has(item)) continue;
      const key = normToken(item);
      if (deduplicate && seen.has(key)) continue;
      seen.add(key);
      results.push(item);
    }
  }
  return results;
}

// ---- Cancellable Lazy Image Loader with Concurrency Limit ----

function decodeBlobToImage(blob) {
  return new Promise((resolve, reject) => {
    const objUrl = URL.createObjectURL(blob);
    const img = new Image();
    img.decoding = "async";
    img.onload = () => {
      URL.revokeObjectURL(objUrl);
      resolve(img);
    };
    img.onerror = (err) => {
      URL.revokeObjectURL(objUrl);
      reject(err);
    };
    img.src = objUrl;
  });
}

class ImagePool {
  constructor(maxConcurrent = 6) {
    this.maxConcurrent = maxConcurrent;
    this.active = 0;
    this.queue = [];           // [{ filePath, rec }]
    this.inFlight = new Map(); // filePath -> { controller, rec }
    this.cache = new Map();    // filePath -> { status: 'loading'|'ok'|'err', img, promise, resolveFn, pinned, aborted }
    this.onLoaded = null;
  }

  get(filePath) {
    const entry = this.cache.get(filePath);
    if (entry && entry.status === "ok") return entry.img;
    if (!entry) this.request(filePath);
    return null;
  }

  request(filePath, { pinned = false } = {}) {
    const existing = this.cache.get(filePath);
    if (existing) {
      if (pinned) existing.pinned = true;
      return existing.promise;
    }

    let resolveFn;
    const promise = new Promise((resolve) => {
      resolveFn = resolve;
    });
    const rec = {
      status: "loading",
      img: null,
      promise,
      resolveFn,
      pinned: Boolean(pinned),
      aborted: false,
    };
    this.cache.set(filePath, rec);
    this.queue.push({ filePath, rec });
    this._pump();
    return promise;
  }

  /**
   * Immediately abort all non-pinned in-flight HTTP downloads and drop queued items
   * that are NOT in `keepPaths` (or drop all pending items when `keepPaths` is null).
   */
  prunePending(keepPaths = null) {
    // 1. Filter queued requests
    if (this.queue.length > 0) {
      const nextQueue = [];
      for (const item of this.queue) {
        const { filePath, rec } = item;
        if (rec.aborted) continue;
        if (rec.pinned || (keepPaths && keepPaths.has(filePath))) {
          nextQueue.push(item);
        } else {
          rec.aborted = true;
          if (this.cache.get(filePath) === rec) {
            this.cache.delete(filePath);
          }
          rec.resolveFn(null);
        }
      }
      this.queue = nextQueue;
    }

    // 2. Abort in-flight fetch requests for offscreen / previous-order images
    for (const [filePath, flight] of [...this.inFlight.entries()]) {
      const { controller, rec } = flight;
      if (rec.pinned || (keepPaths && keepPaths.has(filePath))) continue;
      rec.aborted = true;
      if (this.cache.get(filePath) === rec) {
        this.cache.delete(filePath);
      }
      this.inFlight.delete(filePath);
      try {
        controller.abort();
      } catch (_) {}
      rec.resolveFn(null);
    }

    // 3. On full view switches (keepPaths === null), also clear cached errors so retries work
    if (!keepPaths) {
      for (const [fp, rec] of [...this.cache.entries()]) {
        if (rec.status === "err") this.cache.delete(fp);
      }
    }

    this._pump();
  }

  cancelPending() {
    this.prunePending(null);
  }

  _pump() {
    while (this.active < this.maxConcurrent && this.queue.length > 0) {
      const { filePath, rec } = this.queue.shift();
      if (rec.aborted || this.cache.get(filePath) !== rec) continue;

      const controller = new AbortController();
      this.inFlight.set(filePath, { controller, rec });
      this.active++;

      (async () => {
        try {
          const resp = await fetch(encodeURI(filePath), { signal: controller.signal });
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const blob = await resp.blob();
          if (rec.aborted) return;

          let img = null;
          if (typeof createImageBitmap === "function") {
            try {
              img = await createImageBitmap(blob);
            } catch (_) {
              img = await decodeBlobToImage(blob);
            }
          } else {
            img = await decodeBlobToImage(blob);
          }

          if (rec.aborted) {
            if (img && typeof img.close === "function") img.close();
            return;
          }

          rec.status = "ok";
          rec.img = img;
          this.inFlight.delete(filePath);
          rec.resolveFn(img);
          if (this.onLoaded) this.onLoaded();
        } catch (err) {
          this.inFlight.delete(filePath);
          if (rec.aborted || (err && err.name === "AbortError")) {
            if (this.cache.get(filePath) === rec) {
              this.cache.delete(filePath);
            }
            rec.resolveFn(null);
          } else {
            rec.status = "err";
            rec.resolveFn(null);
          }
        } finally {
          this.active = Math.max(0, this.active - 1);
          this._pump();
        }
      })();
    }
  }

  async ensureLoaded(filePaths) {
    const unique = [...new Set(filePaths.filter(Boolean))];
    await Promise.all(unique.map((fp) => this.request(fp, { pinned: true })));
  }
}

// ---- Main Application State ----

const state = {
  shelfImg: null,
  manifestModels: [], // [{name, cn, order, family, taxon_idx, file, w, h, crop, aspect, base_x0, base_x1, base_center}]
  manifestOrders: [], // canonical order sequence from manifest
  nameToSci: new Map(),
  exactMap: new Map(),
  normMap: new Map(),
  sciMap: new Map(),

  repoOffsets: {},    // loaded from data/clay_offsets.json
  localOffsets: {},   // persisted in localStorage (overrides repoOffsets)

  baseItems: [],      // unfiltered species list (full library or pasted checklist)
  items: [],          // filtered + sorted displayed species list
  selectedOrder: "ALL",
  sortMode: "order_taxon",
  isFiltered: false,
  lastChecklistText: "",
  cols: 7,
  showNameplates: true,
  varySizes: false,
  minVisibleRows: 3,

  // Edit mode
  editMode: false,
  showGuides: true,
  selectedId: null,
  selectedRect: null,
  selectedSlotW: 120,
  selectedCavityH: 140,
  hoveredId: null,
  hoveredHandle: "",

  // Dragging
  dragging: false,
  dragMode: "", // "move" | "scale"
  dragHandle: "",
  dragSpecies: null,
  dragStartX: 0,
  dragStartY: 0,
  dragOrigOx: 0,
  dragOrigOy: 0,
  dragOrigScale: 1,
  dragAnchorX: 0,
  dragAnchorY: 0,
  dragStartDist: 1,
  dragSlotW: 120,
  dragCavityH: 140,

  // Hit test records from last paint: [{drawRect, slotRect, sp, slotW, cavityH}]
  slotHits: [],
  // Hover progress map (0..1)
  hoverProgress: new Map(),
  rafId: null,
  repaintScheduled: false,

  // Collaborative online feedback doc + in-page multi-select pick mode
  feedbackDocUrl: DEFAULT_FEEDBACK_DOC_URL,
  feedbackPickMode: false,
  feedbackDockCollapsed: false,
  feedbackSelected: [], // [{ key, cnName }]
};

const imagePool = new ImagePool(6);

// ---- DOM Elements ----

const el = {
  viewport: document.getElementById("shelfViewport"),
  canvasHost: document.getElementById("canvasHost"),
  canvas: document.getElementById("shelfCanvas"),
  statBadge: document.getElementById("statBadge"),
  hintLabel: document.getElementById("hintLabel"),
  toast: document.getElementById("toast"),

  btnChecklist: document.getElementById("btnChecklist"),
  btnShowAll: document.getElementById("btnShowAll"),
  btnEditMode: document.getElementById("btnEditMode"),
  btnExport: document.getElementById("btnExport"),
  btnFeedback: document.getElementById("btnFeedback"),
  btnClear: document.getElementById("btnClear"),

  orderFilter: document.getElementById("orderFilter"),
  sortSelect: document.getElementById("sortSelect"),
  colsSlider: document.getElementById("colsSlider"),
  colsVal: document.getElementById("colsVal"),
  chkPlates: document.getElementById("chkPlates"),
  chkVarySizes: document.getElementById("chkVarySizes"),

  editBar: document.getElementById("editBar"),
  selLabel: document.getElementById("selLabel"),
  slX: document.getElementById("slX"),
  valX: document.getElementById("valX"),
  slY: document.getElementById("slY"),
  valY: document.getElementById("valY"),
  slScale: document.getElementById("slScale"),
  valScale: document.getElementById("valScale"),
  btnScaleDown: document.getElementById("btnScaleDown"),
  btnScaleUp: document.getElementById("btnScaleUp"),
  chkFlip: document.getElementById("chkFlip"),
  chkGuides: document.getElementById("chkGuides"),
  btnResetOne: document.getElementById("btnResetOne"),
  btnImportOffsets: document.getElementById("btnImportOffsets"),
  btnExportOffsets: document.getElementById("btnExportOffsets"),
  btnResetAllOffsets: document.getElementById("btnResetAllOffsets"),
  offsetsFileInput: document.getElementById("offsetsFileInput"),

  // Checklist modal
  checklistModal: document.getElementById("checklistModal"),
  checklistLibInfo: document.getElementById("checklistLibInfo"),
  checklistInput: document.getElementById("checklistInput"),
  matchSummary: document.getElementById("matchSummary"),
  missingRow: document.getElementById("missingRow"),
  missingList: document.getElementById("missingList"),
  btnPasteClip: document.getElementById("btnPasteClip"),
  btnFillSample: document.getElementById("btnFillSample"),
  btnClearList: document.getElementById("btnClearList"),
  btnCopyMissing: document.getElementById("btnCopyMissing"),
  chkDedup: document.getElementById("chkDedup"),
  chkKeepMissing: document.getElementById("chkKeepMissing"),
  btnConfirmChecklist: document.getElementById("btnConfirmChecklist"),

  // Export modal
  exportModal: document.getElementById("exportModal"),
  expWidth: document.getElementById("expWidth"),
  expFmt: document.getElementById("expFmt"),
  expStartRow: document.getElementById("expStartRow"),
  expEndRow: document.getElementById("expEndRow"),
  expTotalRowsHint: document.getElementById("expTotalRowsHint"),
  expWall: document.getElementById("expWall"),
  expPlates: document.getElementById("expPlates"),
  exportProgress: document.getElementById("exportProgress"),
  btnConfirmExport: document.getElementById("btnConfirmExport"),

  // Feedback split menu & edge multi-select dock
  feedbackMenuWrap: document.getElementById("feedbackMenuWrap"),
  feedbackMenu: document.getElementById("feedbackMenu"),
  btnFeedbackDirectDoc: document.getElementById("btnFeedbackDirectDoc"),
  btnFeedbackPickMode: document.getElementById("btnFeedbackPickMode"),
  fbPickMenuTitle: document.getElementById("fbPickMenuTitle"),
  fbPickMenuDesc: document.getElementById("fbPickMenuDesc"),

  feedbackDock: document.getElementById("feedbackDock"),
  fbDockCount: document.getElementById("fbDockCount"),
  btnDockCollapse: document.getElementById("btnDockCollapse"),
  btnDockClose: document.getElementById("btnDockClose"),
  fbDockBody: document.getElementById("fbDockBody"),
  fbDockChips: document.getElementById("fbDockChips"),
  fbDockText: document.getElementById("fbDockText"),
  btnDockClear: document.getElementById("btnDockClear"),
  btnDockCopy: document.getElementById("btnDockCopy"),
  btnDockOpenDoc: document.getElementById("btnDockOpenDoc"),
};

let toastTimer = null;
function showToast(msg) {
  el.toast.textContent = msg;
  el.toast.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.add("hidden"), 2200);
}

// ---- Offsets Persistence (data/clay_offsets.json + localStorage) ----

function mergedOffsetsMap() {
  return { ...state.repoOffsets, ...state.localOffsets };
}

function getEffectiveOffset(key, altKey = null) {
  const merged = mergedOffsetsMap();
  const m = merged[key] || (altKey ? merged[altKey] : null);
  if (!m || typeof m !== "object") {
    return { dx: 0, dy: 0, scale: 1.0, flip_x: false };
  }
  return {
    dx: Number(m.dx) || 0,
    dy: Number(m.dy) || 0,
    scale: Number(m.scale) || 1.0,
    flip_x: Boolean(m.flip_x),
  };
}

function saveSpeciesOffset(sp) {
  if (!sp || !sp.offsetKey) return;
  const isDefault =
    Math.abs(sp.offsetX) < 1e-4 &&
    Math.abs(sp.offsetY) < 1e-4 &&
    Math.abs(sp.customScale - 1.0) < 1e-4 &&
    !sp.flipX;

  if (isDefault) {
    // If repo had a non-default override, store explicit zeros in localOffsets so reset sticks
    if (state.repoOffsets[sp.offsetKey]) {
      state.localOffsets[sp.offsetKey] = { dx: 0, dy: 0, scale: 1.0, flip_x: false };
    } else {
      delete state.localOffsets[sp.offsetKey];
    }
  } else {
    state.localOffsets[sp.offsetKey] = {
      dx: Number(sp.offsetX.toFixed(4)),
      dy: Number(sp.offsetY.toFixed(4)),
      scale: Number(sp.customScale.toFixed(3)),
      flip_x: Boolean(sp.flipX),
    };
  }
  try {
    localStorage.setItem(LS_OFFSETS_KEY, JSON.stringify(state.localOffsets));
  } catch (_) {}
}

function buildCleanExportOffsetsObject() {
  const merged = mergedOffsetsMap();
  const out = {};
  for (const [k, rec] of Object.entries(merged)) {
    if (!rec || typeof rec !== "object") continue;
    const dx = Number(rec.dx) || 0;
    const dy = Number(rec.dy) || 0;
    const scale = Number(rec.scale) || 1.0;
    const flip_x = Boolean(rec.flip_x);
    if (Math.abs(dx) < 1e-4 && Math.abs(dy) < 1e-4 && Math.abs(scale - 1.0) < 1e-4 && !flip_x) {
      continue;
    }
    out[k] = {
      dx: Number(dx.toFixed(4)),
      dy: Number(dy.toFixed(4)),
      scale: Number(scale.toFixed(3)),
      flip_x,
    };
  }
  return out;
}

function applyOffsetsToAllItems() {
  const merged = mergedOffsetsMap();
  for (const sp of state.baseItems) {
    const altKey = sp.model && sp.model.cn ? sp.model.cn : null;
    const off = getEffectiveOffset(sp.offsetKey, altKey);
    sp.offsetX = off.dx;
    sp.offsetY = off.dy;
    sp.customScale = off.scale;
    const rawRec = merged[sp.offsetKey] || (altKey ? merged[altKey] : null);
    if (rawRec && "flip_x" in rawRec) {
      sp.flipX = off.flip_x;
    }
  }
}

function savePrefs() {
  try {
    localStorage.setItem(
      LS_PREFS_KEY,
      JSON.stringify({
        cols: state.cols,
        showNameplates: state.showNameplates,
        varySizes: state.varySizes,
        sortMode: state.sortMode,
      })
    );
  } catch (_) {}
}

// ---- Library Indexing & Matching ----

function indexLibrary() {
  state.exactMap.clear();
  state.normMap.clear();
  state.sciMap.clear();

  for (const m of state.manifestModels) {
    const stem = String(m.name || "").trim();
    const cnLabel = String(m.cn || "").trim();
    if (!stem) continue;

    const low = stem.toLowerCase();
    if (!state.exactMap.has(low)) state.exactMap.set(low, m);
    if (cnLabel) {
      const lowCn = cnLabel.toLowerCase();
      if (!state.exactMap.has(lowCn)) state.exactMap.set(lowCn, m);
      const nkCnLabel = normToken(cnLabel);
      if (nkCnLabel && !state.normMap.has(nkCnLabel)) state.normMap.set(nkCnLabel, m);
    }

    const stripped = stem.replace(FILE_PREFIX_RE, "").trim();
    for (const cand of [stem, stripped, cnLabel]) {
      if (!cand) continue;
      const nk = normToken(cand);
      if (nk && !state.normMap.has(nk)) state.normMap.set(nk, m);
      const sci = state.nameToSci.get(nk);
      if (sci && !state.sciMap.has(sci)) state.sciMap.set(sci, m);
    }
    // Also index filename stem directly as scientific key (e.g. "Abroscopus_albogularis")
    const sciDirect = stem.toLowerCase();
    if (!state.sciMap.has(sciDirect)) state.sciMap.set(sciDirect, m);

    const cnMatches = stripped.match(CN_EXTRACT_RE);
    if (cnMatches && cnMatches.length > 0) {
      const cnMain = cnMatches.reduce((a, b) => (b.length > a.length ? b : a), "");
      const nkCn = normToken(cnMain);
      if (nkCn && !state.normMap.has(nkCn)) state.normMap.set(nkCn, m);
      const sci = state.nameToSci.get(nkCn);
      if (sci && !state.sciMap.has(sci)) state.sciMap.set(sci, m);
    }
  }
}

function matchModelByQuery(query) {
  const q = String(query || "").trim();
  if (!q || state.manifestModels.length === 0) return null;

  // 1. Exact stem
  let hit = state.exactMap.get(q.toLowerCase());
  if (hit) return hit;

  // 2. Normalized stem
  const nq = normToken(q);
  hit = state.normMap.get(nq);
  if (hit) return hit;

  // 3. Taxonomy alias (CN / EN / Latin)
  const sci = state.nameToSci.get(nq);
  if (sci) {
    hit = state.sciMap.get(sci);
    if (hit) return hit;
  }

  // 4. Extracted Chinese substring
  const cnMatches = q.match(CN_EXTRACT_RE);
  if (cnMatches && cnMatches.length > 0) {
    const cnMain = cnMatches.reduce((a, b) => (b.length > a.length ? b : a), "");
    const nkCn = normToken(cnMain);
    hit = state.normMap.get(nkCn);
    if (hit) return hit;
    const sciCn = state.nameToSci.get(nkCn);
    if (sciCn) {
      hit = state.sciMap.get(sciCn);
      if (hit) return hit;
    }
  }
  return null;
}

// ---- Item Creation Helpers ----

function makeSpeciesFromModel(model, id, displayName = null, sizeScale = 0.95, defaultFlip = false, origIdx = 0) {
  const offsetKey = model ? model.name : id;
  const cnFallback = model ? (model.cn || model.name) : id;
  const merged = mergedOffsetsMap();
  const off = getEffectiveOffset(offsetKey, model && model.cn ? model.cn : null);
  const rawRec = merged[offsetKey] || (model && model.cn ? merged[model.cn] : null);
  const hasExplicitFlip = Boolean(rawRec && "flip_x" in rawRec);
  return {
    id,
    origIdx,
    cnName: displayName || cnFallback,
    sciName: model && model.cn && model.cn !== model.name ? model.name.replace(/_/g, " ") : "",
    orderCn: (model && model.order) ? model.order : "未分类",
    familyCn: (model && model.family) ? model.family : "",
    taxonIdx: (model && typeof model.taxon_idx === "number") ? model.taxon_idx : 9999999,
    offsetKey,
    model, // null if missing-model slot
    collected: Boolean(model),
    sizeScale,
    flipX: hasExplicitFlip ? off.flip_x : defaultFlip,
    offsetX: off.dx,
    offsetY: off.dy,
    customScale: off.scale,
  };
}

function rebuildOrderFilterOptions() {
  const isEmptyShelf = state.baseItems.length === 0;
  const counts = new Map();
  if (isEmptyShelf) {
    for (const m of state.manifestModels) {
      const o = m.order || "未分类";
      counts.set(o, (counts.get(o) || 0) + 1);
    }
  } else {
    for (const sp of state.baseItems) {
      const o = sp.orderCn || "未分类";
      counts.set(o, (counts.get(o) || 0) + 1);
    }
  }
  const orderRank = new Map(state.manifestOrders.map((o, i) => [o, i]));
  const presentOrders = [...counts.keys()].sort((a, b) => {
    const ra = orderRank.has(a) ? orderRank.get(a) : 999;
    const rb = orderRank.has(b) ? orderRank.get(b) : 999;
    if (ra !== rb) return ra - rb;
    return a.localeCompare(b, "zh-Hans-CN");
  });

  if (state.selectedOrder !== "ALL" && !counts.has(state.selectedOrder)) {
    state.selectedOrder = "ALL";
  }

  el.orderFilter.innerHTML = "";
  const allOpt = document.createElement("option");
  allOpt.value = "ALL";
  allOpt.textContent = isEmptyShelf ? "空白（未加载）" : `全部目 (${state.baseItems.length})`;
  el.orderFilter.appendChild(allOpt);

  for (const ord of presentOrders) {
    const opt = document.createElement("option");
    opt.value = ord;
    opt.textContent = `${ord} (${counts.get(ord)})`;
    el.orderFilter.appendChild(opt);
  }
  el.orderFilter.value = state.selectedOrder;
}

function applyFilterAndSort(resetScroll = false) {
  rebuildOrderFilterOptions();

  const counts = new Map();
  for (const sp of state.baseItems) {
    const o = sp.orderCn || "未分类";
    counts.set(o, (counts.get(o) || 0) + 1);
  }

  let list =
    state.selectedOrder === "ALL"
      ? [...state.baseItems]
      : state.baseItems.filter((sp) => (sp.orderCn || "未分类") === state.selectedOrder);

  if (state.sortMode === "order_taxon") {
    list.sort((a, b) => {
      if (a.taxonIdx !== b.taxonIdx) return a.taxonIdx - b.taxonIdx;
      return a.cnName.localeCompare(b.cnName, "zh-Hans-CN");
    });
  } else if (state.sortMode === "order_count_desc") {
    list.sort((a, b) => {
      const ca = counts.get(a.orderCn || "未分类") || 0;
      const cb = counts.get(b.orderCn || "未分类") || 0;
      if (ca !== cb) return cb - ca;
      if (a.taxonIdx !== b.taxonIdx) return a.taxonIdx - b.taxonIdx;
      return a.cnName.localeCompare(b.cnName, "zh-Hans-CN");
    });
  } else if (state.sortMode === "cn_pinyin") {
    list.sort((a, b) => a.cnName.localeCompare(b.cnName, "zh-Hans-CN"));
  } else {
    list.sort((a, b) => a.origIdx - b.origIdx);
  }

  state.items = list;
  if (state.selectedId && !state.items.some((s) => s.id === state.selectedId)) {
    state.selectedId = state.editMode && state.items.length ? state.items[0].id : null;
  }
  syncEditInspector();
  updateBadges();
  resizeCanvasToContent();
  schedulePaint();
  if (resetScroll) {
    el.viewport.scrollTop = 0;
  }
}

function showEmptyShelf() {
  imagePool.cancelPending();
  state.baseItems = [];
  state.items = [];
  state.selectedOrder = "ALL";
  state.selectedId = null;
  state.isFiltered = false;
  el.btnShowAll.classList.toggle("hidden", state.manifestModels.length === 0);
  applyFilterAndSort(true);
}

function showEntireLibrary(initialOrder = "ALL") {
  imagePool.cancelPending();
  state.isFiltered = false;
  state.selectedOrder = initialOrder || "ALL";
  el.btnShowAll.classList.toggle("hidden", state.selectedOrder === "ALL");
  if (state.manifestModels.length === 0) {
    state.baseItems = [];
  } else if (state.manifestModels.length === 1) {
    seedDemoShowcase(12);
    return;
  } else {
    state.baseItems = state.manifestModels.map((m, idx) =>
      makeSpeciesFromModel(m, `lib_${idx}`, m.cn || m.name, 0.95, false, idx)
    );
  }
  state.selectedId = null;
  applyFilterAndSort(true);
}

function seedDemoShowcase(count = 12) {
  if (state.manifestModels.length === 0) return;
  state.isFiltered = false;
  state.selectedOrder = "ALL";
  el.btnShowAll.classList.toggle("hidden", state.manifestModels.length <= 1);
  const list = [];
  const onlyOne = state.manifestModels.length === 1;
  for (let i = 0; i < count; i++) {
    const m = state.manifestModels[i % state.manifestModels.length];
    const [demoCn, tier] = DEMO_FALLBACK_NAMES[i % DEMO_FALLBACK_NAMES.length];
    const name = onlyOne ? demoCn : (m.cn || m.name);
    const flip = onlyOne && i % 3 === 2;
    const sp = makeSpeciesFromModel(m, `demo_${i}`, name, tier, flip, i);
    if (onlyOne) sp.offsetKey = `demo_${name}`;
    const off = getEffectiveOffset(sp.offsetKey);
    sp.offsetX = off.dx;
    sp.offsetY = off.dy;
    sp.customScale = off.scale;
    list.push(sp);
  }
  state.baseItems = list;
  state.selectedId = state.editMode && list.length ? list[0].id : null;
  applyFilterAndSort(true);
}

// ---- Layout Geometry (Shared by Live Canvas & Offscreen Export!) ----

function rowCount() {
  const n = state.items.length;
  const needed = n > 0 ? Math.ceil(n / Math.max(1, state.cols)) : 1;
  return Math.max(state.minVisibleRows, needed);
}

function computeLayoutMetrics(totalW, includeWallMargin = true) {
  const availW = Math.max(360, totalW);
  let cabinetX = 0;
  let cabinetW = availW;
  let topMargin = 0;

  if (includeWallMargin) {
    const sidePad = Math.max(14, Math.min(110, Math.floor(availW * 0.048)));
    cabinetW = Math.max(330, availW - sidePad * 2);
    cabinetX = Math.floor((availW - cabinetW) / 2);
    topMargin = Math.max(20, Math.round(sidePad * 0.72));
  }

  const approxInnerW = cabinetW * 0.92;
  const slotW = approxInnerW / Math.max(1, state.cols);
  let cavityH = Math.max(96, slotW * 1.18);
  if (totalW <= 1600) {
    cavityH = Math.min(228, cavityH);
  }
  const repeatRowH = Math.round(cavityH / (397.0 / SHELF_REPEAT_H));
  const topPlankH = Math.round(repeatRowH * (SHELF_TOP_PLANK_H / SHELF_REPEAT_H));
  const topRowH = repeatRowH + topPlankH;
  return { cabinetX, cabinetW, topMargin, topRowH, repeatRowH };
}

function totalCanvasHeight(totalW) {
  const { topMargin, topRowH, repeatRowH } = computeLayoutMetrics(totalW, true);
  const rows = rowCount();
  return topMargin + topRowH + Math.max(0, rows - 1) * repeatRowH + 44;
}

// ---- 9-Slice Modular Oak Row Renderer ----

function drawShelfRow9Slice(ctx, cabX, rowY, cabW, rowH, isTopRow) {
  const img = state.shelfImg;
  if (!img) return;
  const srcY = isTopRow ? 0 : SHELF_REPEAT_START_Y;
  const srcH = isTopRow ? SHELF_SRC_H : SHELF_REPEAT_H;
  const scaleY = rowH / srcH;

  const capL = Math.max(12, Math.round(SHELF_LEFT_CAP * scaleY));
  const capR = Math.max(12, Math.round(SHELF_RIGHT_CAP * scaleY));
  const midW = Math.max(1, cabW - capL - capR);
  const srcMidW = SHELF_SRC_W - SHELF_LEFT_CAP - SHELF_RIGHT_CAP;

  // Left vertical stile + inner corner AO
  ctx.drawImage(img, 0, srcY, SHELF_LEFT_CAP, srcH, cabX, rowY, capL, rowH);
  // Middle oak planks + plaster wall
  ctx.drawImage(img, SHELF_LEFT_CAP, srcY, srcMidW, srcH, cabX + capL, rowY, midW, rowH);
  // Right vertical stile + inner corner AO
  ctx.drawImage(img, SHELF_SRC_W - SHELF_RIGHT_CAP, srcY, SHELF_RIGHT_CAP, srcH, cabX + capL + midW, rowY, capR, rowH);

  if (!isTopRow) {
    ctx.save();
    ctx.strokeStyle = "rgba(92, 62, 34, 0.12)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cabX, rowY + 0.5);
    ctx.lineTo(cabX + capL, rowY + 0.5);
    ctx.moveTo(cabX + cabW - capR, rowY + 0.5);
    ctx.lineTo(cabX + cabW, rowY + 0.5);
    ctx.stroke();
    ctx.restore();
  }
}

function drawRoundedRectPath(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w * 0.5, h * 0.5);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function elideText(ctx, text, maxW) {
  if (ctx.measureText(text).width <= maxW) return text;
  let s = text;
  while (s.length > 1 && ctx.measureText(s + "…").width > maxW) {
    s = s.slice(0, -1);
  }
  return s + "…";
}

function cornerHandlesFor(rect) {
  const pad = 4;
  return {
    tl: { x: rect.x - pad, y: rect.y - pad },
    tr: { x: rect.x + rect.w + pad, y: rect.y - pad },
    bl: { x: rect.x - pad, y: rect.y + rect.h + pad },
    br: { x: rect.x + rect.w + pad, y: rect.y + rect.h + pad },
  };
}

// ---- Core 4-Pass Layered Scene Renderer (Live Canvas + HD Export!) ----

function renderScene(ctx, canvasW, canvasH, startRow, endRow, opts = {}) {
  const {
    forExport = false,
    includeWallMargin = true,
    showNameplates = state.showNameplates,
  } = opts;

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  const { cabinetX, cabinetW, topMargin, topRowH, repeatRowH } = computeLayoutMetrics(
    canvasW,
    includeWallMargin
  );
  const items = state.items;
  const numRowsDrawn = endRow - startRow + 1;

  // 0. Warm gallery plaster wall background
  if (includeWallMargin) {
    const wg = ctx.createLinearGradient(0, 0, canvasW, canvasH);
    wg.addColorAt ? null : null;
    wg.addColorStop(0.0, "#EFEAE0");
    wg.addColorStop(0.45, "#E9E2D6");
    wg.addColorStop(1.0, "#DFD7C9");
    ctx.fillStyle = wg;
    ctx.fillRect(0, 0, canvasW, canvasH);
  } else {
    ctx.fillStyle = "#C69E6F";
    ctx.fillRect(0, 0, canvasW, canvasH);
  }

  const totalCabH = forExport
    ? topRowH + Math.max(0, numRowsDrawn - 1) * repeatRowH
    : topRowH + Math.max(0, rowCount() - 1) * repeatRowH;

  // Soft cabinet drop shadow on the wall
  if (includeWallMargin) {
    const scaleSh = Math.max(1.0, canvasW / 1240.0);
    for (const [spread, alpha] of [[16, 0.04], [9, 0.07], [4, 0.12]]) {
      const spPx = spread * scaleSh;
      ctx.fillStyle = `rgba(54, 40, 24, ${alpha})`;
      drawRoundedRectPath(
        ctx,
        cabinetX + 4 - spPx,
        topMargin + 8 - spPx * 0.4,
        cabinetW + spPx * 2,
        totalCabH + spPx * 1.4,
        4
      );
      ctx.fill();
    }
  }

  if (!forExport) {
    state.slotHits = [];
    state.selectedRect = null;
  }

  // Precompute geometry for all rows in range
  const rowGeos = [];
  for (let relIdx = 0; relIdx < numRowsDrawn; relIdx++) {
    const rowIdx = startRow + relIdx;
    const isTop = forExport ? relIdx === 0 : rowIdx === 0;
    const rowH = isTop ? topRowH : repeatRowH;
    const rowY = forExport
      ? (relIdx === 0 ? topMargin : topMargin + topRowH + (relIdx - 1) * repeatRowH)
      : (rowIdx === 0 ? topMargin : topMargin + topRowH + (rowIdx - 1) * repeatRowH);

    const srcY0 = isTop ? 0 : SHELF_REPEAT_START_Y;
    const srcH = isTop ? SHELF_SRC_H : SHELF_REPEAT_H;
    const scaleY = rowH / srcH;

    const innerLeft = cabinetX + SHELF_INNER_LEFT_X * scaleY;
    const innerRight = cabinetX + cabinetW - (SHELF_SRC_W - SHELF_INNER_RIGHT_X) * scaleY;
    const innerW = Math.max(60, innerRight - innerLeft);
    const cavityTop = rowY + (SHELF_INNER_TOP_Y - srcY0) * scaleY;
    const shelfStandY = rowY + (SHELF_LEDGER_STAND_Y - srcY0) * scaleY;
    const frontPlankY = rowY + (SHELF_SURFACE_FRONT_Y - srcY0) * scaleY;
    const frontPlankH = Math.max(10, (SHELF_SRC_H - SHELF_SURFACE_FRONT_Y) * scaleY);
    const cavityH = Math.max(40, shelfStandY - cavityTop);
    const slotW = innerW / state.cols;

    rowGeos.push({
      relIdx,
      rowIdx,
      isTop,
      rowH,
      rowY,
      innerLeft,
      innerRight,
      innerW,
      cavityTop,
      shelfStandY,
      frontPlankY,
      frontPlankH,
      cavityH,
      slotW,
      refTopY: shelfStandY - cavityH * 0.81,
    });
  }

  // ---- PASS 1: Complete Modular Oak Cabinet Background + Edit Background Guides ----
  for (const g of rowGeos) {
    drawShelfRow9Slice(ctx, cabinetX, g.rowY, cabinetW, g.rowH, g.isTop);

    if (!forExport && state.editMode && state.showGuides) {
      ctx.save();
      ctx.strokeStyle = "rgba(46, 134, 114, 0.44)";
      ctx.lineWidth = 1;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(g.innerLeft, g.refTopY);
      ctx.lineTo(g.innerRight, g.refTopY);
      ctx.stroke();

      ctx.strokeStyle = "rgba(46, 134, 114, 0.34)";
      ctx.setLineDash([2, 4]);
      for (let c = 0; c < state.cols; c++) {
        const cx = g.innerLeft + (c + 0.5) * g.slotW;
        ctx.beginPath();
        ctx.moveTo(cx, g.cavityTop + 4);
        ctx.lineTo(cx, g.frontPlankY - 2);
        ctx.stroke();
      }
      ctx.restore();
    }

    if (items.length === 0 && g.rowIdx === 0 && !forExport) {
      ctx.save();
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      const midX = g.innerLeft + g.innerW * 0.5;
      const midY = g.cavityTop + g.cavityH * 0.5;
      ctx.fillStyle = "rgba(116, 98, 78, 0.85)";
      ctx.font = '600 14px "PingFang SC", "Microsoft YaHei UI", sans-serif';
      ctx.fillText(
        "空白木架已就绪 · 点击上方「按名录生成」粘贴鸟类名录即可开始加载",
        midX,
        midY - 10
      );
      ctx.fillStyle = "rgba(140, 122, 102, 0.72)";
      ctx.font = '400 12px "PingFang SC", "Microsoft YaHei UI", sans-serif';
      ctx.fillText(
        "也可在「按目查看」中选择单个目浏览，或点击「显示全部模型」按需加载",
        midX,
        midY + 12
      );
      ctx.restore();
    }
  }

  // ---- PASS 2: Mounted Nameplates on Front Oak Planks ----
  if (showNameplates && items.length > 0) {
    for (const g of rowGeos) {
      const startI = g.rowIdx * state.cols;
      const endI = Math.min(items.length, startI + state.cols);
      const fontSize = Math.max(9, Math.round(g.frontPlankH * 0.54));

      for (let itemIdx = startI; itemIdx < endI; itemIdx++) {
        const sp = items[itemIdx];
        const slotCol = itemIdx - startI;
        const slotCx = g.innerLeft + (slotCol + 0.5) * g.slotW;
        const hProg = forExport || state.editMode ? 0 : (state.hoverProgress.get(sp.id) || 0);

        ctx.save();
        ctx.font = `600 ${fontSize}px "PingFang SC", "Microsoft YaHei UI", sans-serif`;
        const label = sp.collected && sp.model ? sp.cnName : `? ${sp.cnName}`;
        const textW = ctx.measureText(label).width;
        const pillW = Math.min(g.slotW * 0.88, textW + Math.max(14, g.frontPlankH * 0.65));
        const pillH = Math.min(g.frontPlankH * 0.78, fontSize + Math.max(5, g.frontPlankH * 0.20));
        const px = slotCx - pillW * 0.5;
        const py = g.frontPlankY + (g.frontPlankH - pillH) * 0.5;
        const rad = Math.max(3, g.frontPlankH * 0.14);

        const isSelEdit = !forExport && state.editMode && sp.id === state.selectedId;
        if (sp.collected && sp.model) {
          ctx.fillStyle = isSelEdit
            ? "rgba(232, 248, 243, 0.96)"
            : `rgba(251, 246, 236, ${(0.78 + 0.16 * hProg).toFixed(2)})`;
          ctx.strokeStyle = isSelEdit
            ? "#1A8A6F"
            : `rgba(152, 118, 76, ${(0.55 + 0.30 * hProg).toFixed(2)})`;
          ctx.lineWidth = isSelEdit ? 1.3 : 0.9;
        } else {
          ctx.fillStyle = "rgba(242, 234, 222, 0.52)";
          ctx.strokeStyle = "rgba(150, 128, 102, 0.38)";
          ctx.lineWidth = 0.8;
        }
        drawRoundedRectPath(ctx, px, py, pillW, pillH, rad);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = sp.collected && sp.model ? (isSelEdit ? "#155444" : "#3A2B1C") : "rgba(115, 96, 76, 0.72)";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        const displayLabel = elideText(ctx, label, pillW - 8);
        ctx.fillText(displayLabel, slotCx, py + pillH * 0.52);
        ctx.restore();
      }
    }
  }

  // ---- PASS 3: Clay Bird Figurines & Pedestal Contact Shadows (Zero Lower-Row Occlusion!) ----
  let deferredSelectedEntry = null;
  let hoveredTooltip = null;
  let selectedOverlay = null;

  function drawBirdEntry(entry) {
    const { sp, g, slotX, slotCx } = entry;
    const hProg = forExport || state.editMode ? 0 : (state.hoverProgress.get(sp.id) || 0);
    const sizeFactor = (state.varySizes ? sp.sizeScale : 0.93) * sp.customScale;
    const maxBirdH = g.cavityH * 0.87 * sizeFactor;
    const maxBirdW = g.slotW * 0.90 * sp.customScale;

    const slotRect = {
      x: slotX + 4,
      y: g.cavityTop + 4,
      w: g.slotW - 8,
      h: g.frontPlankY + g.frontPlankH - g.cavityTop - 4,
    };

    if (!sp.model) {
      if (!forExport) {
        state.slotHits.push({ drawRect: null, slotRect, sp, slotW: g.slotW, cavityH: g.cavityH });
      }
      // Missing model placeholder pedestal ring
      const ringW = Math.min(g.slotW * 0.48, 56);
      ctx.save();
      ctx.strokeStyle = "rgba(150, 122, 88, 0.55)";
      ctx.fillStyle = "rgba(170, 145, 112, 0.12)";
      ctx.lineWidth = 1.2;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.ellipse(slotCx, g.shelfStandY, ringW * 0.5, 4, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = "rgba(145, 126, 102, 0.68)";
      ctx.font = `500 ${Math.max(10, Math.round(g.frontPlankH * 0.44))}px "PingFang SC", "Microsoft YaHei UI", sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("待补模型", slotCx, g.cavityTop + g.cavityH * 0.5);
      ctx.restore();
      return null;
    }

    const img = imagePool.get(sp.model.file);
    if (!img) {
      if (!forExport) {
        state.slotHits.push({ drawRect: null, slotRect, sp, slotW: g.slotW, cavityH: g.cavityH });
      }
      // Minimal subtle wooden pedestal loading dot
      const phW = Math.min(g.slotW * 0.42, 48);
      ctx.save();
      ctx.fillStyle = "rgba(150, 128, 102, 0.22)";
      ctx.beginPath();
      ctx.ellipse(slotCx, g.shelfStandY, phW * 0.5, 3.5, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      return null;
    }

    const imgW = img.naturalWidth || img.width || 1;
    const imgH = img.naturalHeight || img.height || 1;
    const manifestMatchesDim =
      sp.model.w && sp.model.h &&
      sp.model.w === imgW && sp.model.h === imgH;
    const [sx, sy, sw, sh] = (manifestMatchesDim && sp.model.crop)
      ? sp.model.crop
      : [0, 0, imgW, imgH];
    const aspect = (manifestMatchesDim && sp.model.aspect)
      ? sp.model.aspect
      : (sw / Math.max(1, sh));
    let drawH = maxBirdH;
    let drawW = drawH * aspect;
    if (drawW > maxBirdW) {
      drawW = maxBirdW;
      drawH = drawW / Math.max(0.1, aspect);
    }

    const hoverScale = 1.0 + 0.045 * hProg;
    const hoverLift = 4.5 * hProg;
    const finalW = drawW * hoverScale;
    const finalH = drawH * hoverScale;

    const baseCenter = sp.model.base_center ?? 0.5;
    const pedC = sp.flipX ? (1.0 - baseCenter) : baseCenter;
    const anchorRatio = 0.5 * 0.55 + pedC * 0.45;

    const userDx = sp.offsetX * g.slotW;
    const userDy = sp.offsetY * g.cavityH;

    const drawX = slotCx - finalW * anchorRatio + userDx;
    const drawY = g.shelfStandY - finalH - hoverLift + userDy;

    // Grounded dual-layer oak-ledge contact shadow directly beneath the wood-slice pedestal
    const bx0 = sp.model.base_x0 ?? 0.2;
    const bx1 = sp.model.base_x1 ?? 0.8;
    const bx0r = sp.flipX ? (1.0 - bx1) : bx0;
    const bx1r = sp.flipX ? (1.0 - bx0) : bx1;
    const baseLeft = drawX + finalW * bx0r;
    const baseW = Math.max(14, finalW * (bx1r - bx0r));
    const baseCx = baseLeft + baseW * 0.5;
    const liftAtten = Math.max(0.4, 1.0 - hoverLift / 36.0);
    const shadowY = drawY + finalH + hoverLift - 1.5;
    const aoH = Math.max(5.0, 6.8 * (g.rowH / 185.0));

    // Soft outer ledge shadow
    ctx.save();
    ctx.translate(baseCx + 2.5, shadowY);
    ctx.scale(1, (aoH * 1.15) / (baseW * 1.14));
    const castGrad = ctx.createRadialGradient(0, 0, 0, 0, 0, baseW * 0.58);
    castGrad.addColorStop(0.0, `rgba(36, 22, 10, ${(0.28 * liftAtten).toFixed(3)})`);
    castGrad.addColorStop(0.7, `rgba(42, 26, 12, ${(0.11 * liftAtten).toFixed(3)})`);
    castGrad.addColorStop(1.0, "rgba(42, 26, 12, 0)");
    ctx.fillStyle = castGrad;
    ctx.beginPath();
    ctx.arc(0, 0, baseW * 0.58, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // Tight dark contact AO right under the wood-slice rim
    ctx.save();
    ctx.translate(baseCx, shadowY);
    ctx.scale(1, (aoH * 0.72) / (baseW * 1.02));
    const aoGrad = ctx.createRadialGradient(0, 0, 0, 0, 0, baseW * 0.52);
    aoGrad.addColorStop(0.0, `rgba(28, 16, 6, ${(0.58 * liftAtten).toFixed(3)})`);
    aoGrad.addColorStop(0.75, `rgba(38, 22, 10, ${(0.26 * liftAtten).toFixed(3)})`);
    aoGrad.addColorStop(1.0, "rgba(38, 22, 10, 0)");
    ctx.fillStyle = aoGrad;
    ctx.beginPath();
    ctx.arc(0, 0, baseW * 0.52, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // Draw exact trimmed sub-rect of figurine (zero bottom transparent gap; auto-falls back to full image if replaced without rebuilding manifest!)
    ctx.save();
    if (sp.flipX) {
      ctx.translate(drawX + finalW, drawY);
      ctx.scale(-1, 1);
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, finalW, finalH);
    } else {
      ctx.drawImage(img, sx, sy, sw, sh, drawX, drawY, finalW, finalH);
    }
    ctx.restore();

    const drawRect = { x: drawX, y: drawY, w: finalW, h: finalH };
    if (!forExport) {
      state.slotHits.push({ drawRect, slotRect, sp, slotW: g.slotW, cavityH: g.cavityH });
    }
    return drawRect;
  }

  if (items.length > 0) {
    for (const g of rowGeos) {
      const startI = g.rowIdx * state.cols;
      const endI = Math.min(items.length, startI + state.cols);
      for (let itemIdx = startI; itemIdx < endI; itemIdx++) {
        const sp = items[itemIdx];
        const slotCol = itemIdx - startI;
        const slotX = g.innerLeft + slotCol * g.slotW;
        const slotCx = slotX + g.slotW * 0.5;
        const entry = { sp, g, slotX, slotCx };

        if (!forExport && state.editMode && sp.id === state.selectedId) {
          deferredSelectedEntry = entry;
          continue;
        }
        const rect = drawBirdEntry(entry);
        if (rect && !forExport && !state.editMode && sp.id === state.hoveredId) {
          hoveredTooltip = { rect, sp };
        }
      }
    }

    if (deferredSelectedEntry) {
      const selRect = drawBirdEntry(deferredSelectedEntry);
      if (selRect) {
        const { g, sp } = deferredSelectedEntry;
        selectedOverlay = { selRect, sp, g };
        state.selectedRect = selRect;
        state.selectedSlotW = g.slotW;
        state.selectedCavityH = g.cavityH;
      }
    }
  }

  // ---- PASS 4: Foreground Baseline Guides, Selected Handle Frame, Feedback Multi-Select Overlay, or Hover Card ----
  if (!forExport && state.feedbackPickMode) {
    for (const h of state.slotHits) {
      const box = h.drawRect || h.slotRect;
      if (!box) continue;
      const pickIdx = getFeedbackPickIndex(h.sp);
      if (pickIdx > 0) {
        ctx.save();
        const pad = 4;
        const bx = box.x - pad;
        const by = box.y - pad;
        const bw = box.w + pad * 2;
        const bh = box.h + pad * 2;
        ctx.fillStyle = "rgba(200, 80, 50, 0.11)";
        ctx.strokeStyle = "#C85032";
        ctx.lineWidth = 2.2;
        drawRoundedRectPath(ctx, bx, by, bw, bh, 8);
        ctx.fill();
        ctx.stroke();

        // Numbered badge circle at top-right corner
        const badgeR = 11;
        const cx = Math.min(canvasW - badgeR - 4, bx + bw - 3);
        const cy = Math.max(badgeR + 4, by + 3);
        ctx.beginPath();
        ctx.arc(cx, cy, badgeR, 0, Math.PI * 2);
        ctx.fillStyle = "#C85032";
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = "#FFFFFF";
        ctx.stroke();

        ctx.fillStyle = "#FFFFFF";
        ctx.font = '700 11px "PingFang SC", "Microsoft YaHei UI", sans-serif';
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(String(pickIdx), cx, cy + 0.5);
        ctx.restore();
      } else if (h.sp.id === state.hoveredId) {
        ctx.save();
        const pad = 4;
        ctx.strokeStyle = "rgba(200, 80, 50, 0.65)";
        ctx.lineWidth = 1.6;
        ctx.setLineDash([5, 3]);
        drawRoundedRectPath(ctx, box.x - pad, box.y - pad, box.w + pad * 2, box.h + pad * 2, 8);
        ctx.stroke();
        ctx.restore();
      }
    }
  }

  if (!forExport && state.editMode && state.showGuides) {
    for (const g of rowGeos) {
      ctx.save();
      ctx.strokeStyle = "rgba(22, 148, 120, 0.82)";
      ctx.lineWidth = 1.3;
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      ctx.moveTo(g.innerLeft, g.shelfStandY);
      ctx.lineTo(g.innerRight, g.shelfStandY);
      ctx.stroke();

      ctx.setLineDash([]);
      ctx.fillStyle = "rgba(22, 138, 112, 0.82)";
      drawRoundedRectPath(ctx, g.innerLeft + 4, g.shelfStandY - 17, 56, 15, 3);
      ctx.fill();
      ctx.fillStyle = "#FFFFFF";
      ctx.font = '700 9px "PingFang SC", "Microsoft YaHei UI", sans-serif';
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("基准齐平线", g.innerLeft + 32, g.shelfStandY - 9.5);
      ctx.restore();
    }
  }

  if (selectedOverlay) {
    const { selRect, sp, g } = selectedOverlay;
    ctx.save();
    // Dashed teal selection frame
    ctx.strokeStyle = "#178B70";
    ctx.lineWidth = 1.6;
    ctx.setLineDash([5, 3]);
    ctx.strokeRect(selRect.x, selRect.y, selRect.w, selRect.h);
    ctx.setLineDash([]);

    // Coral-red bottom alignment bar
    ctx.strokeStyle = "#D95338";
    ctx.lineWidth = 2.0;
    ctx.beginPath();
    ctx.moveTo(selRect.x - 6, selRect.y + selRect.h);
    ctx.lineTo(selRect.x + selRect.w + 6, selRect.y + selRect.h);
    ctx.stroke();

    // 4 outward corner resize handles
    const handles = cornerHandlesFor(selRect);
    for (const [hName, pt] of Object.entries(handles)) {
      const isHot =
        hName === state.hoveredHandle ||
        (state.dragging && state.dragMode === "scale" && state.dragHandle === hName);
      const r = isHot ? 6.0 : 4.8;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, r, 0, Math.PI * 2);
      ctx.fillStyle = isHot ? "#1A9B7E" : "#FFFFFF";
      ctx.fill();
      ctx.strokeStyle = "#147861";
      ctx.lineWidth = 1.8;
      ctx.stroke();
    }

    // Live floating coordinate readout pill
    const readout = `X:${(sp.offsetX * 100 >= 0 ? "+" : "") + (sp.offsetX * 100).toFixed(1)}%  Y:${
      (sp.offsetY * 100 >= 0 ? "+" : "") + (sp.offsetY * 100).toFixed(1)
    }%  缩放:${Math.round(sp.customScale * 100)}%`;
    ctx.font = '600 11px "PingFang SC", "Microsoft YaHei UI", sans-serif';
    const rw = ctx.measureText(readout).width + 16;
    const rh = 20;
    const rx = Math.max(g.innerLeft + 2, Math.min(g.innerRight - rw - 2, selRect.x + selRect.w * 0.5 - rw * 0.5));
    const ry = Math.max(8, selRect.y - rh - 10);
    ctx.fillStyle = "rgba(24, 92, 76, 0.92)";
    drawRoundedRectPath(ctx, rx, ry, rw, rh, 4);
    ctx.fill();
    ctx.fillStyle = "#FFFFFF";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(readout, rx + rw * 0.5, ry + rh * 0.52);
    ctx.restore();
  }

  if (!forExport && hoveredTooltip) {
    paintHoverCard(ctx, hoveredTooltip.rect, hoveredTooltip.sp, canvasW);
  }
}

function paintHoverCard(ctx, birdRect, sp, canvasW) {
  const title = sp.cnName;
  const taxParts = [];
  if (sp.orderCn && sp.orderCn !== "未分类") taxParts.push(sp.orderCn);
  if (sp.familyCn) taxParts.push(sp.familyCn);
  if (sp.sciName) taxParts.push(sp.sciName);
  const sub = taxParts.length > 0 ? taxParts.join(" · ") : (sp.model ? "预置粘土模型库" : "暂无对应模型");
  let foot = "可在「位置微调模式」调整位置与缩放";
  let footColor = sp.collected ? "#2F6450" : "#9C7644";
  if (state.feedbackPickMode) {
    const pickIdx = getFeedbackPickIndex(sp);
    if (pickIdx > 0) {
      foot = `已加入反馈多选（第 ${pickIdx} 项）· 点击取消`;
      footColor = "#B84226";
    } else {
      foot = "点击图片加入反馈多选浮窗";
      footColor = "#9E472B";
    }
  }

  ctx.save();
  ctx.font = '700 13px "PingFang SC", "Microsoft YaHei UI", sans-serif';
  const wTitle = ctx.measureText(title).width;
  ctx.font = '400 11px "PingFang SC", "Microsoft YaHei UI", sans-serif';
  const wSub = ctx.measureText(sub).width;
  const wFoot = ctx.measureText(foot).width;

  const cardW = Math.max(196, Math.max(wTitle, wSub, wFoot) + 26);
  const cardH = 64;
  let cx = birdRect.x + birdRect.w * 0.5 - cardW * 0.5;
  cx = Math.max(12, Math.min(canvasW - cardW - 12, cx));
  let cy = birdRect.y - cardH - 10;
  if (cy < 10) cy = birdRect.y + birdRect.h + 10;

  ctx.fillStyle = "rgba(30, 22, 14, 0.16)";
  drawRoundedRectPath(ctx, cx, cy + 3, cardW, cardH, 9);
  ctx.fill();

  ctx.fillStyle = "rgba(253, 250, 245, 0.96)";
  ctx.strokeStyle = "#D8C9B4";
  ctx.lineWidth = 1;
  drawRoundedRectPath(ctx, cx, cy, cardW, cardH, 9);
  ctx.fill();
  ctx.stroke();

  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillStyle = "#292018";
  ctx.font = '700 13px "PingFang SC", "Microsoft YaHei UI", sans-serif';
  ctx.fillText(title, cx + 12, cy + 17);

  ctx.fillStyle = "#7D6D5B";
  ctx.font = '400 11px "PingFang SC", "Microsoft YaHei UI", sans-serif';
  ctx.fillText(sub, cx + 12, cy + 35);

  ctx.fillStyle = footColor;
  ctx.fillText(foot, cx + 12, cy + 51);
  ctx.restore();
}

// ---- Viewport Virtualized Painting & Animation Loop ----

function resizeCanvasToContent() {
  const cssW = Math.max(360, el.viewport.clientWidth);
  const cssH = totalCanvasHeight(cssW);
  const dpr = Math.min(2, window.devicePixelRatio || 1);

  el.canvasHost.style.height = `${cssH}px`;
  // Keep canvas sized to viewport + buffer OR full height up to 12000px for crisp native scroll.
  // For ultra-tall shelves (>10000px, e.g. 1,500 birds), use sticky viewport-sized canvas translated by scrollTop!
  const vpH = Math.max(400, el.viewport.clientHeight);
  const useSticky = cssH > 9000;

  state.useStickyCanvas = useSticky;
  state.canvasCssW = cssW;
  state.canvasTotalH = cssH;

  const drawCssH = useSticky ? vpH : cssH;
  el.canvas.style.width = `${cssW}px`;
  el.canvas.style.height = `${drawCssH}px`;
  if (useSticky) {
    el.canvas.style.position = "sticky";
    el.canvas.style.top = "0px";
  } else {
    el.canvas.style.position = "relative";
    el.canvas.style.top = "0px";
  }

  const physW = Math.round(cssW * dpr);
  const physH = Math.round(drawCssH * dpr);
  if (el.canvas.width !== physW || el.canvas.height !== physH) {
    el.canvas.width = physW;
    el.canvas.height = physH;
  }
}

function paintNow() {
  state.repaintScheduled = false;
  if (!state.shelfImg) return;

  const ctx = el.canvas.getContext("2d");
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const cssW = state.canvasCssW || el.viewport.clientWidth;
  const totalH = state.canvasTotalH || totalCanvasHeight(cssW);
  const scrollTop = el.viewport.scrollTop;
  const vpH = el.viewport.clientHeight;

  const { topMargin, topRowH, repeatRowH } = computeLayoutMetrics(cssW, true);
  const rows = rowCount();

  // Compute visible row bounds (+1 row buffer above & below for smooth scrolling & tall overlaps)
  const visTop = scrollTop - repeatRowH;
  const visBot = scrollTop + vpH + repeatRowH;

  let firstRow = 0;
  if (visTop > topMargin + topRowH) {
    firstRow = Math.max(1, 1 + Math.floor((visTop - (topMargin + topRowH)) / repeatRowH));
  }
  let lastRow = 0;
  if (visBot > topMargin + topRowH) {
    lastRow = Math.min(rows - 1, 1 + Math.floor((visBot - (topMargin + topRowH)) / repeatRowH));
  }

  // Cancel any queued / in-flight image fetches outside the currently visible rows!
  const visibleFiles = new Set();
  if (state.items.length > 0) {
    const startIdx = firstRow * state.cols;
    const endIdx = Math.min(state.items.length, (lastRow + 1) * state.cols);
    for (let i = startIdx; i < endIdx; i++) {
      const f = state.items[i].model && state.items[i].model.file;
      if (f) visibleFiles.add(f);
    }
  }
  imagePool.prunePending(visibleFiles);

  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (state.useStickyCanvas) {
    ctx.clearRect(0, 0, cssW, vpH);
    ctx.translate(0, -scrollTop);
  } else {
    ctx.clearRect(0, 0, cssW, totalH);
  }

  renderScene(ctx, cssW, totalH, firstRow, lastRow, {
    forExport: false,
    includeWallMargin: true,
    showNameplates: state.showNameplates,
  });
  ctx.restore();
}

function schedulePaint() {
  if (!state.repaintScheduled) {
    state.repaintScheduled = true;
    requestAnimationFrame(paintNow);
  }
}

function tickHoverAnimation() {
  state.rafId = null;
  if (state.editMode) {
    state.hoverProgress.clear();
    return;
  }
  let active = false;
  for (const [id, cur] of state.hoverProgress.entries()) {
    const target = id === state.hoveredId ? 1.0 : 0.0;
    const nxt = cur + (target - cur) * 0.24;
    if (Math.abs(target - nxt) < 0.01) {
      if (target === 0) state.hoverProgress.delete(id);
      else state.hoverProgress.set(id, 1.0);
    } else {
      state.hoverProgress.set(id, nxt);
      active = true;
    }
  }
  if (state.hoveredId && !state.hoverProgress.has(state.hoveredId)) {
    state.hoverProgress.set(state.hoveredId, 0.05);
    active = true;
  }
  paintNow();
  if (active) {
    state.rafId = requestAnimationFrame(tickHoverAnimation);
  }
}

function ensureHoverAnimating() {
  if (!state.rafId) {
    state.rafId = requestAnimationFrame(tickHoverAnimation);
  }
}

// ---- Hit Testing & Pointer / Keyboard Interaction ----

function canvasCoordsFromEvent(ev) {
  const r = el.canvas.getBoundingClientRect();
  const x = ev.clientX - r.left;
  const y = ev.clientY - r.top + (state.useStickyCanvas ? el.viewport.scrollTop : 0);
  return { x, y };
}

function rectContains(rect, pt) {
  return rect && pt.x >= rect.x && pt.x <= rect.x + rect.w && pt.y >= rect.y && pt.y <= rect.y + rect.h;
}

function hitTestHandle(pt) {
  if (!state.editMode || !state.selectedRect) return "";
  const minDim = Math.min(state.selectedRect.w, state.selectedRect.h);
  const hitR = Math.max(6.0, Math.min(10.0, minDim * 0.22));
  const handles = cornerHandlesFor(state.selectedRect);
  let best = "";
  let bestD = hitR;
  for (const [name, hpt] of Object.entries(handles)) {
    const d = Math.hypot(pt.x - hpt.x, pt.y - hpt.y);
    if (d <= bestD) {
      bestD = d;
      best = name;
    }
  }
  return best;
}

function hitTestSpecies(pt) {
  // Pass 1: actual drawn figurine rect first (reverse z-order so top-most wins!)
  for (let i = state.slotHits.length - 1; i >= 0; i--) {
    const h = state.slotHits[i];
    if (h.drawRect && rectContains(h.drawRect, pt)) return h;
  }
  // Pass 2: fallback to slot rect
  for (let i = state.slotHits.length - 1; i >= 0; i--) {
    const h = state.slotHits[i];
    if (rectContains(h.slotRect, pt)) return h;
  }
  return null;
}

function getSelectedSpecies() {
  if (!state.selectedId) return null;
  return state.items.find((s) => s.id === state.selectedId) || null;
}

el.canvas.addEventListener("pointerdown", (ev) => {
  if (ev.button !== 0) return;
  const pt = canvasCoordsFromEvent(ev);

  if (state.feedbackPickMode) {
    const hit = hitTestSpecies(pt);
    if (hit) {
      toggleFeedbackPick(hit.sp);
      ev.preventDefault();
    }
    return;
  }

  if (state.editMode) {
    const selSp = getSelectedSpecies();
    // 1. Outward corner scale handles
    const handle = hitTestHandle(pt);
    if (handle && selSp && state.selectedRect) {
      state.dragging = true;
      state.dragMode = "scale";
      state.dragHandle = handle;
      state.dragSpecies = selSp;
      state.dragOrigScale = selSp.customScale;
      state.dragAnchorX = state.selectedRect.x + state.selectedRect.w * 0.5;
      state.dragAnchorY = state.selectedRect.y + state.selectedRect.h;
      state.dragStartDist = Math.max(12, Math.hypot(pt.x - state.dragAnchorX, pt.y - state.dragAnchorY));
      el.canvas.setPointerCapture(ev.pointerId);
      ev.preventDefault();
      return;
    }

    // 2. Priority drag inside currently selected bird's drawn body
    if (selSp && state.selectedRect && rectContains(state.selectedRect, pt)) {
      state.dragging = true;
      state.dragMode = "move";
      state.dragHandle = "";
      state.dragSpecies = selSp;
      state.dragStartX = pt.x;
      state.dragStartY = pt.y;
      state.dragOrigOx = selSp.offsetX;
      state.dragOrigOy = selSp.offsetY;
      state.dragSlotW = state.selectedSlotW;
      state.dragCavityH = state.selectedCavityH;
      el.canvas.style.cursor = "grabbing";
      el.canvas.setPointerCapture(ev.pointerId);
      ev.preventDefault();
      return;
    }

    // 3. Select & drag clicked bird
    const hit = hitTestSpecies(pt);
    if (hit) {
      state.selectedId = hit.sp.id;
      state.dragging = true;
      state.dragMode = "move";
      state.dragHandle = "";
      state.dragSpecies = hit.sp;
      state.dragStartX = pt.x;
      state.dragStartY = pt.y;
      state.dragOrigOx = hit.sp.offsetX;
      state.dragOrigOy = hit.sp.offsetY;
      state.dragSlotW = hit.slotW;
      state.dragCavityH = hit.cavityH;
      el.canvas.style.cursor = "grabbing";
      el.canvas.setPointerCapture(ev.pointerId);
      syncEditInspector();
      schedulePaint();
      ev.preventDefault();
    }
    return;
  }
});

el.canvas.addEventListener("pointermove", (ev) => {
  const pt = canvasCoordsFromEvent(ev);

  if (state.editMode && state.dragging && state.dragSpecies) {
    const sp = state.dragSpecies;
    if (state.dragMode === "scale") {
      const curDist = Math.max(12, Math.hypot(pt.x - state.dragAnchorX, pt.y - state.dragAnchorY));
      const ratio = curDist / Math.max(12, state.dragStartDist);
      sp.customScale = Math.round(Math.max(0.35, Math.min(2.0, state.dragOrigScale * ratio)) * 1000) / 1000;
      syncEditInspector();
      schedulePaint();
      return;
    }
    let dxPx = pt.x - state.dragStartX;
    let dyPx = pt.y - state.dragStartY;
    if (ev.shiftKey) {
      if (Math.abs(dxPx) >= Math.abs(dyPx)) dyPx = 0;
      else dxPx = 0;
    }
    sp.offsetX = Math.round(Math.max(-0.8, Math.min(0.8, state.dragOrigOx + dxPx / Math.max(20, state.dragSlotW))) * 10000) / 10000;
    sp.offsetY = Math.round(Math.max(-0.5, Math.min(0.5, state.dragOrigOy + dyPx / Math.max(20, state.dragCavityH))) * 10000) / 10000;
    syncEditInspector();
    schedulePaint();
    return;
  }

  if (state.editMode) {
    const handle = hitTestHandle(pt);
    if (handle !== state.hoveredHandle) {
      state.hoveredHandle = handle;
      schedulePaint();
    }
    if (handle === "tl" || handle === "br") {
      el.canvas.style.cursor = "nwse-resize";
      return;
    }
    if (handle === "tr" || handle === "bl") {
      el.canvas.style.cursor = "nesw-resize";
      return;
    }
    if (state.selectedRect && rectContains(state.selectedRect, pt)) {
      el.canvas.style.cursor = "grab";
      return;
    }
    const hit = hitTestSpecies(pt);
    el.canvas.style.cursor = hit ? "grab" : "default";
    return;
  }

  const hit = hitTestSpecies(pt);
  const newId = hit ? hit.sp.id : null;
  el.canvas.style.cursor = state.feedbackPickMode && hit ? "pointer" : "default";
  if (newId !== state.hoveredId) {
    state.hoveredId = newId;
    ensureHoverAnimating();
  }
});

function finishDrag(ev) {
  if (!state.dragging) return;
  const sp = state.dragSpecies;
  state.dragging = false;
  state.dragMode = "";
  state.dragHandle = "";
  state.dragSpecies = null;
  el.canvas.style.cursor = state.editMode ? "grab" : "default";
  if (ev && el.canvas.hasPointerCapture(ev.pointerId)) {
    el.canvas.releasePointerCapture(ev.pointerId);
  }
  if (sp) {
    saveSpeciesOffset(sp);
    syncEditInspector();
  }
  schedulePaint();
}

el.canvas.addEventListener("pointerup", finishDrag);
el.canvas.addEventListener("pointercancel", finishDrag);
el.canvas.addEventListener("pointerleave", () => {
  if (!state.dragging) {
    if (state.hoveredId || state.hoveredHandle) {
      state.hoveredId = null;
      state.hoveredHandle = "";
      if (!state.editMode) ensureHoverAnimating();
      else schedulePaint();
    }
  }
});

// Ctrl + Mouse Wheel scaling in Edit Mode
el.canvas.addEventListener(
  "wheel",
  (ev) => {
    if (state.editMode && ev.ctrlKey) {
      const sp = getSelectedSpecies();
      if (sp) {
        ev.preventDefault();
        const step = ev.deltaY < 0 ? 0.02 : -0.02;
        sp.customScale = Math.round(Math.max(0.35, Math.min(2.0, sp.customScale + step)) * 1000) / 1000;
        saveSpeciesOffset(sp);
        syncEditInspector();
        schedulePaint();
      }
    }
  },
  { passive: false }
);

// Keyboard pixel nudging in Edit Mode
window.addEventListener("keydown", (ev) => {
  const tag = (document.activeElement && document.activeElement.tagName) || "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
  if (!el.checklistModal.classList.contains("hidden") || !el.exportModal.classList.contains("hidden")) return;

  if (ev.key === "Escape") {
    if (!el.feedbackMenu.classList.contains("hidden")) {
      closeFeedbackMenu();
      return;
    }
    if (state.feedbackPickMode) {
      setFeedbackPickMode(false);
      return;
    }
    if (state.editMode) {
      setEditMode(false);
      return;
    }
  }
  if (!state.editMode) return;
  const sp = getSelectedSpecies();
  if (!sp) return;

  const step = ev.shiftKey ? 0.02 : 0.005;
  let changed = false;
  if (ev.key === "ArrowLeft") {
    sp.offsetX = Math.max(-0.8, sp.offsetX - step);
    changed = true;
  } else if (ev.key === "ArrowRight") {
    sp.offsetX = Math.min(0.8, sp.offsetX + step);
    changed = true;
  } else if (ev.key === "ArrowUp") {
    sp.offsetY = Math.max(-0.5, sp.offsetY - step);
    changed = true;
  } else if (ev.key === "ArrowDown") {
    sp.offsetY = Math.min(0.5, sp.offsetY + step);
    changed = true;
  } else if (ev.key === "+" || ev.key === "=" || ev.key === "]") {
    sp.customScale = Math.min(2.0, sp.customScale + 0.02);
    changed = true;
  } else if (ev.key === "-" || ev.key === "[") {
    sp.customScale = Math.max(0.35, sp.customScale - 0.02);
    changed = true;
  } else if (ev.key === "r" || ev.key === "R" || ev.key === "0") {
    sp.offsetX = 0;
    sp.offsetY = 0;
    sp.customScale = 1.0;
    changed = true;
  }

  if (changed) {
    ev.preventDefault();
    sp.offsetX = Math.round(sp.offsetX * 10000) / 10000;
    sp.offsetY = Math.round(sp.offsetY * 10000) / 10000;
    sp.customScale = Math.round(sp.customScale * 1000) / 1000;
    saveSpeciesOffset(sp);
    syncEditInspector();
    schedulePaint();
  }
});

// ---- UI Controls & Edit Mode Inspector ----

function updateBadges() {
  if (state.items.length === 0) {
    el.statBadge.textContent = "空白收藏架 · 请先「按名录生成」";
    return;
  }
  const tags = [];
  if (state.isFiltered) tags.push("名录筛选");
  if (state.selectedOrder !== "ALL") tags.push(state.selectedOrder);
  const prefix = tags.length > 0 ? tags.join(" · ") : "已展示";
  el.statBadge.textContent = `${prefix} ${state.items.length} 种 · 共 ${rowCount()} 层木架`;
}

function setEditMode(enabled) {
  if (enabled && state.feedbackPickMode) {
    setFeedbackPickMode(false);
  }
  state.editMode = enabled;
  state.dragging = false;
  state.dragSpecies = null;
  el.btnEditMode.classList.toggle("active", enabled);
  el.btnEditMode.setAttribute("aria-pressed", String(enabled));
  el.editBar.classList.toggle("hidden", !enabled);

  if (enabled) {
    state.hoverProgress.clear();
    if (!state.selectedId && state.items.length > 0) {
      state.selectedId = state.items[0].id;
    }
    el.hintLabel.textContent =
      "微调模式：拖模型身调位置（Shift 锁轴）· 拖四角圆点缩放大小 · 方向键精调 · Ctrl+滚轮缩放 · R 重置 · 点击「导出 clay_offsets.json」可同步为默认配置";
  } else {
    el.hintLabel.textContent =
      "已退出微调模式（修改已自动保存在本地浏览器，可随时在微调模式导出 clay_offsets.json）";
  }
  syncEditInspector();
  resizeCanvasToContent();
  schedulePaint();
}

function syncEditInspector() {
  const sp = getSelectedSpecies();
  const enabled = Boolean(sp);
  el.slX.disabled = !enabled;
  el.slY.disabled = !enabled;
  el.slScale.disabled = !enabled;
  el.btnScaleDown.disabled = !enabled;
  el.btnScaleUp.disabled = !enabled;
  el.chkFlip.disabled = !enabled;
  el.btnResetOne.disabled = !enabled;

  if (!sp) {
    el.selLabel.textContent = "微调目标：请点击任意模型";
    el.slX.value = 0;
    el.slY.value = 0;
    el.slScale.value = 100;
    el.valX.textContent = "0.0%";
    el.valY.textContent = "0.0%";
    el.valScale.textContent = "100%";
    el.chkFlip.checked = false;
    return;
  }

  el.selLabel.textContent = `正在微调：${sp.cnName}`;
  el.slX.value = Math.round(sp.offsetX * 1000);
  el.slY.value = Math.round(sp.offsetY * 1000);
  el.slScale.value = Math.round(sp.customScale * 100);
  el.valX.textContent = `${sp.offsetX >= 0 ? "+" : ""}${(sp.offsetX * 100).toFixed(1)}%`;
  el.valY.textContent = `${sp.offsetY >= 0 ? "+" : ""}${(sp.offsetY * 100).toFixed(1)}%`;
  el.valScale.textContent = `${Math.round(sp.customScale * 100)}%`;
  el.chkFlip.checked = sp.flipX;
}

el.btnEditMode.addEventListener("click", () => setEditMode(!state.editMode));

el.slX.addEventListener("input", () => {
  const sp = getSelectedSpecies();
  if (!sp) return;
  sp.offsetX = Number(el.slX.value) / 1000;
  el.valX.textContent = `${sp.offsetX >= 0 ? "+" : ""}${(sp.offsetX * 100).toFixed(1)}%`;
  schedulePaint();
});
el.slX.addEventListener("change", () => saveSpeciesOffset(getSelectedSpecies()));

el.slY.addEventListener("input", () => {
  const sp = getSelectedSpecies();
  if (!sp) return;
  sp.offsetY = Number(el.slY.value) / 1000;
  el.valY.textContent = `${sp.offsetY >= 0 ? "+" : ""}${(sp.offsetY * 100).toFixed(1)}%`;
  schedulePaint();
});
el.slY.addEventListener("change", () => saveSpeciesOffset(getSelectedSpecies()));

el.slScale.addEventListener("input", () => {
  const sp = getSelectedSpecies();
  if (!sp) return;
  sp.customScale = Number(el.slScale.value) / 100;
  el.valScale.textContent = `${Math.round(sp.customScale * 100)}%`;
  schedulePaint();
});
el.slScale.addEventListener("change", () => saveSpeciesOffset(getSelectedSpecies()));

function nudgeScale(delta) {
  const sp = getSelectedSpecies();
  if (!sp) return;
  sp.customScale = Math.round(Math.max(0.35, Math.min(2.0, sp.customScale + delta)) * 1000) / 1000;
  saveSpeciesOffset(sp);
  syncEditInspector();
  schedulePaint();
}
el.btnScaleDown.addEventListener("click", () => nudgeScale(-0.05));
el.btnScaleUp.addEventListener("click", () => nudgeScale(0.05));

el.chkFlip.addEventListener("change", () => {
  const sp = getSelectedSpecies();
  if (!sp) return;
  sp.flipX = el.chkFlip.checked;
  saveSpeciesOffset(sp);
  schedulePaint();
});

el.chkGuides.addEventListener("change", () => {
  state.showGuides = el.chkGuides.checked;
  schedulePaint();
});

el.btnResetOne.addEventListener("click", () => {
  const sp = getSelectedSpecies();
  if (!sp) return;
  sp.offsetX = 0;
  sp.offsetY = 0;
  sp.customScale = 1.0;
  sp.flipX = false;
  saveSpeciesOffset(sp);
  syncEditInspector();
  schedulePaint();
  showToast(`已重置「${sp.cnName}」的位置与缩放`);
});

el.btnResetAllOffsets.addEventListener("click", () => {
  if (!confirm("确定要清除当前浏览器中全部自定义微调并恢复默认吗？")) return;
  state.localOffsets = {};
  try {
    localStorage.removeItem(LS_OFFSETS_KEY);
  } catch (_) {}
  applyOffsetsToAllItems();
  syncEditInspector();
  schedulePaint();
  showToast("已恢复为 data/clay_offsets.json 默认对齐");
});

// Export & Import clay_offsets.json (100% compatible with desktop demo!)
el.btnExportOffsets.addEventListener("click", () => {
  const cleanObj = buildCleanExportOffsetsObject();
  const blob = new Blob([JSON.stringify(cleanObj, null, 2) + "\n"], { type: "application/json;charset=utf-8" });
  downloadBlob(blob, "clay_offsets.json");
  showToast(`已导出 clay_offsets.json（含 ${Object.keys(cleanObj).length} 条微调记录）`);
});

el.btnImportOffsets.addEventListener("click", () => el.offsetsFileInput.click());
el.offsetsFileInput.addEventListener("change", async () => {
  const file = el.offsetsFileInput.files && el.offsetsFileInput.files[0];
  el.offsetsFileInput.value = "";
  if (!file) return;
  try {
    const parsed = JSON.parse(await file.text());
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("格式无效");
    }
    state.localOffsets = { ...state.localOffsets, ...parsed };
    localStorage.setItem(LS_OFFSETS_KEY, JSON.stringify(state.localOffsets));
    applyOffsetsToAllItems();
    syncEditInspector();
    schedulePaint();
    showToast(`已导入 ${Object.keys(parsed).length} 条 clay_offsets.json 微调记录`);
  } catch (err) {
    alert(`导入失败：${err.message || err}`);
  }
});

// Top bar layout controls
el.orderFilter.addEventListener("change", () => {
  const nextOrder = el.orderFilter.value || "ALL";
  imagePool.cancelPending();
  if (state.baseItems.length === 0) {
    if (nextOrder !== "ALL" && state.manifestModels.length > 0) {
      showEntireLibrary(nextOrder);
    }
    return;
  }
  state.selectedOrder = nextOrder;
  el.btnShowAll.classList.toggle("hidden", !state.isFiltered && state.selectedOrder === "ALL");
  applyFilterAndSort(true);
});

el.sortSelect.addEventListener("change", () => {
  imagePool.cancelPending();
  state.sortMode = el.sortSelect.value || "order_taxon";
  savePrefs();
  applyFilterAndSort(true);
});

el.colsSlider.addEventListener("input", () => {
  state.cols = Number(el.colsSlider.value);
  el.colsVal.textContent = `${state.cols} 只/排`;
  savePrefs();
  updateBadges();
  resizeCanvasToContent();
  schedulePaint();
});

el.chkPlates.addEventListener("change", () => {
  state.showNameplates = el.chkPlates.checked;
  savePrefs();
  schedulePaint();
});

el.chkVarySizes.addEventListener("change", () => {
  state.varySizes = el.chkVarySizes.checked;
  savePrefs();
  schedulePaint();
});

el.btnShowAll.addEventListener("click", () => {
  showEntireLibrary();
  showToast("已恢复显示预置模型库全部模型");
});
el.btnClear.addEventListener("click", () => {
  showEmptyShelf();
});

// ---- Modal Helpers ----

function openModal(modalEl) {
  modalEl.classList.remove("hidden");
}
function closeModal(modalEl) {
  modalEl.classList.add("hidden");
}

document.querySelectorAll("[data-close]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const id = btn.getAttribute("data-close");
    const target = document.getElementById(id);
    if (target) closeModal(target);
  });
});

document.querySelectorAll(".modal-backdrop").forEach((backdrop) => {
  backdrop.addEventListener("click", (ev) => {
    if (ev.target === backdrop) closeModal(backdrop);
  });
});

// ---- Modal 1: Checklist Generator ----

let pendingChecklistPairs = [];
let pendingMissingNames = [];

function updateChecklistPreview() {
  const names = parseChecklistText(el.checklistInput.value, el.chkDedup.checked);
  pendingChecklistPairs = [];
  pendingMissingNames = [];

  if (names.length === 0) {
    el.matchSummary.textContent = "请输入或粘贴鸟类名录以实时预览匹配结果";
    el.missingRow.classList.add("hidden");
    el.btnConfirmChecklist.disabled = true;
    return;
  }

  for (const name of names) {
    const hit = matchModelByQuery(name);
    pendingChecklistPairs.push({ name, model: hit });
    if (!hit) pendingMissingNames.push(name);
  }

  const matchedCnt = names.length - pendingMissingNames.length;
  el.matchSummary.textContent = `共识别 ${names.length} 种鸟 · 匹配到粘土模型 ${matchedCnt} 种 · 暂无模型 ${pendingMissingNames.length} 种`;

  if (pendingMissingNames.length > 0) {
    const preview = pendingMissingNames.slice(0, 20).join("、");
    el.missingList.textContent =
      `未在预置模型库中找到：${preview}` +
      (pendingMissingNames.length > 20 ? ` 等共 ${pendingMissingNames.length} 种` : "");
    el.missingRow.classList.remove("hidden");
  } else {
    el.missingRow.classList.add("hidden");
  }

  el.btnConfirmChecklist.disabled = !(matchedCnt > 0 || (el.chkKeepMissing.checked && names.length > 0));
}

el.btnChecklist.addEventListener("click", () => {
  el.checklistLibInfo.innerHTML = `当前预置模型库已索引 <b>${state.manifestModels.length}</b> 个粘土模型（支持中/英文名及拉丁学名智能匹配）`;
  el.checklistInput.value = state.lastChecklistText;
  updateChecklistPreview();
  openModal(el.checklistModal);
  el.checklistInput.focus();
});

el.checklistInput.addEventListener("input", updateChecklistPreview);
el.chkDedup.addEventListener("change", updateChecklistPreview);
el.chkKeepMissing.addEventListener("change", updateChecklistPreview);

el.btnPasteClip.addEventListener("click", async () => {
  try {
    const txt = await navigator.clipboard.readText();
    if (txt) {
      el.checklistInput.value = txt;
      updateChecklistPreview();
    }
  } catch (_) {
    showToast("请直接在文本框内按 Ctrl+V 粘贴");
  }
});

el.btnFillSample.addEventListener("click", () => {
  if (state.manifestModels.length > 1) {
    const sample = state.manifestModels.slice(0, 14).map((m, i) => `${i + 1}. ${m.cn || m.name}`);
    el.checklistInput.value = sample.join("\n");
  } else {
    el.checklistInput.value = "1. 仓鸮 2只\n2. 普通翠鸟\n3. 戴胜、北长尾山雀\n4. 红胁蓝尾鸲";
  }
  updateChecklistPreview();
});

el.btnClearList.addEventListener("click", () => {
  el.checklistInput.value = "";
  updateChecklistPreview();
});

el.btnCopyMissing.addEventListener("click", async () => {
  if (pendingMissingNames.length === 0) return;
  try {
    await navigator.clipboard.writeText(pendingMissingNames.join("\n"));
    showToast(`已复制 ${pendingMissingNames.length} 种缺失鸟名`);
  } catch (_) {
    showToast("浏览器未授权剪贴板，请手动复制");
  }
});

el.btnConfirmChecklist.addEventListener("click", () => {
  state.lastChecklistText = el.checklistInput.value;
  const keepMissing = el.chkKeepMissing.checked;
  const nextItems = [];
  let matchedCnt = 0;

  pendingChecklistPairs.forEach(({ name, model }, idx) => {
    if (!model && !keepMissing) return;
    if (model) matchedCnt++;
    nextItems.push(makeSpeciesFromModel(model, `chk_${idx}_${Date.now()}`, name, 0.95, false, idx));
  });

  imagePool.cancelPending();
  state.baseItems = nextItems;
  state.selectedOrder = "ALL";
  state.isFiltered = true;
  state.selectedId = state.editMode && nextItems.length ? nextItems[0].id : null;
  el.btnShowAll.classList.toggle("hidden", state.manifestModels.length === 0);
  closeModal(el.checklistModal);
  applyFilterAndSort(true);
  showToast(`已按名录生成展架（展示 ${matchedCnt} 种模型）`);
});

// ---- Modal 2: High-Resolution Export ----

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

el.btnExport.addEventListener("click", () => {
  const rows = rowCount();
  el.expStartRow.max = String(rows);
  el.expEndRow.max = String(rows);
  el.expStartRow.value = "1";
  el.expEndRow.value = String(rows > 20 ? 10 : rows);
  el.expTotalRowsHint.textContent = `层（共 ${rows} 层）`;
  el.expPlates.checked = state.showNameplates;
  el.exportProgress.classList.add("hidden");
  el.btnConfirmExport.disabled = false;
  openModal(el.exportModal);
});

el.btnConfirmExport.addEventListener("click", async () => {
  const rows = rowCount();
  const outW = Number(el.expWidth.value) || 2400;
  const mime = el.expFmt.value;
  const ext = el.expFmt.selectedOptions[0].dataset.ext || "png";
  let startRow = Math.max(0, Math.min(rows - 1, Number(el.expStartRow.value) - 1));
  let endRow = Math.max(startRow, Math.min(rows - 1, Number(el.expEndRow.value) - 1));
  const includeWall = el.expWall.checked;
  const showPlates = el.expPlates.checked;

  const { topMargin, topRowH, repeatRowH } = computeLayoutMetrics(outW, includeWall);
  const numRows = endRow - startRow + 1;
  const bottomMargin = includeWall ? topMargin : 0;
  const outH = topMargin + topRowH + Math.max(0, numRows - 1) * repeatRowH + bottomMargin;

  if (outH > 16384) {
    alert(`所选 ${numRows} 层在 ${outW}px 宽度下高度达 ${outH}px（超出浏览器 Canvas 16384px 上限），请缩小导出层范围或降低宽度。`);
    return;
  }

  el.btnConfirmExport.disabled = true;
  el.exportProgress.textContent = "正在加载所选层全部高清模型…";
  el.exportProgress.classList.remove("hidden");

  try {
    // Ensure all model images in the exported row range are fully loaded before drawing!
    const neededFiles = [];
    for (let r = startRow; r <= endRow; r++) {
      const s = r * state.cols;
      const e = Math.min(state.items.length, s + state.cols);
      for (let i = s; i < e; i++) {
        if (state.items[i].model) neededFiles.push(state.items[i].model.file);
      }
    }
    await imagePool.ensureLoaded(neededFiles);

    el.exportProgress.textContent = `正在渲染 ${outW} × ${outH} px 高清成图…`;
    await new Promise((r) => setTimeout(r, 30));

    const off = document.createElement("canvas");
    off.width = outW;
    off.height = outH;
    const octx = off.getContext("2d");
    renderScene(octx, outW, outH, startRow, endRow, {
      forExport: true,
      includeWallMargin: includeWall,
      showNameplates: showPlates,
    });

    const quality = mime === "image/jpeg" ? 0.95 : mime === "image/webp" ? 0.9 : undefined;
    const blob = await new Promise((resolve) => off.toBlob(resolve, mime, quality));
    if (!blob) throw new Error("浏览器未能生成图片数据，请尝试缩小导出层数或清晰度。");

    const orderTag = state.selectedOrder !== "ALL" ? `_${state.selectedOrder}` : "";
    const fname = `鸟羽集_粘土收藏架${orderTag}_${startRow + 1}-${endRow + 1}层.${ext}`;
    downloadBlob(blob, fname);
    closeModal(el.exportModal);
    showToast(`已导出 ${fname}（${outW}×${outH}，${(blob.size / 1024 / 1024).toFixed(2)} MB）`);
  } catch (err) {
    alert(`导出失败：${err.message || err}`);
  } finally {
    el.btnConfirmExport.disabled = false;
    el.exportProgress.classList.add("hidden");
  }
});

// ---- Feedback Dual Mode: Direct Online Doc & In-Page Multi-Select Floating Dock ----

function feedbackKeyFor(sp) {
  if (!sp) return "";
  return (sp.model && sp.model.name) ? sp.model.name : sp.cnName;
}

function getFeedbackPickIndex(sp) {
  const key = feedbackKeyFor(sp);
  if (!key) return 0;
  const idx = state.feedbackSelected.findIndex((item) => item.key === key);
  return idx >= 0 ? idx + 1 : 0;
}

function getFeedbackJoinedNames() {
  return state.feedbackSelected.map((item) => item.cnName).join("；");
}

function syncFeedbackDocLinks() {
  const url = state.feedbackDocUrl || DEFAULT_FEEDBACK_DOC_URL;
  el.btnFeedbackDirectDoc.href = url;
  el.btnDockOpenDoc.href = url;
}

function openFeedbackMenu() {
  syncFeedbackDocLinks();
  el.feedbackMenu.classList.remove("hidden");
  el.btnFeedback.setAttribute("aria-expanded", "true");
}

function closeFeedbackMenu() {
  el.feedbackMenu.classList.add("hidden");
  el.btnFeedback.setAttribute("aria-expanded", "false");
}

function renderFeedbackDock() {
  const list = state.feedbackSelected;
  const n = list.length;
  const joined = getFeedbackJoinedNames();

  el.fbDockCount.textContent = `已选 ${n} 种`;
  el.fbDockText.value = joined;
  el.btnDockCopy.disabled = n === 0;
  el.btnDockClear.disabled = n === 0;

  el.fbDockChips.innerHTML = "";
  if (n > 0) {
    el.fbDockChips.classList.remove("hidden");
    const frag = document.createDocumentFragment();
    for (const item of list) {
      const chip = document.createElement("span");
      chip.className = "fb-dock-chip";
      const label = document.createElement("span");
      label.textContent = item.cnName;
      const rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.className = "fb-dock-chip-rm";
      rmBtn.setAttribute("aria-label", `移除 ${item.cnName}`);
      rmBtn.textContent = "×";
      rmBtn.addEventListener("click", () => removeFeedbackKey(item.key));
      chip.appendChild(label);
      chip.appendChild(rmBtn);
      frag.appendChild(chip);
    }
    el.fbDockChips.appendChild(frag);
  } else {
    el.fbDockChips.classList.add("hidden");
  }

  el.feedbackDock.classList.toggle("collapsed", state.feedbackDockCollapsed);
  el.fbDockBody.classList.toggle("hidden", state.feedbackDockCollapsed);
  el.btnDockCollapse.textContent = state.feedbackDockCollapsed ? "展开" : "收起";
}

function setFeedbackPickMode(enabled) {
  if (enabled && state.editMode) {
    setEditMode(false);
  }
  state.feedbackPickMode = enabled;
  el.btnFeedback.classList.toggle("active", enabled);
  el.btnFeedback.textContent = enabled ? "点选反馈中 ▾" : "反馈图片不准 ▾";
  el.fbPickMenuTitle.textContent = enabled ? "退出页面图片多选模式" : "点选页面图片多选反馈";
  el.fbPickMenuDesc.textContent = enabled
    ? "关闭右下角多选浮窗，恢复普通浏览模式"
    : "点击木架上多只小鸟，用“；”隔开自动汇总到边缘浮窗";

  el.feedbackDock.classList.toggle("hidden", !enabled);
  el.viewport.classList.toggle("has-fb-dock", enabled);
  if (enabled) {
    state.feedbackDockCollapsed = false;
    syncFeedbackDocLinks();
    renderFeedbackDock();
    el.hintLabel.textContent =
      "图片多选反馈模式：直接点击木架上的小鸟图片可多选（再次点击取消），右下角浮窗自动以“；”汇总，可一键复制或直达在线文档（按 Esc 退出）";
  } else {
    el.canvas.style.cursor = "default";
    el.hintLabel.textContent =
      "提示：点击「按名录生成」粘贴鸟名即可一键摆上架子 · 开启「位置微调模式」可配合参考线拖拽对齐并导出 clay_offsets.json · 点击「导出图片」生成高清长图";
  }
  schedulePaint();
}

function toggleFeedbackPick(sp) {
  const key = feedbackKeyFor(sp);
  if (!key) return;
  const idx = state.feedbackSelected.findIndex((item) => item.key === key);
  if (idx >= 0) {
    state.feedbackSelected.splice(idx, 1);
  } else {
    state.feedbackSelected.push({ key, cnName: sp.cnName });
  }
  renderFeedbackDock();
  schedulePaint();
}

function removeFeedbackKey(key) {
  const idx = state.feedbackSelected.findIndex((item) => item.key === key);
  if (idx >= 0) {
    state.feedbackSelected.splice(idx, 1);
    renderFeedbackDock();
    schedulePaint();
  }
}

async function copyTextSafe(text) {
  if (!text) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (_) {
    try {
      el.fbDockText.focus();
      el.fbDockText.select();
      return document.execCommand("copy");
    } catch (_) {
      return false;
    }
  }
}

el.btnFeedback.addEventListener("click", (ev) => {
  ev.stopPropagation();
  if (el.feedbackMenu.classList.contains("hidden")) {
    openFeedbackMenu();
  } else {
    closeFeedbackMenu();
  }
});

document.addEventListener("click", (ev) => {
  if (!el.feedbackMenu.classList.contains("hidden") && !el.feedbackMenuWrap.contains(ev.target)) {
    closeFeedbackMenu();
  }
});

el.btnFeedbackDirectDoc.addEventListener("click", () => {
  closeFeedbackMenu();
});

el.btnFeedbackPickMode.addEventListener("click", () => {
  closeFeedbackMenu();
  setFeedbackPickMode(!state.feedbackPickMode);
});

el.btnDockCollapse.addEventListener("click", () => {
  state.feedbackDockCollapsed = !state.feedbackDockCollapsed;
  renderFeedbackDock();
});

el.btnDockClose.addEventListener("click", () => {
  setFeedbackPickMode(false);
});

el.btnDockClear.addEventListener("click", () => {
  if (state.feedbackSelected.length === 0) return;
  state.feedbackSelected = [];
  renderFeedbackDock();
  schedulePaint();
  showToast("已清空多选鸟种");
});

el.btnDockCopy.addEventListener("click", async () => {
  const joined = getFeedbackJoinedNames();
  if (!joined) return;
  const ok = await copyTextSafe(joined);
  showToast(ok ? `已复制 ${state.feedbackSelected.length} 种鸟名（以“；”隔开）` : "浏览器未授权剪贴板，请手动选中复制");
});

el.btnDockOpenDoc.addEventListener("click", async () => {
  const joined = getFeedbackJoinedNames();
  if (joined) {
    const ok = await copyTextSafe(joined);
    if (ok) {
      showToast(`已自动复制 ${state.feedbackSelected.length} 种鸟名，正在打开在线文档`);
    }
  }
});

// ---- Bootstrapping ----

async function loadJsonSafe(url, fallback) {
  try {
    const res = await fetch(url, { cache: "no-cache" });
    if (!res.ok) return fallback;
    return await res.json();
  } catch (_) {
    return fallback;
  }
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`无法加载图片资源：${url}`));
    img.src = url;
  });
}

async function init() {
  // Restore user display prefs & local offset edits
  try {
    const prefs = JSON.parse(localStorage.getItem(LS_PREFS_KEY) || "{}");
    if (typeof prefs.cols === "number") {
      state.cols = Math.max(4, Math.min(10, prefs.cols));
      el.colsSlider.value = String(state.cols);
      el.colsVal.textContent = `${state.cols} 只/排`;
    }
    if (typeof prefs.showNameplates === "boolean") {
      state.showNameplates = prefs.showNameplates;
      el.chkPlates.checked = prefs.showNameplates;
    }
    if (typeof prefs.varySizes === "boolean") {
      state.varySizes = prefs.varySizes;
      el.chkVarySizes.checked = prefs.varySizes;
    }
    if (typeof prefs.sortMode === "string" && ["order_taxon", "order_count_desc", "original", "cn_pinyin"].includes(prefs.sortMode)) {
      state.sortMode = prefs.sortMode;
      el.sortSelect.value = prefs.sortMode;
    }
    const localOff = JSON.parse(localStorage.getItem(LS_OFFSETS_KEY) || "{}");
    if (localOff && typeof localOff === "object" && !Array.isArray(localOff)) {
      state.localOffsets = localOff;
    }
  } catch (_) {}

  imagePool.onLoaded = () => schedulePaint();

  try {
    const [shelfImg, manifest, offsetsJson, aliasesJson, siteConfig] = await Promise.all([
      loadImage("assets/shelf_unit.jpg"),
      loadJsonSafe("data/models_manifest.json", { models: [] }),
      loadJsonSafe("data/clay_offsets.json", {}),
      loadJsonSafe("data/sticker_aliases.json", {}),
      loadJsonSafe("data/site_config.json", {}),
    ]);

    state.shelfImg = shelfImg;
    state.manifestModels = Array.isArray(manifest.models) ? manifest.models : [];
    state.manifestOrders = Array.isArray(manifest.orders) ? manifest.orders : [];
    state.repoOffsets = offsetsJson && typeof offsetsJson === "object" ? offsetsJson : {};
    if (siteConfig && typeof siteConfig.feedback_doc_url === "string" && siteConfig.feedback_doc_url.trim()) {
      state.feedbackDocUrl = siteConfig.feedback_doc_url.trim();
    }
    syncFeedbackDocLinks();

    // Build alias lookup (CN / EN / Latin -> scientific id)
    if (aliasesJson && typeof aliasesJson === "object") {
      for (const sec of ["by_cn", "by_en", "by_sci", "aliases"]) {
        const sub = aliasesJson[sec];
        if (!sub || typeof sub !== "object") continue;
        for (const [k, sci] of Object.entries(sub)) {
          if (typeof k === "string" && typeof sci === "string") {
            const sciLow = sci.toLowerCase();
            state.nameToSci.set(normToken(k), sciLow);
            state.nameToSci.set(normToken(sci), sciLow);
          }
        }
      }
    }

    indexLibrary();
    showEmptyShelf();

    if (state.manifestModels.length === 1) {
      el.hintLabel.textContent =
        "当前为入门演示（内置仓鸮模型）：将你的 WebP 粘土模型放入 models/ 并运行 update_models.bat 即可装载全套预置库！";
    }
  } catch (err) {
    el.statBadge.textContent = "加载失败";
    el.hintLabel.textContent = `${err.message}（若直接双击 index.html 打开，请改用 python -m http.server 8080 本地预览或部署到 GitHub Pages）`;
  }
}

el.viewport.addEventListener("scroll", schedulePaint, { passive: true });
window.addEventListener("resize", () => {
  resizeCanvasToContent();
  schedulePaint();
});

init();
