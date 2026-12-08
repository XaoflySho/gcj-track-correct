import { parseCsv, stringifyCsv } from "./csv.js";
import { gcj02ToWgs84 } from "./coords.js";
import { zipUtf8Files } from "./zip.js";
import {
  alignTracks,
  clearSelectMarker,
  cstClockParts,
  cstDateParts,
  drawView,
  filterByTime,
  fmtCst,
  haversineM,
  initMap,
  invalidateMap,
  moveSelectMarker,
  nearestPoint,
  pickRadiusM,
  refitMap,
  setViewPadding,
  MAX_SPAN_S,
  POINT_WARN_LIMIT,
  setPickHandler,
  setSelectMarker,
  windowFromParts,
} from "./map.js";

async function peekFormat(file) {
  const head = await file.slice(0, 400).text();
  const header = head.split(/\r?\n/)[0] || "";
  if (header.includes("timestamp")) return "dol";
  if (header.includes("dataTime")) return "footprint";
  return null;
}

const el = {
  rail: document.getElementById("rail"),
  drawerToggle: document.getElementById("drawerToggle"),
  results: document.getElementById("results"),
  resultCard: document.getElementById("resultCard"),
  detailCard: document.getElementById("detailCard"),
  sheetToggle: document.getElementById("sheetToggle"),
  detailFold: document.getElementById("detailFold"),
  previewToggle: document.getElementById("previewToggle"),
  previewFold: document.getElementById("previewFold"),
  previewBody: document.getElementById("previewBody"),
  fileInput: document.getElementById("fileInput"),
  fileName: document.getElementById("fileName"),
  formatChip: document.getElementById("formatChip"),
  noDedupe: document.getElementById("noDedupe"),
  btnCorrect: document.getElementById("btnCorrect"),
  btnDownload: document.getElementById("btnDownload"),
  toasts: document.getElementById("toasts"),
  stats: document.getElementById("stats"),
  tables: document.getElementById("tables"),
  previewBlock: document.getElementById("previewBlock"),
  dateFrom: document.getElementById("dateFrom"),
  dateTo: document.getElementById("dateTo"),
  clockFrom: document.getElementById("clockFrom"),
  clockTo: document.getElementById("clockTo"),
  btnShow: document.getElementById("btnShow"),
  dedupeRow: document.getElementById("dedupeRow"),
  pickMeta: document.getElementById("pickMeta"),
  pickLon: document.getElementById("pickLon"),
  pickLat: document.getElementById("pickLat"),
  btnGcj2Wgs: document.getElementById("btnGcj2Wgs"),
  btnApplyPick: document.getElementById("btnApplyPick"),
  btnRestorePick: document.getElementById("btnRestorePick"),
  btnDeletePick: document.getElementById("btnDeletePick"),
  btnPrevPick: document.getElementById("btnPrevPick"),
  btnNextPick: document.getElementById("btnNextPick"),
  pickBar: document.getElementById("pickBar"),
  btnClosePick: document.getElementById("btnClosePick"),
};

const state = {
  file: null,
  result: null,
  selectedIndex: null,
  selectedRemovedT: null,
  viewOriginal: [],
  viewCorrected: [],
  viewRemoved: [],
  origByT: new Map(),
};

let worker = null;

let toastTimer = 0;

function setStatus(text, kind) {
  const value = text || "";
  const current = el.toasts.querySelector(".toast");
  const tone = kind || "";
  if (value && current && current.textContent === value && current.dataset.tone === tone) return;
  window.clearTimeout(toastTimer);
  if (!value) {
    if (current) current.remove();
    return;
  }
  const node = current || document.createElement("div");
  node.dataset.tone = tone;
  node.className = "toast" + (tone ? " " + tone : "");
  node.textContent = value;
  if (!current) {
    node.addEventListener("click", () => {
      window.clearTimeout(toastTimer);
      node.remove();
    });
    el.toasts.appendChild(node);
  }
  const sticky = !tone && value.startsWith("正在");
  if (sticky) return;
  const ms = tone === "err" ? 6000 : tone === "warn" ? 5000 : 3200;
  toastTimer = window.setTimeout(() => {
    if (node.isConnected) node.remove();
  }, ms);
}

