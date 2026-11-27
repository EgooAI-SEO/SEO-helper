import { isTrendsUrl } from "../explore.js";
import { mergeRisingPages } from "./core.js";

// Serialized into the Google Trends tab by chrome.scripting. Must stay self-contained.
export function readRisingQueriesPage() {
  const visible = node => {
    if (!node || !node.isConnected) return false;
    if (node.closest('[hidden], [aria-hidden="true"]')) return false;
    const style = getComputedStyle(node);
    return style.visibility !== "hidden" && style.display !== "none" && node.getClientRects().length > 0;
  };
  const cleanText = node => {
    if (!node) return "";
    const copy = node.cloneNode(true);
    for (const item of copy.querySelectorAll("[data-seo-helper-translation]")) item.remove();
    return (copy.textContent || "").replace(/\s+/g, " ").trim();
  };
  const translationText = node => {
    const item = node?.querySelector("[data-seo-helper-translation]");
    return item ? (item.textContent || "").replace(/\s+/g, " ").trim() : "";
  };

  const href = location.href;
  const bodyText = document.body?.innerText || "";
  const titleText = document.title || "";
  const base = {
    url: href,
    title: titleText,
    busy: [...document.querySelectorAll('[aria-busy="true"], [role="progressbar"], .loading, .fe-loading, md-progress-linear, md-progress-circular')].some(visible),
  };

  if (
    location.hostname === "accounts.google.com"
    || [...document.querySelectorAll('input[type="password"]')].some(visible)
    || /\bSign in to continue\b|登录以继续使用|请先登录 Google/i.test(bodyText)
  ) {
    return { ...base, fatal: true, error: "请先在 Google Trends 页面登录 Google 账号，再继续采集。" };
  }

  if (
    /\b429\b|too many requests|unusual traffic|发送的请求过多|请求次数过多|异常流量|我们检测到.*异常|reCAPTCHA|请验证您是人类|verify you are human/i.test(`${titleText}\n${bodyText}`)
    || [...document.querySelectorAll('iframe[src*="recaptcha"], #captcha-form')].some(visible)
  ) {
    return { ...base, rateLimited: true, error: "Google Trends 触发访问限流或人机验证，请稍候或在网页处理后再点击“继续未完成项”。" };
  }

  const TOPIC_HEADING = /(?:^|\s)(?:热门主题|热度上升的主题|飙升主题|相关主题|Top topics|Rising topics|Related topics|主题|Topics?)(?:\s|$)/i;
  const TOP_QUERY_HEADING = /^(?:热门查询|Top queries|热门|Top)$/i;
  const RISING_QUERY_HEADING = /^(?:热度上升的查询|飙升查询|上升查询|Rising queries|Breakout queries)$/i;
  const RELATED_QUERY_HEADING = /^(?:相关查询|Related queries|What people searched for)$/i;
  const EMPTY_TEXT = /没有足够的数据|暂无数据|未找到(?:任何)?(?:相关)?查询|doesn't have enough data|not enough search volume|no data available|nothing to show/i;
  const GROWTH_VALUE = /^(?:飙升|Breakout|[+-]\s*[\d,]+(?:\.\d+)?\s*%)$/i;

  const isTopicNode = node => {
    if (!node) return false;
    if (node.closest('trends-widget[widget-name="RELATED_TOPICS"], [data-topic-list]')) return true;
    const ths = [...node.querySelectorAll("th")].map(th => cleanText(th));
    if (ths.some(text => /^(?:主题|Topic)$/i.test(text))) return true;
    return false;
  };

  const sectionHeadingText = container => {
    const scope = container.closest("section, article, trends-widget, [data-query-list], related-queries") || container.parentElement;
    if (!scope) return "";
    const candidates = [...scope.querySelectorAll('h1, h2, h3, h4, [role="heading"], .fe-atoms-generic-title, :scope > div:first-child, :scope > header')];
    for (const candidate of candidates) {
      if (candidate.contains(container) && candidate !== scope) continue;
      if (container.contains(candidate)) continue;
      const text = cleanText(candidate);
      if (text && text.length <= 60) return text;
    }
    return "";
  };

  const findRisingContainer = () => {
    // 1. Explicit Rising Queries section heading (New Explore primary layout).
    for (const heading of document.querySelectorAll('h1, h2, h3, h4, [role="heading"], .fe-atoms-generic-title, section > div, article > div, div > span')) {
      if (!visible(heading)) continue;
      const text = cleanText(heading);
      if (!RISING_QUERY_HEADING.test(text)) continue;
      let parent = heading.parentElement;
      for (let depth = 0; parent && depth < 6; depth++, parent = parent.parentElement) {
        if (parent === document.body) break;
        if (isTopicNode(parent)) break;
        const hasTableOrItems = parent.querySelector('table, tr, [data-query], [data-keyword], a[href*="explore"]');
        const hasEmpty = EMPTY_TEXT.test(parent.innerText || "");
        if (hasTableOrItems || hasEmpty) {
          // Make sure this ancestor doesn't also wrap a separate Top queries section.
          const hasTopSibling = [...parent.querySelectorAll('h1, h2, h3, h4, [role="heading"], section > div')].some(node => node !== heading && TOP_QUERY_HEADING.test(cleanText(node)));
          if (!hasTopSibling) return { container: parent, kind: "explicit-rising" };
        }
      }
    }

    // 2. New Explore table with Query + Change columns (excluding Topics & Top queries).
    const tables = [...document.querySelectorAll("table")].filter(table => visible(table) && !isTopicNode(table));
    const scoredTables = [];
    for (const table of tables) {
      const headers = [...table.querySelectorAll("thead th, tr:first-child th")].map(th => cleanText(th));
      const hasQueryHeader = headers.some(text => /^(?:查询|Query|Search term)$/i.test(text));
      if (!hasQueryHeader) continue;
      const hasGrowthHeader = headers.some(text => /变化|涨幅|增长|趋势|Change|Increase|Growth|Rising/i.test(text));
      const scope = table.closest("section, article") || table.parentElement;
      const heading = sectionHeadingText(table);
      if (TOPIC_HEADING.test(heading) || TOP_QUERY_HEADING.test(heading)) continue;
      const bodyCells = [...table.querySelectorAll("tbody td")].map(td => cleanText(td));
      const hasRisingCell = bodyCells.some(text => GROWTH_VALUE.test(text));
      let score = 0;
      if (RISING_QUERY_HEADING.test(heading)) score += 100;
      if (hasGrowthHeader) score += 20;
      if (hasRisingCell) score += 30;
      if (score > 0) scoredTables.push({ container: scope || table, table, score });
    }
    if (scoredTables.length) {
      scoredTables.sort((a, b) => b.score - a.score);
      return { container: scoredTables[0].container, kind: "table-rising" };
    }

    // 3. Classic Trends widget or tabbed Related Queries card.
    const widgets = [...document.querySelectorAll('trends-widget[widget-name="RELATED_QUERIES"], [data-query-list], related-queries')].filter(visible);
    for (const widget of widgets) {
      if (!isTopicNode(widget)) return { container: widget, kind: "related-widget" };
    }
    for (const heading of document.querySelectorAll('h1, h2, h3, h4, [role="heading"], .fe-atoms-generic-title')) {
      if (!visible(heading) || !RELATED_QUERY_HEADING.test(cleanText(heading))) continue;
      let parent = heading.parentElement;
      for (let depth = 0; parent && depth < 5; depth++, parent = parent.parentElement) {
        if (parent === document.body || isTopicNode(parent)) break;
        if (parent.querySelector('table, tr, a[href*="explore"], [data-query], [data-keyword]') || EMPTY_TEXT.test(parent.innerText || "")) {
          return { container: parent, kind: "related-widget" };
        }
      }
    }
    return null;
  };

  const findNextButton = container => {
    if (!container) return null;
    const selectors = [
      'button[aria-label*="下一页"]',
      'button[aria-label*="Next" i]',
      'button[title*="下一页"]',
      'button[title*="Next" i]',
      '[role="button"][aria-label*="下一页"]',
      '[role="button"][aria-label*="Next" i]',
      ".arrow-right-active",
      '[data-action="next"]',
    ];
    for (const button of container.querySelectorAll(selectors.join(","))) {
      if (!visible(button)) continue;
      const disabled = button.disabled || button.getAttribute("aria-disabled") === "true" || button.classList.contains("disabled");
      return { button, enabled: !disabled };
    }
    return null;
  };

  const checkNeedsSwitchToRising = container => {
    const controls = [...container.querySelectorAll('[role="tab"], button, [role="option"]')].filter(visible);
    const risingTab = controls.find(node => /^(?:热度上升|飙升|Rising)$/i.test(cleanText(node)));
    if (!risingTab) return false;
    const isSelected = risingTab.getAttribute("aria-selected") === "true" || risingTab.getAttribute("aria-pressed") === "true" || risingTab.classList.contains("active");
    if (isSelected) return false;
    const topTab = controls.find(node => /^(?:热门|Top)$/i.test(cleanText(node)) && (node.getAttribute("aria-selected") === "true" || node.getAttribute("aria-pressed") === "true" || node.classList.contains("active")));
    return Boolean(topTab);
  };

  const found = findRisingContainer();
  if (!found) {
    if (!base.busy && EMPTY_TEXT.test(bodyText)) {
      return { ...base, empty: true, rows: [], hasNext: false };
    }
    return { ...base, error: "尚未识别到 Google Trends 热度上升查询列表，请确认页面已完成加载。" };
  }

  const { container, kind } = found;
  if (kind === "related-widget" && checkNeedsSwitchToRising(container)) {
    return { ...base, needsSwitchToRising: true, rows: [], hasNext: false };
  }

  const rows = [];
  const table = container.matches("table") ? container : container.querySelector("table");
  if (table && visible(table) && !isTopicNode(table)) {
    const headers = [...table.querySelectorAll("thead th, tr:first-child th")].map(th => cleanText(th));
    let queryCol = headers.findIndex(text => /^(?:查询|Query|Search term)$/i.test(text));
    let interestCol = headers.findIndex(text => /搜索热度|Search interest|热度|Interest/i.test(text));
    let growthCol = headers.findIndex(text => /变化|涨幅|增长|趋势|Change|Increase|Growth|Rising/i.test(text));
    const rankCol = headers.findIndex(text => /^(?:排名|#|Rank)?$/i.test(text));
    if (queryCol < 0) queryCol = headers.length >= 2 ? 1 : 0;
    const bodyRows = [...table.querySelectorAll("tbody tr")].filter(tr => visible(tr) && !tr.querySelector("th"));
    for (const tr of bodyRows) {
      const cells = [...tr.querySelectorAll('td, [role="cell"]')];
      if (cells.length <= queryCol) continue;
      const queryCell = cells[queryCol];
      const query = cleanText(queryCell.querySelector("div > span, a, [data-query-text], .query-text") || queryCell);
      if (!query || /^(\/m\/|\/g\/)/.test(query)) continue;
      const translation = translationText(queryCell);
      let growth = growthCol >= 0 && cells[growthCol] ? cleanText(cells[growthCol]) : "";
      if (!growth) {
        const matched = cells.map(cleanText).find(text => GROWTH_VALUE.test(text));
        if (matched) growth = matched;
      }
      let interest = null;
      if (interestCol >= 0 && cells[interestCol]) {
        const val = cleanText(cells[interestCol]);
        if (/^\d+(?:\.\d+)?$/.test(val)) interest = Number(val);
      }
      let rank = rows.length + 1;
      if (rankCol >= 0 && rankCol !== queryCol && cells[rankCol]) {
        const parsed = Number.parseInt(cleanText(cells[rankCol]), 10);
        if (Number.isInteger(parsed) && parsed > 0) rank = parsed;
      }
      rows.push({ rank, query, translation, growth, interest });
    }
  } else {
    const items = [...container.querySelectorAll('a.progress-label, a[href*="explore?"], [data-query], [data-keyword]')].filter(node => {
      if (!visible(node)) return false;
      if (node.closest('[role="menu"], .item-menu') || node.getAttribute("role") === "menuitem") return false;
      return true;
    });
    for (const node of items) {
      const labelNode = node.querySelector(".label-text, [data-query-text], .query-text") || node;
      let query = node.dataset?.query || node.dataset?.keyword || cleanText(labelNode.querySelector('[ng-bind="bidiText"]') || labelNode);
      if (!query && node.matches("a")) {
        try { query = new URL(node.href, location.href).searchParams.get("q") || ""; } catch { /* ignore */ }
      }
      if (!query || /^(\/m\/|\/g\/)/.test(query) || query.includes(",")) continue;
      const translation = translationText(labelNode);
      const spans = [...node.querySelectorAll("span, div")].map(cleanText);
      const growthNode = node.querySelector(".rising-value, [data-growth]");
      const growth = (growthNode && cleanText(growthNode)) || spans.find(text => GROWTH_VALUE.test(text)) || "";
      const rankSpan = spans.find(text => /^\d+$/.test(text));
      const rank = rankSpan ? Number.parseInt(rankSpan, 10) : rows.length + 1;
      rows.push({ rank, query, translation, growth, interest: null });
    }
  }

  const nextControl = findNextButton(container);
  if (rows.length) {
    return { ...base, rows, empty: false, hasNext: Boolean(nextControl?.enabled) };
  }
  if (!base.busy && EMPTY_TEXT.test(container.innerText || bodyText)) {
    return { ...base, rows: [], empty: true, hasNext: false };
  }
  return { ...base, error: "热度上升查询表格暂无可见数据，正在等待页面加载。" };
}

// Serialized into the page to switch a tabbed Related Queries card from Top to Rising.
export function switchToRisingView() {
  const visible = node => node && node.isConnected && !node.closest('[hidden], [aria-hidden="true"]') && node.getClientRects().length > 0;
  const text = node => (node.textContent || "").replace(/\s+/g, " ").trim();
  const containers = [...document.querySelectorAll('trends-widget[widget-name="RELATED_QUERIES"], [data-query-list], related-queries, section, article')].filter(visible);
  for (const container of containers) {
    if (container.closest('trends-widget[widget-name="RELATED_TOPICS"], [data-topic-list]')) continue;
    const rising = [...container.querySelectorAll('[role="tab"], button, [role="option"]')].find(node => visible(node) && /^(?:热度上升|飙升|Rising)$/i.test(text(node)));
    if (rising) {
      rising.click();
      return true;
    }
  }
  return false;
}

// Serialized into the page to advance pagination inside the Rising Queries section only.
export function clickNextRisingPage() {
  const visible = node => {
    if (!node || !node.isConnected || node.closest('[hidden], [aria-hidden="true"]')) return false;
    const style = getComputedStyle(node);
    return style.visibility !== "hidden" && style.display !== "none" && node.getClientRects().length > 0;
  };
  const cleanText = node => (node?.textContent || "").replace(/\s+/g, " ").trim();
  const RISING_QUERY_HEADING = /^(?:热度上升的查询|飙升查询|上升查询|Rising queries|Breakout queries)$/i;
  const TOP_QUERY_HEADING = /^(?:热门查询|Top queries|热门|Top)$/i;
  const TOPIC_HEADING = /(?:^|\s)(?:热门主题|热度上升的主题|飙升主题|相关主题|Top topics|Rising topics|Related topics|主题|Topics?)(?:\s|$)/i;

  const isTopicNode = node => node.closest('trends-widget[widget-name="RELATED_TOPICS"], [data-topic-list]')
    || [...node.querySelectorAll("th")].some(th => /^(?:主题|Topic)$/i.test(cleanText(th)));

  let container = null;
  for (const heading of document.querySelectorAll('h1, h2, h3, h4, [role="heading"], .fe-atoms-generic-title, section > div, article > div, div > span')) {
    if (!visible(heading) || !RISING_QUERY_HEADING.test(cleanText(heading))) continue;
    let parent = heading.parentElement;
    for (let depth = 0; parent && depth < 6; depth++, parent = parent.parentElement) {
      if (parent === document.body || isTopicNode(parent)) break;
      const hasTop = [...parent.querySelectorAll('h1, h2, h3, h4, [role="heading"], section > div')].some(node => node !== heading && TOP_QUERY_HEADING.test(cleanText(node)));
      if (!hasTop && parent.querySelector('table, tr, a[href*="explore"]')) { container = parent; break; }
    }
    if (container) break;
  }
  if (!container) {
    container = [...document.querySelectorAll('trends-widget[widget-name="RELATED_QUERIES"], [data-query-list], related-queries')].find(node => visible(node) && !isTopicNode(node)) || null;
  }
  if (!container) {
    for (const table of document.querySelectorAll("table")) {
      if (!visible(table) || isTopicNode(table)) continue;
      const scope = table.closest("section, article") || table.parentElement;
      const head = cleanText(scope?.querySelector('h1, h2, h3, h4, [role="heading"], :scope > div:first-child'));
      if (TOPIC_HEADING.test(head) || TOP_QUERY_HEADING.test(head)) continue;
      if ([...table.querySelectorAll("th")].some(th => /^(?:查询|Query|Search term)$/i.test(cleanText(th)))) {
        container = scope || table;
        break;
      }
    }
  }
  if (!container) return false;
  const selectors = [
    'button[aria-label*="下一页"]',
    'button[aria-label*="Next" i]',
    'button[title*="下一页"]',
    'button[title*="Next" i]',
    '[role="button"][aria-label*="下一页"]',
    '[role="button"][aria-label*="Next" i]',
    ".arrow-right-active",
    '[data-action="next"]',
  ];
  for (const button of container.querySelectorAll(selectors.join(","))) {
    if (!visible(button)) continue;
    if (button.disabled || button.getAttribute("aria-disabled") === "true" || button.classList.contains("disabled")) return false;
    button.click();
    return true;
  }
  return false;
}

export function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export function sameTrendsQuery(actualUrl, expectedUrl) {
  if (!isTrendsUrl(actualUrl) || !isTrendsUrl(expectedUrl)) return false;
  const actual = new URL(actualUrl);
  const expected = new URL(expectedUrl);
  const qActual = (actual.searchParams.get("q") || "").trim().toLowerCase();
  const qExpected = (expected.searchParams.get("q") || "").trim().toLowerCase();
  if (!qActual || qActual !== qExpected) return false;
  if ((actual.searchParams.get("date") || "") !== (expected.searchParams.get("date") || "")) return false;
  if ((actual.searchParams.get("geo") || "") !== (expected.searchParams.get("geo") || "")) return false;
  return true;
}

function rowFingerprint(rows) {
  return JSON.stringify((rows || []).map(row => [row.query, row.growth, row.interest]));
}

export async function waitForRisingPage(tabId, expectedUrl, { signal, settleMs = 3000, timeoutMs = 45000, previousFingerprint = null } = {}) {
  const started = Date.now();
  let fingerprint = "";
  let stableSince = 0;
  let switchedToRising = false;
  let lastError = "Google Trends 页面加载超时，请确认已登录并重试。";
  const settle = Math.max(1200, settleMs);

  while (Date.now() - started < timeoutMs) {
    signal?.throwIfAborted();
    const tab = await chrome.tabs.get(tabId);
    if (tab.status !== "complete" || tab.pendingUrl) {
      fingerprint = "";
      await pause(400, signal);
      continue;
    }
    if (!sameTrendsQuery(tab.url, expectedUrl)) {
      if (tab.url && /^https:\/\/accounts\.google\.com\//i.test(tab.url)) {
        const error = new Error("请先在 Google Trends 页面登录 Google 账号，再继续采集。");
        error.fatal = true;
        throw error;
      }
      throw new Error("Google Trends 页面已跳转或查询条件已改变，已停止当前词根。");
    }

    let capture;
    try {
      const [result] = await chrome.scripting.executeScript({ target: { tabId }, func: readRisingQueriesPage });
      capture = result?.result;
    } catch (error) {
      lastError = `无法读取 Trends 页面：${error.message}`;
      await pause(400, signal);
      continue;
    }
    signal?.throwIfAborted();
    if (!capture) {
      await pause(400, signal);
      continue;
    }
    if (capture.fatal) {
      const error = new Error(capture.error);
      error.fatal = true;
      throw error;
    }
    if (capture.rateLimited) {
      const error = new Error(capture.error);
      error.rateLimited = true;
      throw error;
    }
    if (capture.needsSwitchToRising && !switchedToRising) {
      switchedToRising = true;
      await chrome.scripting.executeScript({ target: { tabId }, func: switchToRisingView });
      fingerprint = "";
      await pause(500, signal);
      continue;
    }
    if (capture.error || capture.busy) {
      lastError = capture.error || "Trends 页面仍在加载。";
      fingerprint = "";
      await pause(400, signal);
      continue;
    }
    const nextFingerprint = capture.empty ? "__EMPTY__" : rowFingerprint(capture.rows);
    if (previousFingerprint !== null && nextFingerprint === previousFingerprint) {
      await pause(400, signal);
      continue;
    }
    if (fingerprint !== nextFingerprint) {
      fingerprint = nextFingerprint;
      stableSince = Date.now();
    }
    if (Date.now() - stableSince >= settle) {
      return { ...capture, fingerprint: nextFingerprint };
    }
    await pause(350, signal);
  }
  throw new Error(lastError);
}

export async function collectRootTab(tabId, expectedUrl, { signal, settleMs = 3000, maxPages = 5, timeoutMs = 45000 } = {}) {
  const first = await waitForRisingPage(tabId, expectedUrl, { signal, settleMs, timeoutMs });
  const pages = [first.rows || []];
  let current = first;

  while (!current.empty && current.hasNext && pages.length < maxPages) {
    signal?.throwIfAborted();
    let clicked = false;
    try {
      const [result] = await chrome.scripting.executeScript({ target: { tabId }, func: clickNextRisingPage });
      clicked = Boolean(result?.result);
    } catch {
      clicked = false;
    }
    if (!clicked) break;
    try {
      const next = await waitForRisingPage(tabId, expectedUrl, {
        signal,
        settleMs: Math.min(settleMs, 1500),
        timeoutMs: 12000,
        previousFingerprint: current.fingerprint,
      });
      if (!next.rows?.length) break;
      pages.push(next.rows);
      current = next;
    } catch (error) {
      if (signal?.aborted || error.fatal || error.rateLimited) throw error;
      // If pagination timed out with no new rows, keep already collected pages.
      break;
    }
  }

  const merged = mergeRisingPages(pages);
  return {
    url: current.url || expectedUrl,
    items: merged.items,
    pageCount: merged.items.length ? merged.pageCount : 0,
    empty: merged.items.length === 0,
    capturedAt: new Date().toISOString(),
  };
}
