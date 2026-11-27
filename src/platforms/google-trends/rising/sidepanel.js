import { PRESET_ROOTS } from "../../../shared/root-library.js";
import { panelActivity } from "../../../shared/panel-activity.js";
import {
  STORAGE_KEY,
  TRENDS_ORIGIN,
  DEFAULT_CONFIG,
  DEFAULT_ROOTS,
  isTrendsUrl,
  parseRootList,
  validateConfig,
  rootUrl,
  queryKey,
  buildDetailedRows,
  buildAggregatedRows,
  filterRows,
  summarizeProgress,
  buildCsv,
  buildTsv,
  buildJsonExport,
  exportFilename,
  computeJitterSeconds,
  remainingCooldownSeconds,
} from "./core.js";
import { collectRootTab, trySwitchRootInTab, pause } from "./collector.js";

const $ = id => document.getElementById(id);
const reportActivity = panelActivity();

let state = { config: { ...DEFAULT_CONFIG }, records: {}, cooldownUntil: 0 };
let busy = true;
let restored = false;
let controller = null;
let activeRoot = null;
let workTabId = null;
const librarySelection = new Set();

const year = new Date().getFullYear();
for (const value of [year, year - 1]) {
  $("date").add(new Option(`${value}年`, `${value}-01-01 ${value}-12-31`), $("custom-option"));
}

function status(message, error = false) {
  $("status").textContent = message;
  $("status").dataset.error = String(error);
}

function banner(message = "") {
  $("run-banner").textContent = message;
  $("run-banner").hidden = !message;
}

function setBusy(value) {
  reportActivity(value);
  busy = value;
  const running = Boolean(controller);
  $("config-fields").disabled = value;
  $("feature-home").disabled = value && restored;
  $("feature-compare").setAttribute("aria-disabled", String(value && restored));
  $("feature-analysis").setAttribute("aria-disabled", String(value && restored));
  $("stop-collect").hidden = !running;
  $("stop-collect").disabled = !running || controller.signal.aborted;
  renderControls();
}

function selectValue(id, value) {
  const select = $(id);
  if (id === "date") {
    const known = [...select.options].some(option => option.value === value);
    select.value = known ? value : "custom";
    $("custom-date").hidden = known;
    if (!known) [$("date-start").value, $("date-end").value] = value.split(" ");
    return;
  }
  if (![...select.options].some(option => option.value === value)) {
    select.add(new Option(`页面设置：${value}`, value));
  }
  select.value = value;
}

function readDate() {
  return $("date").value === "custom" ? `${$("date-start").value} ${$("date-end").value}` : $("date").value;
}

function currentRoots() {
  return parseRootList(state.config.roots);
}

function readMinGrowth() {
  const raw = $("min-growth").value.trim();
  if (!raw) return 0;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(100000, parsed) : 0;
}

function syncGrowthPresets(value = readMinGrowth()) {
  for (const button of document.querySelectorAll(".preset-chip[data-min-growth]")) {
    const target = Number(button.dataset.minGrowth);
    button.setAttribute("aria-pressed", String(target === value));
  }
}

function readFormConfig(overrides = {}) {
  return validateConfig({
    roots: $("roots").value,
    date: readDate(),
    geo: $("geo").value,
    intervalSeconds: Number($("interval-seconds").value),
    settleSeconds: Number($("settle-seconds").value),
    maxPages: Number($("max-pages").value),
    batchRestEvery: Number($("batch-rest-every").value),
    batchRestSeconds: Number($("batch-rest-seconds").value),
    jitterEnabled: $("jitter-enabled").checked,
    preferSpaSwitch: $("prefer-spa-switch").checked,
    dedupeExport: $("dedupe-mode").checked,
    minGrowthPercent: readMinGrowth(),
    ...overrides,
  });
}

async function persist(nextState = state) {
  try {
    await chrome.storage.local.set({ [STORAGE_KEY]: nextState });
  } catch {
    throw new Error("本机进度保存失败，当前已采集结果仍可导出，请导出后重试。");
  }
  state = nextState;
}

function visibleLibraryEntries() {
  const term = $("library-search").value.trim().toLowerCase();
  return PRESET_ROOTS.filter(item => `${item.root} ${item.meaning} ${item.examples}`.toLowerCase().includes(term));
}