function downloadBlob(filename, blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function stemOf(name) {
  return name.replace(/\.csv$/i, "");
}

function escapeHtml(s) {
  return String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function renderStats(result) {
  el.stats.classList.remove("hidden");
  const cells = [
    [result.totalIn, "输入"],
    [result.totalOut, "输出"],
    [result.fixedTotal, "转换"],
    [result.removedTotal, "删除"],
  ];
  el.stats.innerHTML = cells
    .map(
      ([n, label]) =>
        `<div><b>${Number(n).toLocaleString()}</b><span>${label}</span></div>`
    )
    .join("");
}

function splitCst(value) {
  const [day, clock] = String(value || "").split(" ");
  return [day || "", (clock || "").slice(0, 5)];
}

function tripButton(s, meta) {
  return `<button type="button" class="trip" data-t0="${escapeHtml(s.t0)}" data-t1="${escapeHtml(s.t1)}">
    <span class="trip-time">${escapeHtml(s.t0)} → ${escapeHtml(s.t1)}</span>
    <span class="trip-meta">${meta}</span>
  </button>`;
}

function renderOptionalExtras(result) {
  const runs = result.dolRuns || [];
  const warns = result.dolWarns || [];
  const removed = result.removedIndices || [];
  let html = "";
  if (runs.length) {
    html += `<div class="section-title">GCJ 块（已转换）</div><ul class="extra-list">`;
    for (const line of runs) html += `<li>${escapeHtml(line)}</li>`;
    html += `</ul>`;
  }
  if (removed.length) {
    html += `<div class="section-title">删除的点</div><ul class="extra-list">`;
    for (const idx of removed) {
      html += `<li>原始行号约 ${idx + 2}（0-based index ${idx}）</li>`;
    }
    html += `</ul>`;
  }
  if (warns.length) {
    html += `<div class="section-title">残留警告跳变</div><ul class="extra-list">`;
    for (const line of warns) html += `<li>${escapeHtml(line)}</li>`;
    html += `</ul>`;
  }
  return html;
}

function renderTables(result) {
  const summaries = result.summaries || [];
  const corrected = summaries
    .filter((s) => s.fixed > 0 || s.removed > 0)
    .sort((a, b) => b.fixed - a.fixed);
  const top = summaries
    .filter((s) => s.is_drive)
    .sort((a, b) => b.switches - a.switches || b.fixed - a.fixed)
    .slice(0, 20);

  let html = "";
  html += `<div class="section-title">发生纠偏的行程</div>`;
  if (!corrected.length) {
    html += `<p class="hint">未检测到 GCJ 污染。</p>`;
  } else {
    html += `<div class="trip-list">`;
    for (const s of corrected) {
      html += tripButton(
        s,
        `转换 ${s.fixed} · 删除 ${s.removed} · 切换 ${s.switches} · 最高速 ${s.max_spd.toFixed(1)}`
      );
    }
    html += `</div>`;
  }

  html += `<div class="section-title">驾车行程（按切换次数）</div>`;
  if (!top.length) {
    html += `<p class="hint">无驾车行程。</p>`;
  } else {
    html += `<div class="trip-list">`;
    for (const s of top) {
      const kind = s.fixed ? "已纠偏" : s.switches === 0 ? "干净" : "已检测未改";
      html += tripButton(
        s,
        `${s.n_in} 点 · 切换 ${s.switches} · 转换 ${s.fixed} · ${kind}`
      );
    }
    html += `</div>`;
  }
  html += renderOptionalExtras(result);
  el.tables.innerHTML = html;
}

function fillDateRange(result) {
  const points = result.originalPoints;
  if (!points.length) return;
  let t0 = points[0].t;
  let t1 = points[points.length - 1].t;
  if (t1 < t0) {
    const tmp = t0;
    t0 = t1;
    t1 = tmp;
  }
  if (t1 - t0 > MAX_SPAN_S) t1 = t0 + MAX_SPAN_S;
  el.dateFrom.value = cstDateParts(t0);
  el.clockFrom.value = cstClockParts(t0);
  el.dateTo.value = cstDateParts(t1);
  el.clockTo.value = cstClockParts(t1);
}

function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL("../correct.worker.js", import.meta.url), {
    type: "module",
  });
  return worker;
}