function renderLibrary() {
  const entries = visibleLibraryEntries();
  $("library-count").textContent = `（${PRESET_ROOTS.length}）`;
  $("library-list").replaceChildren(...entries.map(item => {
    const li = document.createElement("li");
    const label = document.createElement("label");
    label.className = "library-choice";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.value = item.root;
    checkbox.checked = librarySelection.has(item.root.toLowerCase());
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) librarySelection.add(item.root.toLowerCase());
      else librarySelection.delete(item.root.toLowerCase());
      updateLibraryButtons();
    });
    const text = document.createElement("span");
    const word = document.createElement("span");
    word.className = "library-word";
    word.textContent = item.root;
    const meaning = document.createElement("span");
    meaning.className = "library-meaning";
    meaning.textContent = item.meaning;
    text.append(word, meaning);
    label.append(checkbox, text);
    li.append(label);
    return li;
  }));
  $("library-empty").hidden = entries.length > 0;
  updateLibraryButtons();
}

function updateLibraryButtons() {
  $("library-import").textContent = `加入待采集（${librarySelection.size}）`;
  $("library-import").disabled = busy || !librarySelection.size;
  $("library-clear").disabled = busy || !librarySelection.size;
  $("library-select-all").disabled = busy || !visibleLibraryEntries().length;
}

function getVisibleRows() {
  const roots = currentRoots();
  const aggregated = $("dedupe-mode").checked;
  const onlyBreakout = $("only-breakout").checked;
  const minGrowthPercent = readMinGrowth();
  const allRows = aggregated
    ? buildAggregatedRows(roots, state.records, state.config)
    : buildDetailedRows(roots, state.records, state.config);
  const filtered = filterRows(allRows, {
    onlyBreakout,
    minGrowthPercent,
    search: $("result-search").value,
  });
  return { roots, aggregated, onlyBreakout, minGrowthPercent, allRows, filtered };
}

function renderControls() {
  const roots = restored ? currentRoots() : [];
  const summary = summarizeProgress(roots, state.records, state.config);
  const running = Boolean(controller);
  const disabled = busy || !restored;
  $("start-collect").disabled = disabled || !roots.length;
  $("start-collect").textContent = summary.pendingRoots > 0 && summary.pendingRoots < summary.totalRoots
    ? `继续未完成项（${summary.pendingRoots}）`
    : summary.totalRoots > 0 && summary.pendingRoots === 0 && summary.errorRoots === 0
      ? "重新采集全部"
      : `开始采集飙升词（${roots.length}）`;
  $("retry-failed").hidden = running || summary.errorRoots === 0;
  $("retry-failed").disabled = disabled;
  $("retry-failed").textContent = `重试失败项（${summary.errorRoots}）`;
  const hasAnyRecord = summary.doneRoots + summary.emptyRoots + summary.errorRoots > 0;
  $("clear-results").disabled = disabled || !hasAnyRecord;

  const { filtered } = restored ? getVisibleRows() : { filtered: [] };
  const hasRows = filtered.length > 0;
  $("export-csv").disabled = running || !hasRows;
  $("export-json").disabled = running || !hasRows;
  $("copy-table").disabled = running || !hasRows;
  updateLibraryButtons();
}

function renderProgress(roots) {
  const summary = summarizeProgress(roots, state.records, state.config);
  $("editor-count").textContent = `（${roots.length} 个）`;
  $("progress-pill").textContent = `${summary.doneRoots + summary.emptyRoots}/${summary.totalRoots} 已完成`;
  $("root-progress-summary").textContent = `· ${summary.doneRoots} 有词 · ${summary.emptyRoots} 无数据${summary.errorRoots ? ` · ${summary.errorRoots} 失败` : ""}`;
  $("root-empty").hidden = roots.length > 0;

  const items = roots.map((root, index) => {
    const record = state.records[queryKey(root, state.config)];
    const li = document.createElement("li");
    li.className = "root-row";
    const top = document.createElement("div");
    top.className = "root-row-top";
    const main = document.createElement("div");
    main.className = "root-row-main";
    const idx = document.createElement("span");
    idx.className = "root-index";
    idx.textContent = `${index + 1}.`;
    const name = document.createElement("span");
    name.className = "root-name";
    name.textContent = root;
    name.title = root;
    main.append(idx, name);

    const side = document.createElement("div");
    side.className = "root-row-side";
    const pill = document.createElement("span");
    pill.className = "state-pill";
    const isWorking = activeRoot && activeRoot.toLowerCase() === root.toLowerCase();
    const stateName = isWorking ? "working" : (record?.state || "pending");
    pill.dataset.state = stateName;
    if (stateName === "working") pill.textContent = "采集中…";
    else if (stateName === "done") pill.textContent = `${record.items.length} 词`;
    else if (stateName === "empty") pill.textContent = "无数据";
    else if (stateName === "error") {
      pill.textContent = "失败";
      pill.title = record.error || "采集失败";
    } else pill.textContent = "待采集";

    const retryOne = document.createElement("button");
    retryOne.type = "button";
    retryOne.className = "mini-btn";
    retryOne.textContent = record?.state === "done" || record?.state === "empty" ? "重采" : "采集";
    retryOne.disabled = busy;
    retryOne.addEventListener("click", () => startCollection([root], { force: true }));

    side.append(pill, retryOne);
    top.append(main, side);
    li.append(top);
    if (stateName === "error" && record?.error) {
      const err = document.createElement("p");
      err.className = "root-error";
      err.textContent = record.error;
      li.append(err);
    }
    return li;
  });
  $("root-progress-list").replaceChildren(...items);
}

function renderResults() {
  const { roots, aggregated, minGrowthPercent, allRows, filtered } = getVisibleRows();
  syncGrowthPresets(minGrowthPercent);
  const summary = summarizeProgress(roots, state.records, state.config);
  const hasFilter = minGrowthPercent > 0 || $("only-breakout").checked || Boolean($("result-search").value.trim());
  $("result-pill").textContent = hasFilter
    ? `符合 ${filtered.length} / ${allRows.length} 条`
    : aggregated
      ? `去重 ${summary.uniqueQueries} 词 · ${summary.breakoutQueries} 飙升`
      : `共 ${summary.totalRawRows} 条 · ${summary.breakoutQueries} 飙升`;

  const hasRows = filtered.length > 0;
  $("table-wrap").hidden = !hasRows;
  $("result-empty").hidden = hasRows;
  if (!hasRows) {
    $("result-empty").textContent = allRows.length
      ? "当前筛选条件下没有匹配的飙升子词，可降低涨幅门槛、清空搜索词或取消“仅看飙升”。"
      : "尚未采集到飙升子词。点击上方“开始采集飙升词”，插件会自动逐个抓取并汇总到这里。";
    $("table-note").hidden = true;
    renderControls();
    return;
  }

  const headRow = document.createElement("tr");
  const headers = aggregated
    ? ["飙升子词", "涨幅", "热度", "命中根词"]
    : ["根词", "飙升子词", "涨幅", "热度"];
  for (const title of headers) {
    const th = document.createElement("th");
    th.textContent = title;
    headRow.append(th);
  }
  $("result-head").replaceChildren(headRow);

  const previewLimit = 100;
  const preview = filtered.slice(0, previewLimit);
  $("result-body").replaceChildren(...preview.map(row => {
    const tr = document.createElement("tr");
    const makeQueryCell = () => {
      const td = document.createElement("td");
      const link = document.createElement("a");
      link.className = "query-link";
      link.href = rootUrl(row.query, state.config);
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = row.query;
      link.title = `在 Google Trends 查看 ${row.query}`;
      td.append(link);
      if (row.translation) {
        const trans = document.createElement("span");
        trans.className = "query-translation";
        trans.textContent = row.translation;
        td.append(trans);
      }
      return td;
    };
    const makeGrowthCell = () => {
      const td = document.createElement("td");
      const badge = document.createElement("span");
      badge.className = "growth-badge";
      badge.dataset.breakout = String(Boolean(row.isBreakout));
      badge.textContent = row.growth || "—";
      td.append(badge);
      return td;
    };
    const makeInterestCell = () => {
      const td = document.createElement("td");
      td.textContent = row.interest === null || row.interest === undefined ? "—" : String(row.interest);
      return td;
    };

    if (aggregated) {
      const rootsTd = document.createElement("td");
      rootsTd.className = "roots-cell";
      rootsTd.textContent = row.rootCount > 1 ? `(${row.rootCount}) ${row.roots.join(", ")}` : row.roots[0];
      tr.append(makeQueryCell(), makeGrowthCell(), makeInterestCell(), rootsTd);
    } else {
      const rootTd = document.createElement("td");
      rootTd.className = "roots-cell";
      rootTd.textContent = `${row.root} #${row.rank}`;
      tr.append(rootTd, makeQueryCell(), makeGrowthCell(), makeInterestCell());
    }
    return tr;
  }));

  $("table-note").hidden = false;
  $("table-note").textContent = filtered.length > previewLimit
    ? `显示前 ${previewLimit} 条，共 ${filtered.length} 条符合条件。导出 CSV / JSON 会包含全部 ${filtered.length} 条。`
    : `共 ${filtered.length} 条结果，可直接导出 CSV / JSON 或复制表格交给 Agent 分析。`;
  renderControls();
}