function hydrateResult(msg) {
  const parsed = parseCsv(msg.csvText);
  msg.fieldnames = msg.fieldnames || parsed.fieldnames;
  msg.timeKey = msg.timeKey || parsed.timeKey;
  msg.rows = parsed.points.map((p) => p.raw);
  msg.correctedPoints = parsed.points.map((p, i) => ({
    index: i,
    t: p.t,
    lon: p.lon,
    lat: p.lat,
  }));
  msg.edited = new Set();
  msg.deletedTs = [];
  msg.deletedByT = new Map();
  msg.baseReport = msg.report;
  return msg;
}

function originalOf(t) {
  return state.origByT.get(t) || null;
}

function currentWindow() {
  return windowFromParts(
    el.dateFrom.value,
    el.clockFrom.value,
    el.dateTo.value,
    el.clockTo.value
  );
}

function previewVisible() {
  return !!(state.result && el.results && !el.results.classList.contains("hidden"));
}

function renderPickMeta() {
  const selected = state.selectedIndex != null || state.selectedRemovedT != null;
  if (!previewVisible() || !selected) {
    el.pickBar.classList.add("hidden");
    el.pickLon.value = "";
    el.pickLat.value = "";
    syncPickDrawer();
    return;
  }
  el.pickBar.classList.remove("hidden");
  syncPickDrawer();
  const i = state.selectedIndex;
  const removedT = state.selectedRemovedT;
  const nEdit = state.result.edited.size;
  const nDel = (state.result.deletedTs || []).length;
  const manualBits = [];
  if (nEdit) manualBits.push(`改 ${nEdit}`);
  if (nDel) manualBits.push(`删 ${nDel}`);
  const manualLine = manualBits.length
    ? `\n已手动${manualBits.join("、")}（下载会包含）`
    : "";

  if (removedT != null) {
    const orig = originalOf(removedT);
    el.pickMeta.textContent =
      `${fmtCst(removedT)}  · 已从输出删除（空心点）` +
      (orig ? `\n原始 ${orig.lon.toFixed(6)}, ${orig.lat.toFixed(6)}` : "") +
      manualLine;
    if (orig) {
      el.pickLon.value = orig.lon.toFixed(6);
      el.pickLat.value = orig.lat.toFixed(6);
    }
    el.btnRestorePick.textContent = "恢复到输出";
    el.btnRestorePick.disabled = !orig;
    el.btnDeletePick.disabled = true;
    el.btnGcj2Wgs.disabled = !orig;
    el.btnApplyPick.disabled = !orig;
    updatePickNav(removedT, "removed");
    return;
  }

  const p = state.result.correctedPoints[i];
  const orig = originalOf(p.t);
  const shift = orig ? haversineM(orig.lon, orig.lat, p.lon, p.lat) : 0;
  el.pickMeta.textContent =
    `${fmtCst(p.t)}  · 相对原始 ${shift.toFixed(1)} m` +
    (orig ? `\n原始 ${orig.lon.toFixed(6)}, ${orig.lat.toFixed(6)}` : "") +
    manualLine;
  el.pickLon.value = p.lon.toFixed(6);
  el.pickLat.value = p.lat.toFixed(6);
  el.btnRestorePick.textContent = "恢复原始";
  el.btnRestorePick.disabled = !orig;
  el.btnDeletePick.disabled = false;
  el.btnGcj2Wgs.disabled = false;
  el.btnApplyPick.disabled = false;
  updatePickNav(p.t, "out");
}

function pickSequence() {
  const out = state.viewCorrected.map((p) => ({
    kind: "out",
    t: p.t,
    index: p.index,
    lon: p.lon,
    lat: p.lat,
  }));
  const rem = state.viewRemoved.map((p) => ({
    kind: "removed",
    t: p.t,
    lon: p.lon,
    lat: p.lat,
  }));
  return out.concat(rem).sort((a, b) => a.t - b.t || (a.kind === "out" ? -1 : 1));
}

function updatePickNav(t, kind) {
  const seq = pickSequence();
  const viewIdx = seq.findIndex((q) => q.t === t && q.kind === kind);
  el.btnPrevPick.disabled = viewIdx <= 0;
  el.btnNextPick.disabled = viewIdx < 0 || viewIdx >= seq.length - 1;
}