function renderAll() {
  const roots = currentRoots();
  renderProgress(roots);
  renderResults();
}

async function checkPageAccess() {
  if (!await chrome.permissions.contains({ origins: [`${TRENDS_ORIGIN}/*`] })) {
    throw new Error("请在扩展管理页允许 SEO Helper 访问 Google Trends。");
  }
}

async function findTrendsTab() {
  if (workTabId !== null) {
    try {
      const tab = await chrome.tabs.get(workTabId);
      if (tab && isTrendsUrl(tab.pendingUrl || tab.url)) return tab;
    } catch {
      workTabId = null;
    }
  }
  const tabs = await chrome.tabs.query({ currentWindow: true, url: `${TRENDS_ORIGIN}/*` });
  const matches = tabs.filter(tab => isTrendsUrl(tab.pendingUrl || tab.url));
  return matches.find(tab => tab.active) || matches[0] || null;
}

function canTrySpaSwitch(currentUrl, targetUrl) {
  if (!isTrendsUrl(currentUrl) || !isTrendsUrl(targetUrl)) return false;
  const cur = new URL(currentUrl);
  const next = new URL(targetUrl);
  if (cur.pathname !== "/explore" && cur.pathname !== "/explore/") return false;
  const curQ = (cur.searchParams.get("q") || "").trim();
  const nextQ = (next.searchParams.get("q") || "").trim();
  if (!curQ || curQ.includes(",") || curQ.toLowerCase() === nextQ.toLowerCase()) return false;
  const curDate = (cur.searchParams.get("date") || "").replace(/\s+/g, " ").trim();
  const nextDate = (next.searchParams.get("date") || "").replace(/\s+/g, " ").trim();
  if (curDate !== nextDate && !(curDate === "" && nextDate === "today 12-m")) return false;
  const curGeo = (cur.searchParams.get("geo") || "").trim().toUpperCase();
  const nextGeo = (next.searchParams.get("geo") || "").trim().toUpperCase();
  return curGeo === nextGeo;
}

async function openRootTab(url, { root = "", preferSpaSwitch = false, signal } = {}) {
  let tab = null;
  if (workTabId !== null) {
    try { tab = await chrome.tabs.get(workTabId); }
    catch { workTabId = null; }
  }
  if (!tab) {
    const existing = await findTrendsTab();
    if (existing) tab = existing;
  }
  if (tab && preferSpaSwitch && root && canTrySpaSwitch(tab.pendingUrl || tab.url, url)) {
    await chrome.tabs.update(tab.id, { active: true });
    const spa = await trySwitchRootInTab(tab.id, root, url, { signal });
    if (spa.switched) {
      workTabId = tab.id;
      return { tab, previousFingerprint: spa.previousFingerprint, viaSpa: true };
    }
  }
  let updated;
  if (tab) {
    const sameExactUrl = (tab.pendingUrl || tab.url) === url;
    updated = await chrome.tabs.update(tab.id, { url, active: true });
    if (sameExactUrl) await chrome.tabs.reload(tab.id);
  } else {
    updated = await chrome.tabs.create({ url, active: true });
  }
  workTabId = updated.id;
  return { tab: updated, previousFingerprint: null, viaSpa: false };
}

async function runAction(action) {
  if (busy) return;
  setBusy(true);
  try { await action(); }
  catch (error) { status(error.message, true); }
  finally { setBusy(false); }
}