function bindSelectMarker() {
  if (!state.result) {
    clearSelectMarker();
    return;
  }
  if (state.selectedRemovedT != null) {
    const orig = originalOf(state.selectedRemovedT);
    if (!orig) {
      clearSelectMarker();
      return;
    }
    setSelectMarker(orig.lat, orig.lon, (lon, lat) => restoreRemovedPoint(lon, lat), true);
    return;
  }
  const i = state.selectedIndex;
  if (i == null) {
    clearSelectMarker();
    return;
  }
  const p = state.result.correctedPoints[i];
  setSelectMarker(p.lat, p.lon, (lon, lat) => applyEdit(i, lon, lat), true);
}

function applyEdit(corrIndex, lon, lat) {
  if (!state.result) return;
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) {
    setStatus("经纬度无效。", "err");
    return;
  }
  const p = state.result.correctedPoints[corrIndex];
  p.lon = lon;
  p.lat = lat;
  const row = state.result.rows[corrIndex];
  if (row) {
    row.longitude = lon.toFixed(6);
    row.latitude = lat.toFixed(6);
  }
  state.result.csvText = stringifyCsv(state.result.rows, state.result.fieldnames);
  const orig = originalOf(p.t);
  const shifted = orig ? haversineM(orig.lon, orig.lat, lon, lat) >= 0.05 : true;
  if (shifted) state.result.edited.add(p.t);
  else state.result.edited.delete(p.t);
  refreshManualReport();
  redrawMap(false);
  if (state.selectedIndex === corrIndex) {
    moveSelectMarker(lat, lon);
    renderPickMeta();
  }
}

function refreshManualReport() {
  const nEdit = state.result.edited.size;
  const nDel = (state.result.deletedTs || []).length;
  let extra = "";
  if (nEdit || nDel) {
    extra = "\n## 手动修改\n\n";
    if (nEdit) extra += `- 手动改动点数：**${nEdit}**\n`;
    if (nDel) extra += `- 手动删除点数：**${nDel}**\n`;
  }
  state.result.report = (state.result.baseReport || "").replace(/\n$/, "") + extra + "\n";
}

function reindexCorrected() {
  state.result.correctedPoints.forEach((p, i) => {
    p.index = i;
  });
  state.result.totalOut = state.result.correctedPoints.length;
  state.result.csvText = stringifyCsv(state.result.rows, state.result.fieldnames);
}

function emptyRowFromOriginal(orig) {
  const row = {};
  for (const k of state.result.fieldnames) row[k] = "";
  row[state.result.timeKey] = String(orig.t);
  row.longitude = orig.lon.toFixed(6);
  row.latitude = orig.lat.toFixed(6);
  return row;
}

function insertCorrectedPoint(point, row) {
  const pts = state.result.correctedPoints;
  let i = pts.findIndex((p) => p.t > point.t);
  if (i < 0) i = pts.length;
  pts.splice(i, 0, point);
  state.result.rows.splice(i, 0, row);
  reindexCorrected();
  return i;
}

function restoreRemovedPoint(lon, lat) {
  if (!state.result || state.selectedRemovedT == null) return;
  const t = state.selectedRemovedT;
  const orig = originalOf(t);
  if (!orig) {
    setStatus("找不到该点的原始坐标。", "err");
    return;
  }
  const useLon = Number.isFinite(lon) ? lon : orig.lon;
  const useLat = Number.isFinite(lat) ? lat : orig.lat;
  const saved = state.result.deletedByT.get(t);
  const row = saved && saved.row ? { ...saved.row } : emptyRowFromOriginal(orig);
  row[state.result.timeKey] = String(t);
  row.longitude = useLon.toFixed(6);
  row.latitude = useLat.toFixed(6);
  const i = insertCorrectedPoint({ index: 0, t, lon: useLon, lat: useLat }, row);
  state.result.deletedByT.delete(t);
  state.result.deletedTs = (state.result.deletedTs || []).filter((x) => x !== t);
  const shifted = haversineM(orig.lon, orig.lat, useLon, useLat) >= 0.05;
  if (shifted) state.result.edited.add(t);
  else state.result.edited.delete(t);
  refreshManualReport();
  renderStats(state.result);
  state.selectedRemovedT = null;
  state.selectedIndex = i;
  redrawMap(false);
  selectCorrIndex(i);
  setStatus(`已将 ${fmtCst(t)} 恢复到输出。`);
}