async function saveConfigFromForm(message, overrides = {}) {
  const nextConfig = readFormConfig(overrides);
  await persist({ ...state, config: nextConfig });
  $("roots").value = state.config.roots;
  $("interval-seconds").value = String(state.config.intervalSeconds);
  $("settle-seconds").value = String(state.config.settleSeconds);
  $("max-pages").value = String(state.config.maxPages);
  $("batch-rest-every").value = String(state.config.batchRestEvery);
  $("batch-rest-seconds").value = String(state.config.batchRestSeconds);
  $("jitter-enabled").checked = state.config.jitterEnabled;
  $("prefer-spa-switch").checked = state.config.preferSpaSwitch;
  $("dedupe-mode").checked = state.config.dedupeExport;
  $("min-growth").value = String(state.config.minGrowthPercent ?? 0);
  syncGrowthPresets(state.config.minGrowthPercent ?? 0);
  selectValue("date", state.config.date);
  selectValue("geo", state.config.geo);
  renderAll();
  if (message) status(message);
}

async function startCollection(targetRoots = null, { force = false, onlyFailed = false } = {}) {
  if (busy || controller) return;
  let nextConfig;
  try {
    nextConfig = readFormConfig();
  } catch (error) {
    status(error.message, true);
    return;
  }
  if (nextConfig.roots !== state.config.roots) {
    status("请先点击“保存词根”后再开始采集。", true);
    return;
  }
  const allRoots = parseRootList(state.config.roots);
  const scope = targetRoots || allRoots;
  if (!scope.length) {
    status("请先添加至少一个词根。", true);
    return;
  }

  let queue;
  if (force) {
    queue = [...scope];
  } else if (onlyFailed) {
    queue = scope.filter(root => state.records[queryKey(root, state.config)]?.state === "error");
  } else {
    const pending = scope.filter(root => {
      const rec = state.records[queryKey(root, state.config)];
      return !rec || rec.state === "pending" || rec.state === "working";
    });
    queue = pending.length ? pending : [...scope];
  }
  if (!queue.length) {
    status("没有需要采集的词根。");
    return;
  }

  controller = new AbortController();
  setBusy(true);
  $("root-progress-box").open = true;
  let completed = 0;
  let failedCount = 0;
  let consecutiveSoftBlanks = 0;
  let lastError = "";
  let foundTotal = 0;

  try {
    await checkPageAccess();

    const cooldownRemain = remainingCooldownSeconds(state.cooldownUntil);
    if (cooldownRemain > 0) {
      for (let remain = cooldownRemain; remain > 0; remain--) {
        controller.signal.throwIfAborted();
        banner(`风控冷却保护中，等待 ${remain} 秒后再发起采集（可随时停止）…`);
        status(`上次触发 Google Trends 风控，冷却倒计时 ${remain} 秒…`);
        await pause(1000, controller.signal);
      }
      await persist({ ...state, cooldownUntil: 0 }).catch(() => {});
    }

    const existingTab = await findTrendsTab();
    const baseUrl = existingTab?.pendingUrl || existingTab?.url;
    let processedInRun = 0;

    for (let index = 0; index < queue.length; index++) {
      controller.signal.throwIfAborted();
      const root = queue[index];
      const key = queryKey(root, state.config);
      const url = rootUrl(root, state.config, baseUrl);
      activeRoot = root;
      state.records[key] = { ...(state.records[key] || {}), root, url, state: "working" };
      banner(`正在采集 ${index + 1} / ${queue.length}：${root}（请勿手动切换该 Trends 标签页）`);
      status(`正在读取「${root}」的热度上升查询…`);
      renderProgress(allRoots);

      try {
        const opened = await openRootTab(url, {
          root,
          preferSpaSwitch: state.config.preferSpaSwitch,
          signal: controller.signal,
        });
        controller.signal.throwIfAborted();
        if (opened.viaSpa) {
          banner(`正在采集 ${index + 1} / ${queue.length}：${root}（已页内无刷新换词）`);
        }
        const capture = await collectRootTab(opened.tab.id, url, {
          signal: controller.signal,
          settleMs: state.config.settleSeconds * 1000,
          maxPages: state.config.maxPages,
          minGrowthPercent: readMinGrowth(),
          onlyBreakout: $("only-breakout").checked,
          jitterEnabled: state.config.jitterEnabled,
          initialPreviousFingerprint: opened.previousFingerprint,
          onStatus: msg => {
            banner(`正在采集 ${index + 1} / ${queue.length}：${root} · ${msg}`);
            status(`「${root}」${msg}`);
          },
        });
        consecutiveSoftBlanks = 0;
        processedInRun++;
        state.records[key] = {
          root,
          url: capture.url,
          state: capture.empty ? "empty" : "done",
          items: capture.items,
          pageCount: capture.pageCount,
          capturedAt: capture.capturedAt,
        };
        completed++;
        foundTotal += capture.items.length;
        await persist({ ...state, cooldownUntil: 0, records: { ...state.records } });
        renderAll();
      } catch (error) {
        if (controller.signal.aborted) {
          state.records[key] = { root, url, state: "pending" };
          await persist({ ...state, records: { ...state.records } }).catch(() => {});
          throw error;
        }
        if (error.rateLimited || error.fatal) {
          // Pause without failing remaining roots and record a 60s cooldown on rate limits.
          const nextCooldown = error.rateLimited ? Date.now() + 60_000 : state.cooldownUntil || 0;
          state.records[key] = { root, url, state: "pending" };
          await persist({ ...state, cooldownUntil: nextCooldown, records: { ...state.records } }).catch(() => {});
          throw error;
        }
        if (error.softBlank) {
          consecutiveSoftBlanks++;
          if (consecutiveSoftBlanks >= 3 && queue.length > 1) {
            state.records[key] = { root, url, state: "pending" };
            await persist({ ...state, cooldownUntil: Date.now() + 60_000, records: { ...state.records } }).catch(() => {});
            throw new Error("连续 3 个词根遇到 Google Trends 后端空榜单（静默限流），已自动暂停并开启 60 秒冷却。请稍候再点击“继续未完成项”。");
          }
        } else {
          consecutiveSoftBlanks = 0;
        }
        failedCount++;
        lastError = error.message;
        state.records[key] = {
          root,
          url,
          state: "error",
          items: [],
          pageCount: 0,
          error: error.message,
          capturedAt: new Date().toISOString(),
        };
        await persist({ ...state, records: { ...state.records } });
        renderAll();
      }

      if (index < queue.length - 1) {
        const restEvery = state.config.batchRestEvery;
        const shouldLongRest = restEvery > 0 && processedInRun > 0 && processedInRun % restEvery === 0;
        if (shouldLongRest) {
          const restSec = computeJitterSeconds(state.config.batchRestSeconds, {
            enabled: state.config.jitterEnabled,
            minSeconds: 10,
            minFactor: 0.85,
            maxFactor: 1.25,
          });
          for (let remain = restSec; remain > 0; remain--) {
            controller.signal.throwIfAborted();
            banner(`已连续完成 ${processedInRun} 个词根，进入防风控长休息，还剩 ${remain} 秒（下个：${index + 2} / ${queue.length}）…`);
            status(`阶段性防风控休息中，还剩 ${remain} 秒…`);
            await pause(1000, controller.signal);
          }
        } else {
          const waitSec = computeJitterSeconds(state.config.intervalSeconds, {
            enabled: state.config.jitterEnabled,
            minSeconds: 2,
          });
          for (let remain = waitSec; remain > 0; remain--) {
            controller.signal.throwIfAborted();
            banner(`已完成「${root}」，等待 ${remain} 秒后采集下一个词根（${index + 2} / ${queue.length}）…`);
            await pause(1000, controller.signal);
          }
        }
      }
    }

    const summary = summarizeProgress(allRoots, state.records, state.config);
    if (failedCount > 0 && completed === 0) {
      status(`采集失败（${failedCount} 个词根）：${lastError}`, true);
    } else if (failedCount > 0) {
      status(`本轮完成 ${completed} 个词根、失败 ${failedCount} 个（${lastError}）；当前汇总去重 ${summary.uniqueQueries} 个飙升词。`, true);
    } else {
      status(`本轮完成 ${completed} 个词根，新采集 ${foundTotal} 条；当前汇总去重 ${summary.uniqueQueries} 个飙升词（其中 ${summary.breakoutQueries} 个 Breakout）。`);
    }
  } catch (error) {
    if (controller.signal.aborted) {
      status("已停止采集，已完成的词根和飙升词已保存，可导出或稍后继续未完成项。");
    } else {
      status(error.message, true);
    }
  } finally {
    activeRoot = null;
    controller = null;
    banner("");
    setBusy(false);
    renderAll();
  }
}