function deleteSelectedPoint() {
  if (!state.result || state.selectedIndex == null) return;
  const i = state.selectedIndex;
  const p = state.result.correctedPoints[i];
  if (!p) return;
  const seq = pickSequence();
  const seqIdx = seq.findIndex((q) => q.kind === "out" && q.index === i);
  const nextHint = seq[seqIdx + 1] || seq[seqIdx - 1];
  const row = state.result.rows[i] ? { ...state.result.rows[i] } : null;
  state.result.edited.delete(p.t);
  state.result.deletedTs.push(p.t);
  state.result.deletedByT.set(p.t, { lon: p.lon, lat: p.lat, row });
  state.result.correctedPoints.splice(i, 1);
  state.result.rows.splice(i, 1);
  reindexCorrected();
  refreshManualReport();
  renderStats(state.result);
  state.selectedIndex = null;
  clearSelectMarker();
  redrawMap(false);
  if (nextHint && nextHint.kind === "removed") selectRemoved(nextHint.t);
  else if (nextHint) {
    const found = state.result.correctedPoints.find((q) => q.t === nextHint.t);
    if (found) selectCorrIndex(found.index);
    else renderPickMeta();
  } else renderPickMeta();
  setStatus(`已删除 ${fmtCst(p.t)} 的点。保存的结果将不含该点。`);
}

function selectCorrIndex(corrIndex) {
  if (!state.result || corrIndex == null) return;
  if (corrIndex < 0 || corrIndex >= state.result.correctedPoints.length) return;
  state.selectedRemovedT = null;
  state.selectedIndex = corrIndex;
  renderPickMeta();
  bindSelectMarker();
}

function selectRemoved(t) {
  if (!state.result || t == null) return;
  state.selectedIndex = null;
  state.selectedRemovedT = t;
  renderPickMeta();
  bindSelectMarker();
}

function selectOutByT(t) {
  const p =
    state.result.correctedPoints.find((q) => q.t === t) ||
    state.viewCorrected.find((q) => q.t === t);
  if (!p) return false;
  selectCorrIndex(p.index);
  return true;
}

function onMapPick(latlng, hint) {
  if (!state.result) return;
  if (hint && hint.kind === "removed" && hint.t != null) {
    selectRemoved(hint.t);
    collapseDrawerForPick();
    setStatus(`已选中删除点 ${fmtCst(hint.t)}。可「恢复到输出」或先改坐标再恢复。`);
    return;
  }
  if (hint && hint.kind === "out" && hint.t != null) {
    if (selectOutByT(hint.t)) {
      collapseDrawerForPick();
      return;
    }
  }
  if (!state.viewCorrected.length && !state.viewRemoved.length) return;
  const radius = pickRadiusM();
  const hitCorr = nearestPoint(latlng, state.viewCorrected, radius);
  const hitRem = nearestPoint(latlng, state.viewRemoved, radius * 1.6);
  let kind = null;
  let hit = null;
  if (hitCorr && hitRem) {
    // Hollow near-dupes sit on remaining points; give them a small bonus
    // so clicking the circle selects the deleted point, not the neighbor.
    if (hitRem.distM <= hitCorr.distM + 8) {
      kind = "removed";
      hit = hitRem;
    } else {
      kind = "out";
      hit = hitCorr;
    }
  } else if (hitRem) {
    kind = "removed";
    hit = hitRem;
  } else if (hitCorr) {
    kind = "out";
    hit = hitCorr;
  }
  if (!hit) {
    setStatus("附近没有轨迹点，请放大后点蓝色轨迹或空心删除点。", "warn");
    return;
  }
  if (kind === "removed") {
    selectRemoved(hit.point.t);
    collapseDrawerForPick();
    setStatus(`已选中删除点 ${fmtCst(hit.point.t)}。可「恢复到输出」或先改坐标再恢复。`);
    return;
  }
  selectCorrIndex(hit.point.index);
  collapseDrawerForPick();
}

function stepSelected(delta) {
  const seq = pickSequence();
  if (!seq.length) return;
  let viewIdx = -1;
  if (state.selectedRemovedT != null) {
    viewIdx = seq.findIndex(
      (q) => q.kind === "removed" && q.t === state.selectedRemovedT
    );
  } else if (state.selectedIndex != null) {
    viewIdx = seq.findIndex(
      (q) => q.kind === "out" && q.index === state.selectedIndex
    );
  }
  if (viewIdx < 0) return;
  const next = seq[viewIdx + delta];
  if (!next) return;
  if (next.kind === "removed") selectRemoved(next.t);
  else selectCorrIndex(next.index);
}

function redrawMap(fit) {
  if (!state.result) return;
  let win;
  try {
    win = currentWindow();
  } catch (e) {
    setStatus(String(e.message || e), "err");
    return false;
  }
  const original = filterByTime(
    state.result.originalPoints,
    win.t0,
    win.t1,
    win.endExclusive
  );
  const corrected = filterByTime(
    state.result.correctedPoints,
    win.t0,
    win.t1,
    win.endExclusive
  );
  const corrT = new Set(corrected.map((p) => p.t));
  state.viewOriginal = original;
  state.viewCorrected = corrected;
  state.viewRemoved = original.filter((p) => !corrT.has(p.t));
  if (!original.length && !corrected.length) {
    setStatus("该时间窗内无点。", "err");
    return false;
  }
  const view = alignTracks(original, corrected);
  renderPickMeta();
  syncChrome();
  drawView(view, { fit });
  if (state.selectedIndex != null || state.selectedRemovedT != null) {
    bindSelectMarker();
  }
  const nPts = Math.max(original.length, corrected.length);
  if (nPts > POINT_WARN_LIMIT) {
    setStatus(
      "点数超过 " + POINT_WARN_LIMIT + "，浏览器可能较卡，建议缩小时间范围。",
      "warn"
    );
  } else {
    setStatus("");
  }
  return true;
}

function resetOutputs() {
  state.result = null;
  state.selectedIndex = null;
  state.selectedRemovedT = null;
  state.viewOriginal = [];
  state.viewCorrected = [];
  state.viewRemoved = [];
  state.origByT = new Map();
  clearSelectMarker();
  renderPickMeta();
  el.btnDownload.disabled = true;
  el.stats.classList.add("hidden");
  el.stats.innerHTML = "";
  el.tables.innerHTML = "";
  el.results.classList.add("hidden");
  el.formatChip.textContent = "";
  el.formatChip.classList.add("hidden");
  setCorrectLabel();
  setDetailOpen(false);
  setPreviewOpen(false);
  setStatus("");
}

function setCorrectLabel(text) {
  el.btnCorrect.textContent = text || "开始纠偏";
}

function showFormat(fmt) {
  if (fmt === "dol") {
    el.formatChip.textContent = "人生点点";
    el.formatChip.classList.remove("hidden");
  } else if (fmt === "footprint") {
    el.formatChip.textContent = "一生足迹";
    el.formatChip.classList.remove("hidden");
  } else {
    el.formatChip.textContent = "";
    el.formatChip.classList.add("hidden");
  }
}

el.fileInput.addEventListener("change", () => {
  const file = el.fileInput.files && el.fileInput.files[0];
  state.file = file || null;
  resetOutputs();
  if (!file) {
    el.fileName.textContent = "未选择";
    el.btnCorrect.disabled = true;
    setStatus("");
    return;
  }
  el.fileName.textContent = file.name;
  el.btnCorrect.disabled = false;
  peekFormat(file).then((fmt) => {
    showFormat(fmt);
    el.noDedupe.checked = fmt === "dol";
  });
});

el.btnCorrect.addEventListener("click", async () => {
  if (!state.file) return;
  el.btnCorrect.disabled = true;
  el.btnDownload.disabled = true;
  setDetailOpen(false);
  setPreviewOpen(false);
  setStatus("正在读取 " + state.file.name + " …");
  let text;
  try {
    text = await state.file.text();
  } catch (e) {
    el.btnCorrect.disabled = false;
    setCorrectLabel();
    setStatus("读取失败：" + (e.message || e), "err");
    return;
  }

  const w = getWorker();
  const onMessage = (event) => {
    const msg = event.data;
    if (msg.type === "progress") {
      const label = `正在纠偏 ${msg.processed} / ${msg.total} 段`;
      setCorrectLabel(label);
      setStatus(label + "…");
      return;
    }
    w.removeEventListener("message", onMessage);
    w.removeEventListener("error", onError);
    el.btnCorrect.disabled = false;
    setCorrectLabel();
    if (msg.type === "error") {
      setStatus("纠偏失败：" + msg.error, "err");
      return;
    }
    state.result = hydrateResult(msg);
    state.origByT = new Map();
    for (const p of state.result.originalPoints) {
      if (!state.origByT.has(p.t)) state.origByT.set(p.t, p);
    }
    state.selectedIndex = null;
    clearSelectMarker();
    el.btnDownload.disabled = false;
    el.results.classList.remove("hidden");
    setDetailOpen(false);
    setPreviewOpen(false);
    renderStats(state.result);
    renderTables(state.result);
    fillDateRange(msg);
    el.btnShow.click();
  };
  const onError = (err) => {
    w.removeEventListener("message", onMessage);
    w.removeEventListener("error", onError);
    el.btnCorrect.disabled = false;
    setCorrectLabel();
    setStatus("Worker 错误：" + (err.message || err), "err");
  };
  w.addEventListener("message", onMessage);
  w.addEventListener("error", onError);
  setStatus("正在纠偏…");
  setCorrectLabel("正在纠偏…");
  w.postMessage({
    text,
    fileName: state.file.name,
    dedupe: !el.noDedupe.checked,
  });
});