function downloadText(content, filename, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

$("export-csv").addEventListener("click", () => {
  const { aggregated, filtered } = getVisibleRows();
  if (!filtered.length) return;
  const csv = buildCsv(filtered, { aggregated });
  const filename = exportFilename(state.config, { aggregated, ext: "csv" });
  downloadText(csv, filename, "text/csv;charset=utf-8");
  status(`已导出 CSV：${filename}（${filtered.length} 条，可直接交给 Agent 分析）。`);
});

$("export-json").addEventListener("click", () => {
  const { roots, aggregated, onlyBreakout, minGrowthPercent, filtered } = getVisibleRows();
  if (!filtered.length) return;
  const json = buildJsonExport({
    roots,
    records: state.records,
    config: state.config,
    rows: filtered,
    aggregated,
    onlyBreakout,
    minGrowthPercent,
  });
  const filename = exportFilename(state.config, { aggregated, ext: "json" });
  downloadText(json, filename, "application/json;charset=utf-8");
  status(`已导出 JSON：${filename}（${filtered.length} 条，可直接交给 Agent 分析）。`);
});

$("copy-table").addEventListener("click", async () => {
  const { aggregated, filtered } = getVisibleRows();
  if (!filtered.length) return;
  try {
    await navigator.clipboard.writeText(buildTsv(filtered, { aggregated }));
    status(`已复制 ${filtered.length} 条汇总表格（TSV），可直接粘贴给 Agent 或表格软件。`);
  } catch (error) {
    status(`复制失败：${error.message}`, true);
  }
});

$("start-collect").addEventListener("click", () => startCollection());
$("stop-collect").addEventListener("click", () => {
  if (!controller) return;
  controller.abort();
  $("stop-collect").disabled = true;
  status("正在停止采集…");
});
$("retry-failed").addEventListener("click", () => startCollection(null, { onlyFailed: true }));

$("clear-results").addEventListener("click", () => runAction(async () => {
  const roots = currentRoots();
  if (!confirm("清空当前时间与地区条件下的已采集飙升词记录？词根列表会保留。")) return;
  const nextRecords = { ...state.records };
  for (const root of roots) delete nextRecords[queryKey(root, state.config)];
  await persist({ ...state, records: nextRecords });
  renderAll();
  status("已清空当前条件下的采集结果。");
}));

$("save-roots").addEventListener("click", () => runAction(async () => {
  await saveConfigFromForm("词根列表已保存，点击“开始采集飙升词”开始抓取。");
  $("root-editor").open = !state.config.roots;
}));

$("restore-preset").addEventListener("click", () => runAction(async () => {
  $("roots").value = DEFAULT_ROOTS;
  await saveConfigFromForm("已填入 51 个预制词根并保存。");
  $("root-editor").open = false;
}));

$("save-settings").addEventListener("click", () => runAction(async () => {
  await saveConfigFromForm("采集节奏与翻页设置已保存。");
}));

for (const id of ["date", "geo"]) {
  $(id).addEventListener("change", () => {
    if (id === "date") {
      $("custom-date").hidden = $("date").value !== "custom";
      if ($("date").value === "custom") {
        status("选择开始和结束日期后，点击“应用日期”。");
        $("date-start").focus();
        return;
      }
    }
    runAction(() => saveConfigFromForm("筛选条件已保存，采集和汇总将按新条件隔离。"));
  });
}

$("apply-date").addEventListener("click", () => runAction(() => saveConfigFromForm("自定义日期已应用。")));

$("use-current").addEventListener("click", () => runAction(async () => {
  await checkPageAccess();
  const tab = await findTrendsTab();
  if (!tab) throw new Error("请先在当前窗口打开 Google Trends 页面。");
  const url = new URL(tab.pendingUrl || tab.url);
  await saveConfigFromForm("已读取当前 Trends 页面的时间与地区。", {
    date: url.searchParams.get("date") || "today 12-m",
    geo: url.searchParams.get("geo") || "",
  });
}));

$("library-search").addEventListener("input", renderLibrary);
$("library-select-all").addEventListener("click", () => {
  for (const item of visibleLibraryEntries()) librarySelection.add(item.root.toLowerCase());
  renderLibrary();
});
$("library-clear").addEventListener("click", () => {
  librarySelection.clear();
  renderLibrary();
});
$("library-import").addEventListener("click", () => runAction(async () => {
  const existing = parseRootList($("roots").value);
  const existingKeys = new Set(existing.map(item => item.toLowerCase()));
  const selected = PRESET_ROOTS
    .filter(item => librarySelection.has(item.root.toLowerCase()))
    .map(item => item.root)
    .filter(item => !existingKeys.has(item.toLowerCase()));
  if (!selected.length) {
    status("所选词根已在待采集列表中。");
    return;
  }
  const merged = [...existing, ...selected];
  if (merged.length > 200) throw new Error("词根总数最多 200 个，请减少选择。");
  $("roots").value = merged.join("\n");
  await saveConfigFromForm(`已加入 ${selected.length} 个词根到待采集列表。`);
  librarySelection.clear();
  renderLibrary();
  $("root-library").open = false;
}));

$("result-search").addEventListener("input", renderResults);
$("only-breakout").addEventListener("change", renderResults);
function updateMinGrowth(nextValue, persistNow = false) {
  if (nextValue !== undefined) $("min-growth").value = String(nextValue);
  const minGrowthPercent = readMinGrowth();
  renderResults();
  if (persistNow && !busy && restored) {
    persist({ ...state, config: { ...state.config, minGrowthPercent } }).catch(() => {});
  }
}
$("min-growth").addEventListener("input", () => updateMinGrowth(undefined, false));
$("min-growth").addEventListener("change", () => updateMinGrowth(readMinGrowth(), true));
for (const button of document.querySelectorAll(".preset-chip[data-min-growth]")) {
  button.addEventListener("click", () => updateMinGrowth(Number(button.dataset.minGrowth), true));
}
$("dedupe-mode").addEventListener("change", () => {
  renderResults();
  if (!busy && restored) {
    persist({ ...state, config: { ...state.config, dedupeExport: $("dedupe-mode").checked } }).catch(() => {});
  }
});

function navigate(url) {
  if (busy && restored) return;
  if (!restored) { location.href = url; return; }
  runAction(async () => {
    await saveConfigFromForm("");
    location.href = url;
  });
}

$("feature-home").addEventListener("click", () => navigate(chrome.runtime.getURL("src/app/sidepanel.html")));
$("feature-compare").addEventListener("click", event => { event.preventDefault(); navigate(event.currentTarget.href); });
$("feature-analysis").addEventListener("click", event => { event.preventDefault(); navigate(event.currentTarget.href); });

try {
  const saved = (await chrome.storage.local.get(STORAGE_KEY))[STORAGE_KEY];
  if (saved) {
    const config = validateConfig({ ...DEFAULT_CONFIG, ...(saved.config || {}) });
    const records = saved.records && typeof saved.records === "object" ? { ...saved.records } : {};
    for (const [key, record] of Object.entries(records)) {
      if (record?.state === "working") {
        records[key] = { ...record, state: "pending" };
      }
    }
    const cooldownUntil = Number.isFinite(Number(saved.cooldownUntil)) ? Number(saved.cooldownUntil) : 0;
    state = { config, records, cooldownUntil };
  }
  restored = true;
} catch (error) {
  status(`无法恢复词根拓词记录，请重新打开侧栏后重试：${error.message}`, true);
}

$("roots").value = state.config.roots;
$("root-editor").open = !state.config.roots;
$("interval-seconds").value = String(state.config.intervalSeconds);
$("settle-seconds").value = String(state.config.settleSeconds);
$("max-pages").value = String(state.config.maxPages);
$("batch-rest-every").value = String(state.config.batchRestEvery);
$("batch-rest-seconds").value = String(state.config.batchRestSeconds);
$("jitter-enabled").checked = state.config.jitterEnabled;
$("prefer-spa-switch").checked = state.config.preferSpaSwitch;
$("dedupe-mode").checked = state.config.dedupeExport;
$("min-growth").value = String(state.config.minGrowthPercent ?? 0);
syncGrowthPresets(state.config.minGrowthPercent ?? 0);
const initialCooldown = remainingCooldownSeconds(state.cooldownUntil);
if (initialCooldown > 0) {
  status(`风控冷却保护中（剩余约 ${initialCooldown} 秒），点击继续时会自动等待冷却完成。`);
}
selectValue("date", state.config.date);
selectValue("geo", state.config.geo);
renderLibrary();
renderAll();
setBusy(!restored);
$("feature-home").disabled = false;
$("feature-compare").setAttribute("aria-disabled", "false");
$("feature-analysis").setAttribute("aria-disabled", "false");