el.btnDownload.addEventListener("click", () => {
  if (!state.result || !state.file) return;
  const stem = stemOf(state.file.name);
  const zip = zipUtf8Files([
    { name: `${stem}_corrected.csv`, text: state.result.csvText },
    { name: `${stem}_report.md`, text: state.result.report },
  ]);
  downloadBlob(`${stem}_corrected.zip`, zip);
});

el.btnShow.addEventListener("click", () => {
  if (!state.result) {
    setStatus("请先完成纠偏。", "err");
    return;
  }
  if (!el.dateFrom.value || !el.dateTo.value) {
    setStatus("请填写开始日期与结束日期。", "err");
    return;
  }
  redrawMap(true);
});

el.tables.addEventListener("click", (event) => {
  const btn = event.target.closest(".trip");
  if (!btn || !state.result) return;
  const [d0, c0] = splitCst(btn.dataset.t0);
  const [d1, c1] = splitCst(btn.dataset.t1);
  if (!d0 || !d1) return;
  el.dateFrom.value = d0;
  el.clockFrom.value = c0;
  el.dateTo.value = d1;
  el.clockTo.value = c1;
  redrawMap(true);
});

el.btnGcj2Wgs.addEventListener("click", () => {
  if (!state.result) return;
  if (state.selectedRemovedT != null) {
    const orig = originalOf(state.selectedRemovedT);
    if (!orig) return;
    const [lon, lat] = gcj02ToWgs84(orig.lon, orig.lat);
    restoreRemovedPoint(lon, lat);
    setStatus(`已将 ${fmtCst(orig.t)} 按 GCJ→WGS 转换并恢复到输出。`);
    return;
  }
  if (state.selectedIndex == null) return;
  const p = state.result.correctedPoints[state.selectedIndex];
  const src = originalOf(p.t) || p;
  const [lon, lat] = gcj02ToWgs84(src.lon, src.lat);
  applyEdit(state.selectedIndex, lon, lat);
  setStatus(`已将 ${fmtCst(p.t)} 的原始坐标按 GCJ→WGS 转换。`);
});

el.btnApplyPick.addEventListener("click", () => {
  const lon = parseFloat(el.pickLon.value);
  const lat = parseFloat(el.pickLat.value);
  if (state.selectedRemovedT != null) {
    restoreRemovedPoint(lon, lat);
    return;
  }
  if (state.selectedIndex == null) return;
  applyEdit(state.selectedIndex, lon, lat);
  setStatus("已应用手动坐标。");
});

el.btnDeletePick.addEventListener("click", () => {
  deleteSelectedPoint();
});

el.btnRestorePick.addEventListener("click", () => {
  if (!state.result) return;
  if (state.selectedRemovedT != null) {
    const orig = originalOf(state.selectedRemovedT);
    restoreRemovedPoint(orig ? orig.lon : NaN, orig ? orig.lat : NaN);
    return;
  }
  if (state.selectedIndex == null) return;
  const p = state.result.correctedPoints[state.selectedIndex];
  const orig = originalOf(p.t);
  if (!orig) {
    setStatus("找不到该点的原始坐标。", "err");
    return;
  }
  applyEdit(state.selectedIndex, orig.lon, orig.lat);
  setStatus(`已恢复 ${fmtCst(p.t)} 为原始坐标。`);
});

el.btnPrevPick.addEventListener("click", () => stepSelected(-1));
el.btnNextPick.addEventListener("click", () => stepSelected(1));
el.btnClosePick.addEventListener("click", () => {
  state.selectedIndex = null;
  state.selectedRemovedT = null;
  clearSelectMarker();
  renderPickMeta();
});

function applyFromInputs() {
  el.btnApplyPick.click();
}
el.pickLon.addEventListener("keydown", (e) => {
  if (e.key === "Enter") applyFromInputs();
});
el.pickLat.addEventListener("keydown", (e) => {
  if (e.key === "Enter") applyFromInputs();
});

let chromeKey = "";

function isPhone() {
  return window.matchMedia("(max-width: 960px)").matches;
}

let drawerTimer = 0;

function setDrawer(open) {
  window.clearTimeout(drawerTimer);
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  el.drawerToggle.setAttribute("aria-expanded", open ? "true" : "false");
  if (open) {
    el.drawerToggle.textContent = "收起";
    el.rail.classList.remove("collapsed", "behind-pick");
    void el.rail.offsetHeight;
    el.rail.classList.add("expanded");
    syncChrome();
    return;
  }
  el.rail.classList.remove("expanded");
  drawerTimer = window.setTimeout(() => {
    if (el.rail.classList.contains("expanded")) return;
    el.rail.classList.add("collapsed");
    el.drawerToggle.textContent = "轨迹纠偏";
    syncChrome();
  }, reduce ? 0 : 320);
}

function collapseDrawerForPick() {
  if (isPhone()) setDrawer(false);
}

function syncPickDrawer() {
  const hide = isPhone() && !el.pickBar.classList.contains("hidden");
  el.rail.classList.toggle("behind-pick", hide);
  if (hide) {
    window.clearTimeout(drawerTimer);
    el.rail.classList.remove("expanded");
    el.rail.classList.add("collapsed");
    el.drawerToggle.setAttribute("aria-expanded", "false");
    el.drawerToggle.textContent = "轨迹纠偏";
  }
  syncChrome();
}

function syncChrome() {
  const rail = el.rail.getBoundingClientRect();
  const railGone =
    el.rail.classList.contains("collapsed") || el.rail.classList.contains("behind-pick");
  const pickH = el.pickBar.classList.contains("hidden")
    ? 0
    : Math.ceil(el.pickBar.getBoundingClientRect().height) + 24;
  let left = 48;
  let bottom = Math.max(28, pickH);
  if (!railGone) {
    if (isPhone()) bottom = Math.max(bottom, Math.ceil(window.innerHeight - rail.top));
    else left = Math.max(left, Math.ceil(rail.right) + 16);
  }
  const pad = { top: 48, right: 48, bottom, left };
  document.documentElement.style.setProperty("--chrome-bottom", "0px");
  setViewPadding(pad);
  const key = `${pad.left}:${pad.bottom}`;
  if (key === chromeKey) return;
  chromeKey = key;
  invalidateMap();
  refitMap();
}

function setDetailOpen(open) {
  el.detailFold.classList.toggle("open", open);
  el.sheetToggle.textContent = open ? "收起" : "展开";
  el.sheetToggle.setAttribute("aria-expanded", open ? "true" : "false");
}

function setPreviewOpen(open) {
  el.previewFold.classList.toggle("open", open);
  el.previewToggle.textContent = open ? "收起" : "展开";
  el.previewToggle.setAttribute("aria-expanded", open ? "true" : "false");
}

function initSheet() {
  el.drawerToggle.addEventListener("click", () => {
    setDrawer(!el.rail.classList.contains("expanded"));
  });
  el.sheetToggle.addEventListener("click", () => {
    setDetailOpen(el.sheetToggle.getAttribute("aria-expanded") !== "true");
  });
  el.previewToggle.addEventListener("click", () => {
    setPreviewOpen(el.previewToggle.getAttribute("aria-expanded") !== "true");
  });
  const observer = new ResizeObserver(() => syncPickDrawer());
  observer.observe(el.rail);
  window.addEventListener("resize", () => syncPickDrawer());
  syncPickDrawer();
}

initMap();
setPickHandler(onMapPick);
renderPickMeta();
initSheet();

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register(new URL("../sw.js", import.meta.url));
}
