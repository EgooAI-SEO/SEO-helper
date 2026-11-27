import { isTrendsUrl } from "../explore.js";
import { mergeRisingPages, shouldStopPagingByThreshold, computePagePauseMs } from "./core.js";

// Serialized into the Google Trends tab by chrome.scripting. Must stay self-contained.
export function readRisingQueriesPage() {
  const visible = node => {
    if (!node || !node.isConnected) return false;
    if (node.closest('[hidden], [aria-hidden="true"]')) return false;
    const style = getComputedStyle(node);
    return style.visibility !== "hidden" && style.display !== "none" && node.getClientRects().length > 0;
  };
  const ICON_SELECTOR = 'svg, mat-icon, .material-icons, .material-symbols-outlined, .material-symbols-rounded, .material-symbols-sharp, .google-symbols, [data-seo-helper-translation], [aria-hidden="true"]';
  const cleanText = node => {
    if (!node) return "";
    const copy = node.cloneNode(true);
    for (const item of copy.querySelectorAll(ICON_SELECTOR)) item.remove();
    return (copy.textContent || "")
      .replace(/[\u24d8\u2139\ufe0f]/g, " ")
      .replace(/\b(?:info_outline|help_outline|arrow_upward|arrow_downward|trending_up|more_vert|chevron_right|chevron_left|keyboard_arrow_right|keyboard_arrow_left|navigate_next|navigate_before)\b/gi, " ")
      .replace(/\s+/g, " ")
      .trim();
  };
  const cleanHeaderText = node => cleanText(node)
    .replace(/\b(?:info|help)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  const translationText = node => {
    const item = node?.querySelector("[data-seo-helper-translation]");
    return item ? (item.textContent || "").replace(/\s+/g, " ").trim() : "";
  };
  const isLoadingIndicator = node => {
    if (!visible(node)) return false;
    // Data bars inside tables/rows (e.g. search interest bars) are not loading spinners.
    if (node.closest('table, [role="table"], [role="grid"], tr, [role="row"], td, [role="cell"], [role="gridcell"]')) return false;
    if (node.getAttribute("role") === "progressbar") {
      if (node.hasAttribute("aria-valuenow")) return false;
      if ((node.getAttribute("mode") || "").toLowerCase() === "determinate") return false;
    }
    return true;
  };

  const href = location.href;
  const bodyText = document.body?.innerText || "";
  const titleText = document.title || "";
  const pageBusy = [...document.querySelectorAll('[aria-busy="true"], [role="progressbar"], .loading, .fe-loading, md-progress-linear, md-progress-circular')].some(isLoadingIndicator);
  const base = {
    url: href,
    title: titleText,
    busy: pageBusy,
  };

  if (
    location.hostname === "accounts.google.com"
    || [...document.querySelectorAll('input[type="password"]')].some(visible)
    || /\bSign in to continue\b|登录即可试用新版|登录以继续使用|请先登录 Google/i.test(bodyText)
  ) {
    return { ...base, fatal: true, error: "请先在 Google Trends 页面登录 Google 账号，再继续采集。" };
  }

  if (
    /\b429\b|too many requests|unusual traffic|发送的请求过多|请求次数过多|异常流量|我们检测到.*异常|reCAPTCHA|请验证您是人类|verify you are human/i.test(`${titleText}\n${bodyText}`)
    || [...document.querySelectorAll('iframe[src*="recaptcha"], #captcha-form')].some(visible)
  ) {
    return { ...base, rateLimited: true, error: "Google Trends 触发访问限流或人机验证，请稍候或在网页处理后再点击“继续未完成项”。" };
  }

  const RISING_CARD_HEADING = /^(?:热度上升的搜索|热度上升的查询|飙升搜索|飙升查询|上升搜索|上升查询|Rising searches|Rising queries|Breakout searches|Breakout queries)$/i;
  const TOP_CARD_HEADING = /^(?:热门搜索|热门查询|Top searches|Top queries)$/i;
  const RELATED_QUERY_HEADING = /^(?:相关查询|Related queries|What people searched for)$/i;
  const QUERY_HEADER = /^(?:查询|搜索查询|Query|Queries|Search term)$/i;
  const TOPIC_HEADER = /^(?:主题|Topic|Topics)$/i;
  const INTEREST_HEADER = /搜索热度|Search interest|热度|Interest/i;
  const GROWTH_HEADER = /变化|涨幅|增长|趋势|Change|Increase|Growth|Rising/i;
  const RANK_HEADER = /^(?:排名|#|Rank)?$/i;
  const EMPTY_TEXT = /没有足够的数据|暂无数据|未找到(?:任何)?(?:相关)?(?:查询|搜索)|doesn't have enough data|not enough search volume|no data available|nothing to show/i;

  const extractGrowth = (rawText, allowUnsigned = false) => {
    const text = (rawText || "").replace(/\s+/g, " ").trim();
    if (!text) return "";
    const breakout = text.match(/(暴增|飙升|飆升|激增|猛增|突增|breakout)/i);
    if (breakout) return /breakout/i.test(breakout[1]) ? "Breakout" : breakout[1];
    const signed = text.match(/([+-]\s*[\d,]+(?:\.\d+)?\s*%)/);
    if (signed) return signed[1].replace(/\s+/g, "");
    if (allowUnsigned && !/[↓▼-]|arrow_downward/i.test(text)) {
      const unsigned = text.match(/([\d,]+(?:\.\d+)?\s*%)/);
      if (unsigned) return `+${unsigned[1].replace(/\s+/g, "")}`;
    }
    return "";
  };

  const getHeaderCells = table => {
    if (table.matches("table")) {
      const theadCells = [...table.querySelectorAll("thead th, thead [role='columnheader']")];
      if (theadCells.length) return theadCells;
      const firstRow = table.querySelector("tr");
      return firstRow ? [...firstRow.querySelectorAll("th, [role='columnheader']")] : [];
    }
    return [...table.querySelectorAll('[role="columnheader"]')];
  };

  const isTopicTable = table => {
    if (!table) return false;
    if (table.closest('trends-widget[widget-name="RELATED_TOPICS"], [data-topic-list]')) return true;
    const headers = getHeaderCells(table).map(cleanHeaderText);
    return headers.some(text => TOPIC_HEADER.test(text));
  };

  const isQueryTable = table => {
    if (!table || !visible(table) || isTopicTable(table)) return false;
    const headers = getHeaderCells(table).map(cleanHeaderText);
    return headers.some(text => QUERY_HEADER.test(text));
  };

  const findHeadingElements = root => [...root.querySelectorAll('h1, h2, h3, h4, [role="heading"], .fe-atoms-generic-title, section > div, article > div, div > div, div > span, div > p')].filter(node => {
    if (!visible(node)) return false;
    if (node.closest('table, [role="table"], [role="grid"]')) return false;
    if (node.childElementCount > 4) return false;
    const text = cleanHeaderText(node);
    return Boolean(text && text.length <= 40);
  });

  const findCardForTable = table => {
    let best = table.parentElement || table;
    let cur = table.parentElement;
    for (let depth = 0; cur && depth < 8 && cur !== document.body; depth++, cur = cur.parentElement) {
      const innerTables = [...cur.querySelectorAll('table, [role="table"], [role="grid"]')].filter(isQueryTable);
      if (innerTables.length > 1) break;
      if (findHeadingElements(cur).some(node => TOP_CARD_HEADING.test(cleanHeaderText(node)))) break;
      best = cur;
      if (findHeadingElements(cur).some(node => RISING_CARD_HEADING.test(cleanHeaderText(node)))) break;
    }
    return best;
  };

  const findRisingContainer = () => {
    // 0. Direct table aria-label match (exact live New Explore layout: table[aria-label="热度上升的搜索"]).
    for (const table of document.querySelectorAll('table[aria-label], [role="table"][aria-label], [role="grid"][aria-label]')) {
      if (!visible(table) || isTopicTable(table)) continue;
      const ariaLabel = (table.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
      if (RISING_CARD_HEADING.test(ariaLabel)) {
        return { container: findCardForTable(table), table, kind: "aria-rising" };
      }
    }

    // 1. Explicit Rising Searches / Rising Queries card heading (New Explore primary layout).
    const allHeadings = findHeadingElements(document);
    for (const heading of allHeadings) {
      if (!RISING_CARD_HEADING.test(cleanHeaderText(heading))) continue;
      let parent = heading.parentElement;
      for (let depth = 0; parent && depth < 8; depth++, parent = parent.parentElement) {
        if (parent === document.body) break;
        const hasTopSibling = findHeadingElements(parent).some(node => node !== heading && TOP_CARD_HEADING.test(cleanHeaderText(node)));
        if (hasTopSibling) break;
        const queryTables = [...parent.querySelectorAll('table, [role="table"], [role="grid"]')].filter(isQueryTable);
        if (queryTables.length) {
          return { container: parent, table: queryTables[0], kind: "explicit-rising" };
        }
        const hasItems = parent.querySelector('a[href*="explore?"], [data-query], [data-keyword]');
        const hasEmpty = EMPTY_TEXT.test(parent.innerText || "");
        if (hasItems || hasEmpty) {
          return { container: parent, table: null, kind: "explicit-rising" };
        }
      }
    }

    // 2. Score visible Query tables (excluding Topics and Top Searches/Queries cards).
    const queryTables = [...document.querySelectorAll('table, [role="table"], [role="grid"]')].filter(isQueryTable);
    const scoredTables = [];
    for (const table of queryTables) {
      let card = table.parentElement;
      let matchedRising = false;
      let matchedTop = false;
      for (let depth = 0; card && depth < 7 && card !== document.body; depth++, card = card.parentElement) {
        const innerQueryTables = [...card.querySelectorAll('table, [role="table"], [role="grid"]')].filter(isQueryTable);
        if (innerQueryTables.length > 1) break;
        const heads = findHeadingElements(card).map(cleanHeaderText);
        if (heads.some(text => TOP_CARD_HEADING.test(text))) { matchedTop = true; break; }
        if (heads.some(text => RISING_CARD_HEADING.test(text))) { matchedRising = true; break; }
      }
      if (matchedTop) continue;
      const scope = (card && card !== document.body && [...card.querySelectorAll('table, [role="table"], [role="grid"]')].filter(isQueryTable).length === 1)
        ? card
        : (table.closest("section, article") || table.parentElement || table);
      const headers = getHeaderCells(table).map(cleanHeaderText);
      const hasGrowthHeader = headers.some(text => GROWTH_HEADER.test(text));
      const cellsText = [...table.querySelectorAll('td, [role="cell"], [role="gridcell"]')].map(td => cleanText(td));
      const risingCount = cellsText.filter(text => Boolean(extractGrowth(text, false)) && !text.startsWith("-")).length;
      const downCount = cellsText.filter(text => /^-\s*[\d,]+(?:\.\d+)?\s*%$|变化很小|no change/i.test(text)).length;
      let score = 0;
      if (matchedRising) score += 200;
      if (hasGrowthHeader) score += 20;
      if (risingCount > 0) score += 30 + Math.min(risingCount, 20);
      if (downCount > 0) score -= 40;
      if (score > 0) scoredTables.push({ container: scope, table, score });
    }
    if (scoredTables.length) {
      scoredTables.sort((a, b) => b.score - a.score);
      return { container: scoredTables[0].container, table: scoredTables[0].table, kind: "table-rising" };
    }

    // 3. Classic Trends widget or tabbed Related Queries card.
    const widgets = [...document.querySelectorAll('trends-widget[widget-name="RELATED_QUERIES"], [data-query-list], related-queries')].filter(visible);
    for (const widget of widgets) {
      if (!widget.closest('trends-widget[widget-name="RELATED_TOPICS"], [data-topic-list]')) {
        return { container: widget, table: null, kind: "related-widget" };
      }
    }
    for (const heading of allHeadings) {
      if (!RELATED_QUERY_HEADING.test(cleanHeaderText(heading))) continue;
      let parent = heading.parentElement;
      for (let depth = 0; parent && depth < 5; depth++, parent = parent.parentElement) {
        if (parent === document.body || parent.closest('trends-widget[widget-name="RELATED_TOPICS"], [data-topic-list]')) break;
        if (parent.querySelector('table, tr, a[href*="explore"], [data-query], [data-keyword]') || EMPTY_TEXT.test(parent.innerText || "")) {
          return { container: parent, table: null, kind: "related-widget" };
        }
      }
    }
    return null;
  };

  const findNextButton = container => {
    if (!container) return null;
    const isDisabled = btn => btn.disabled || btn.getAttribute("aria-disabled") === "true" || btn.classList.contains("disabled");
    const selectors = [
      'button[aria-label*="下一页"]',
      'button[aria-label*="下 10 项"]',
      'button[aria-label*="后一页"]',
      'button[aria-label*="向后"]',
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
      return { button, enabled: !isDisabled(button) };
    }
    // Material / Google icon next button inside the card.
    for (const button of container.querySelectorAll('button, [role="button"]')) {
      if (!visible(button)) continue;
      const raw = (button.textContent || "").replace(/\s+/g, " ").trim();
      if (/^(?:chevron_right|keyboard_arrow_right|navigate_next|arrow_forward|east|>|›|»)$/i.test(raw)) {
        return { button, enabled: !isDisabled(button) };
      }
    }
    // Pagination bar fallback (e.g. "第 1 – 10 行（共 50 行） < >" or "1-10 of 50 < >").
    const pagerRegex = /(?:第\s*\d+\s*[-–—]\s*\d+\s*[项行]|\d+\s*[-–—]\s*\d+\s+(?:of|\/)\s+\d+)/i;
    for (const node of container.querySelectorAll("div, span, p, nav")) {
      if (!visible(node) || node.childElementCount > 6) continue;
      const text = (node.textContent || "").replace(/\s+/g, " ").trim();
      if (text.length > 60 || !pagerRegex.test(text)) continue;
      let scope = node;
      for (let depth = 0; scope && depth < 3 && container.contains(scope); depth++, scope = scope.parentElement) {
        const btns = [...scope.querySelectorAll('button, [role="button"]')].filter(visible);
        if (btns.length >= 2) {
          const nextBtn = btns[btns.length - 1];
          return { button: nextBtn, enabled: !isDisabled(nextBtn) };
        }
      }
    }
    return null;
  };

  const checkNeedsSwitchToRising = container => {
    const controls = [...container.querySelectorAll('[role="tab"], button, [role="option"]')].filter(visible);
    const risingTab = controls.find(node => /^(?:热度上升|飙升|Rising)$/i.test(cleanHeaderText(node)));
    if (!risingTab) return false;
    const isSelected = risingTab.getAttribute("aria-selected") === "true" || risingTab.getAttribute("aria-pressed") === "true" || risingTab.classList.contains("active");
    if (isSelected) return false;
    const topTab = controls.find(node => /^(?:热门|Top)$/i.test(cleanHeaderText(node)) && (node.getAttribute("aria-selected") === "true" || node.getAttribute("aria-pressed") === "true" || node.classList.contains("active")));
    return Boolean(topTab);
  };

  const extractInterest = cell => {
    if (!cell) return null;
    const dataInterest = cell.matches?.("[data-search-interest]") ? cell : cell.querySelector("[data-search-interest]");
    if (dataInterest) {
      const num = Number(dataInterest.getAttribute("data-search-interest"));
      if (Number.isFinite(num)) return num;
    }
    const val = cleanText(cell);
    if (/^\d+(?:\.\d+)?$/.test(val)) return Number(val);
    const bar = cell.querySelector('[role="progressbar"][aria-valuenow]');
    if (bar) {
      const num = Number(bar.getAttribute("aria-valuenow"));
      if (Number.isFinite(num)) return num;
    }
    for (const child of cell.querySelectorAll('[style*="width"]')) {
      const m = (child.getAttribute("style") || "").match(/width\s*:\s*([\d.]+)\s*%/i);
      if (m) {
        const num = Math.round(Number(m[1]));
        if (Number.isFinite(num) && num >= 0 && num <= 100) return num;
      }
    }
    return null;
  };

  const extractQueryAndRank = (cell, fallbackRank) => {
    if (!cell) return { query: "", rank: fallbackRank };
    const directQueryNode = cell.querySelector("a, [data-query-text], .query-text");
    if (directQueryNode) {
      return { query: cleanText(directQueryNode), rank: fallbackRank };
    }
    // Check if the cell holds separate rank + query children (e.g. <span>1</span><div><span>term</span></div>).
    const parts = [];
    const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
    let current;
    while ((current = walker.nextNode())) {
      const parent = current.parentElement;
      if (!parent || parent.closest(ICON_SELECTOR)) continue;
      const text = (current.nodeValue || "").replace(/\s+/g, " ").trim();
      if (text) parts.push(text);
    }
    if (parts.length >= 2 && /^\d{1,3}$/.test(parts[0])) {
      const parsedRank = Number.parseInt(parts[0], 10);
      const rest = parts.slice(1).join(" ").trim();
      if (rest && parsedRank > 0) return { query: rest, rank: parsedRank };
    }
    const candidate = cell.querySelector("div > span") || cell;
    const candidateText = cleanText(candidate);
    if (candidateText && !/^\d{1,3}$/.test(candidateText)) {
      return { query: candidateText, rank: fallbackRank };
    }
    return { query: cleanText(cell), rank: fallbackRank };
  };

  const triggerLazyLoad = () => {
    const RELATED_SECTION = /^(?:关联的搜索|相关搜索|Related searches|热度上升的搜索|Rising searches|热度上升的查询|Rising queries)$/i;
    for (const node of document.querySelectorAll('h2, h3, [role="heading"], section, div')) {
      if (!visible(node) || node.childElementCount > 4) continue;
      const text = cleanHeaderText(node);
      if (text && text.length <= 40 && RELATED_SECTION.test(text)) {
        node.scrollIntoView({ block: "center" });
        return true;
      }
    }
    const maxScroll = Math.max(0, (document.documentElement?.scrollHeight || 0) - window.innerHeight);
    if (maxScroll > 0 && window.scrollY < maxScroll * 0.75) {
      window.scrollTo(0, Math.min(maxScroll, Math.max(window.scrollY + Math.round(window.innerHeight * 0.75), Math.round(maxScroll * 0.65))));
      return true;
    }
    return false;
  };

  const found = findRisingContainer();
  if (!found) {
    if (!base.busy && EMPTY_TEXT.test(bodyText)) {
      return { ...base, empty: true, rows: [], hasNext: false };
    }
    const scrolled = triggerLazyLoad();
    const tableCount = document.querySelectorAll('table, [role="table"], [role="grid"]').length;
    return {
      ...base,
      error: scrolled
        ? `正在向下滚动触发 Google Trends 关联搜索加载（当前检测到 ${tableCount} 个表格）…`
        : `尚未识别到 Google Trends 热度上升查询列表（页面检测到 ${tableCount} 个表格），请确认页面已完成加载。`,
    };
  }

  const { container, kind } = found;
  if (kind === "related-widget" && checkNeedsSwitchToRising(container)) {
    return { ...base, needsSwitchToRising: true, rows: [], hasNext: false };
  }

  const rows = [];
  const table = found.table || (container.matches('table, [role="table"], [role="grid"]') ? container : [...container.querySelectorAll('table, [role="table"], [role="grid"]')].find(isQueryTable));
  if (table && visible(table) && !isTopicTable(table)) {
    const headerCells = getHeaderCells(table);
    const expandedHeaders = [];
    for (const th of headerCells) {
      const label = cleanHeaderText(th);
      const span = Math.max(1, Number(th.colSpan) || 1);
      for (let i = 0; i < span; i++) expandedHeaders.push(label);
    }
    let queryCol = expandedHeaders.findIndex(text => QUERY_HEADER.test(text));
    let interestCol = expandedHeaders.findIndex(text => INTEREST_HEADER.test(text));
    let growthCol = expandedHeaders.findIndex(text => GROWTH_HEADER.test(text));
    const rankCol = expandedHeaders.findIndex(text => RANK_HEADER.test(text));
    if (queryCol < 0) queryCol = expandedHeaders.length >= 2 ? 1 : 0;

    const bodyRows = table.matches("table")
      ? [...table.querySelectorAll("tbody tr, tr")].filter(tr => visible(tr) && !tr.querySelector("th") && tr.querySelector("td"))
      : [...table.querySelectorAll('[role="row"]')].filter(row => visible(row) && !row.querySelector('[role="columnheader"]'));

    for (const tr of bodyRows) {
      let cells = [...tr.querySelectorAll(':scope > td, :scope > [role="cell"], :scope > [role="gridcell"]')];
      if (!cells.length) cells = [...tr.querySelectorAll('td, [role="cell"], [role="gridcell"]')];
      if (!cells.length) continue;

      let effectiveQueryCol = queryCol < cells.length ? queryCol : 0;
      let rank = rows.length + 1;
      if (rankCol >= 0 && rankCol !== effectiveQueryCol && cells[rankCol]) {
        const parsed = Number.parseInt(cleanText(cells[rankCol]), 10);
        if (Number.isInteger(parsed) && parsed > 0) rank = parsed;
      }
      // Handle colspan or implicit leading rank column where cells[effectiveQueryCol] is just the rank number.
      if (cells[effectiveQueryCol] && /^\d{1,3}$/.test(cleanText(cells[effectiveQueryCol])) && cells[effectiveQueryCol + 1]) {
        const parsed = Number.parseInt(cleanText(cells[effectiveQueryCol]), 10);
        if (Number.isInteger(parsed) && parsed > 0) rank = parsed;
        effectiveQueryCol += 1;
      }

      const queryCell = cells[effectiveQueryCol];
      const extracted = extractQueryAndRank(queryCell, rank);
      const query = extracted.query;
      rank = extracted.rank;
      if (!query || /^\d+$/.test(query) || /^(\/m\/|\/g\/)/.test(query)) continue;
      const translation = translationText(queryCell);

      // Only shift interest/growth columns if headers were NOT already expanded by colSpan to match cells length.
      const shift = expandedHeaders.length < cells.length ? (effectiveQueryCol - Math.max(0, queryCol)) : 0;
      const effectiveGrowthCol = growthCol >= 0 ? growthCol + shift : -1;
      const effectiveInterestCol = interestCol >= 0 ? interestCol + shift : -1;

      let growth = "";
      if (effectiveGrowthCol >= 0 && cells[effectiveGrowthCol]) {
        growth = extractGrowth(cleanText(cells[effectiveGrowthCol]), true);
      }
      if (!growth && growthCol >= 0 && cells[growthCol]) {
        growth = extractGrowth(cleanText(cells[growthCol]), true);
      }
      if (!growth) {
        for (const cell of cells) {
          const foundGrowth = extractGrowth(cleanText(cell), false);
          if (foundGrowth) { growth = foundGrowth; break; }
        }
      }

      const interestCell = (effectiveInterestCol >= 0 && cells[effectiveInterestCol])
        || (interestCol >= 0 && cells[interestCol])
        || tr.querySelector("[data-search-interest]")
        || null;
      const interest = extractInterest(interestCell);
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
      const growth = (growthNode && extractGrowth(cleanText(growthNode), true)) || spans.map(text => extractGrowth(text, false)).find(Boolean) || "";
      const rankSpan = spans.find(text => /^\d+$/.test(text));
      const rank = rankSpan ? Number.parseInt(rankSpan, 10) : rows.length + 1;
      rows.push({ rank, query, translation, growth, interest: null });
    }
  }

  const nextControl = findNextButton(container);
  if (rows.length) {
    // Once rising rows are rendered, don't let unrelated page widgets keep busy=true.
    return { ...base, busy: false, rows, empty: false, hasNext: Boolean(nextControl?.enabled) };
  }
  if (!base.busy && EMPTY_TEXT.test(container.innerText || bodyText)) {
    return { ...base, rows: [], empty: true, hasNext: false };
  }
  container.scrollIntoView({ block: "center" });
  // New Explore silently returns empty batchexecute payloads (0 rows, "第 0 – 0 行（共 0 行）") when soft-throttled.
  const containerText = `${container.innerText || ""} ${[...container.querySelectorAll("[aria-label]")].map(n => n.getAttribute("aria-label") || "").join(" ")}`;
  const zeroPager = /(?:第\s*0\s*[-–—]\s*0\s*[行项]|共\s*0\s*[行项]|0\s*[-–—]\s*0\s+(?:of|\/)\s+0\b)/i.test(containerText);
  if (!base.busy && zeroPager) {
    return {
      ...base,
      softBlank: true,
      rows: [],
      hasNext: false,
      error: "Google Trends 榜单返回 0 行（疑似后端静默限流/风控），未加载出数据。",
    };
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
  const ICON_SELECTOR = 'svg, mat-icon, .material-icons, .material-symbols-outlined, .material-symbols-rounded, .material-symbols-sharp, .google-symbols, [data-seo-helper-translation], [aria-hidden="true"]';
  const cleanHeaderText = node => {
    if (!node) return "";
    const copy = node.cloneNode(true);
    for (const item of copy.querySelectorAll(ICON_SELECTOR)) item.remove();
    return (copy.textContent || "")
      .replace(/[\u24d8\u2139\ufe0f]/g, " ")
      .replace(/\b(?:info|info_outline|help|help_outline)\b/gi, " ")
      .replace(/\s+/g, " ")
      .trim();
  };
  const RISING_CARD_HEADING = /^(?:热度上升的搜索|热度上升的查询|飙升搜索|飙升查询|上升搜索|上升查询|Rising searches|Rising queries|Breakout searches|Breakout queries)$/i;
  const TOP_CARD_HEADING = /^(?:热门搜索|热门查询|Top searches|Top queries)$/i;
  const QUERY_HEADER = /^(?:查询|搜索查询|Query|Queries|Search term)$/i;
  const TOPIC_HEADER = /^(?:主题|Topic|Topics)$/i;

  const getHeaderCells = table => table.matches("table")
    ? [...table.querySelectorAll("thead th, thead [role='columnheader'], tr:first-child th")]
    : [...table.querySelectorAll('[role="columnheader"]')];
  const isTopicTable = table => table.closest('trends-widget[widget-name="RELATED_TOPICS"], [data-topic-list]')
    || getHeaderCells(table).some(th => TOPIC_HEADER.test(cleanHeaderText(th)));
  const isQueryTable = table => visible(table) && !isTopicTable(table) && getHeaderCells(table).some(th => QUERY_HEADER.test(cleanHeaderText(th)));
  const findHeadingElements = root => [...root.querySelectorAll('h1, h2, h3, h4, [role="heading"], .fe-atoms-generic-title, section > div, article > div, div > div, div > span, div > p')].filter(node => {
    if (!visible(node) || node.closest('table, [role="table"], [role="grid"]') || node.childElementCount > 4) return false;
    const text = cleanHeaderText(node);
    return Boolean(text && text.length <= 40);
  });

  let container = null;
  for (const table of document.querySelectorAll('table[aria-label], [role="table"][aria-label], [role="grid"][aria-label]')) {
    if (!visible(table) || isTopicTable(table)) continue;
    const ariaLabel = (table.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
    if (!RISING_CARD_HEADING.test(ariaLabel)) continue;
    let best = table.parentElement || table;
    let cur = table.parentElement;
    for (let depth = 0; cur && depth < 8 && cur !== document.body; depth++, cur = cur.parentElement) {
      if ([...cur.querySelectorAll('table, [role="table"], [role="grid"]')].filter(isQueryTable).length > 1) break;
      if (findHeadingElements(cur).some(node => TOP_CARD_HEADING.test(cleanHeaderText(node)))) break;
      best = cur;
      if (findHeadingElements(cur).some(node => RISING_CARD_HEADING.test(cleanHeaderText(node)))) break;
    }
    container = best;
    break;
  }
  if (!container) {
    for (const heading of findHeadingElements(document)) {
      if (!RISING_CARD_HEADING.test(cleanHeaderText(heading))) continue;
      let parent = heading.parentElement;
      for (let depth = 0; parent && depth < 8; depth++, parent = parent.parentElement) {
        if (parent === document.body) break;
        if (findHeadingElements(parent).some(node => node !== heading && TOP_CARD_HEADING.test(cleanHeaderText(node)))) break;
        if ([...parent.querySelectorAll('table, [role="table"], [role="grid"]')].some(isQueryTable) || parent.querySelector('a[href*="explore?"]')) {
          container = parent;
          break;
        }
      }
      if (container) break;
    }
  }
  if (!container) {
    container = [...document.querySelectorAll('trends-widget[widget-name="RELATED_QUERIES"], [data-query-list], related-queries')]
      .find(node => visible(node) && !node.closest('trends-widget[widget-name="RELATED_TOPICS"], [data-topic-list]')) || null;
  }
  if (!container) {
    for (const table of [...document.querySelectorAll('table, [role="table"], [role="grid"]')].filter(isQueryTable)) {
      let card = table.parentElement;
      let isTop = false;
      for (let depth = 0; card && depth < 7 && card !== document.body; depth++, card = card.parentElement) {
        if ([...card.querySelectorAll('table, [role="table"], [role="grid"]')].filter(isQueryTable).length > 1) break;
        if (findHeadingElements(card).some(node => TOP_CARD_HEADING.test(cleanHeaderText(node)))) { isTop = true; break; }
      }
      if (!isTop) { container = (card && card !== document.body) ? card : (table.closest("section, article") || table.parentElement); break; }
    }
  }
  if (!container) return false;

  const isDisabled = btn => btn.disabled || btn.getAttribute("aria-disabled") === "true" || btn.classList.contains("disabled");
  const clickIfEnabled = button => {
    if (!button || !visible(button) || isDisabled(button)) return false;
    button.scrollIntoView({ block: "center" });
    button.click();
    return true;
  };
  const selectors = [
    'button[aria-label*="下一页"]',
    'button[aria-label*="下 10 项"]',
    'button[aria-label*="后一页"]',
    'button[aria-label*="向后"]',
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
    return clickIfEnabled(button);
  }
  for (const button of container.querySelectorAll('button, [role="button"]')) {
    if (!visible(button)) continue;
    const raw = (button.textContent || "").replace(/\s+/g, " ").trim();
    if (/^(?:chevron_right|keyboard_arrow_right|navigate_next|arrow_forward|east|>|›|»)$/i.test(raw)) {
      return clickIfEnabled(button);
    }
  }
  const pagerRegex = /(?:第\s*\d+\s*[-–—]\s*\d+\s*[项行]|\d+\s*[-–—]\s*\d+\s+(?:of|\/)\s+\d+)/i;
  for (const node of container.querySelectorAll("div, span, p, nav")) {
    if (!visible(node) || node.childElementCount > 6) continue;
    const text = (node.textContent || "").replace(/\s+/g, " ").trim();
    if (text.length > 60 || !pagerRegex.test(text)) continue;
    let scope = node;
    for (let depth = 0; scope && depth < 3 && container.contains(scope); depth++, scope = scope.parentElement) {
      const btns = [...scope.querySelectorAll('button, [role="button"]')].filter(visible);
      if (btns.length >= 2) return clickIfEnabled(btns[btns.length - 1]);
    }
  }
  return false;
}

// Serialized into the New Explore page to switch the single search term in-place via SPA (avoiding full-page reload).
export async function switchRootInPage(nextRoot) {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  // Only operate when a single search term chip is present (never modify multi-term comparisons).
  const secondChip = document.querySelector('[data-index="1"] input[role="combobox"], input[role="combobox"][data-index="1"]');
  if (secondChip) return { ok: false, reason: "multi-term" };

  const findInput = () => document.querySelector('input[jsname="YPqjbf"][role="combobox"][data-index="0"], input[role="combobox"][data-index="0"], input[jsname="YPqjbf"][role="combobox"]');
  let input = findInput();
  if (!input) return { ok: false, reason: "no-input" };

  if (input.disabled || input.getAttribute("aria-disabled") === "true") {
    const chip = input.closest('[data-index="0"]') || input.closest("div.VXx63") || input.parentElement;
    const editBtn = chip?.querySelector('button[jsname="rhPddf"], button[aria-label*="修改"], button[aria-label*="Edit" i]');
    const trigger = editBtn || chip?.querySelector('[role="button"]') || chip;
    if (chip) chip.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    if (trigger) trigger.click();

    for (let i = 0; i < 15; i++) {
      await sleep(100);
      input = findInput();
      if (input && !input.disabled) break;
      if (i === 5 && chip) {
        const retryBtn = chip.querySelector('button[jsname="rhPddf"], [role="button"]');
        if (retryBtn) retryBtn.click();
      }
    }
  }

  input = findInput();
  if (!input || input.disabled) return { ok: false, reason: "still-disabled" };

  input.focus();
  const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  if (valueSetter) valueSetter.call(input, nextRoot);
  else input.value = nextRoot;
  input.dispatchEvent(new InputEvent("input", { bubbles: true, data: nextRoot, inputType: "insertText" }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
  await sleep(250);

  const keyOpts = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
  input.dispatchEvent(new KeyboardEvent("keydown", keyOpts));
  input.dispatchEvent(new KeyboardEvent("keypress", keyOpts));
  input.dispatchEvent(new KeyboardEvent("keyup", keyOpts));
  return { ok: true };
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
  const qActual = (actual.searchParams.get("q") || "").replace(/\s+/g, " ").trim().toLowerCase();
  const qExpected = (expected.searchParams.get("q") || "").replace(/\s+/g, " ").trim().toLowerCase();
  if (!qActual || qActual !== qExpected) return false;
  const dateActual = (actual.searchParams.get("date") || "").replace(/\s+/g, " ").trim();
  const dateExpected = (expected.searchParams.get("date") || "").replace(/\s+/g, " ").trim();
  if (dateActual !== dateExpected && !(dateActual === "" && dateExpected === "today 12-m")) return false;
  const geoActual = (actual.searchParams.get("geo") || "").trim().toUpperCase();
  const geoExpected = (expected.searchParams.get("geo") || "").trim().toUpperCase();
  if (geoActual !== geoExpected) return false;
  return true;
}

function rowFingerprint(rows) {
  return JSON.stringify((rows || []).map(row => [row.query, row.growth, row.interest]));
}

export async function waitForRisingPage(tabId, expectedUrl, { signal, settleMs = 3000, timeoutMs = 45000, previousFingerprint = null, navGraceMs = 10000, softBlankGraceMs = 3000 } = {}) {
  const started = Date.now();
  let fingerprint = "";
  let stableSince = 0;
  let softBlankSince = 0;
  let switchedToRising = false;
  let reachedTarget = previousFingerprint !== null;
  let lastError = "Google Trends 页面加载超时，请确认已登录并重试。";
  const settle = Math.max(1200, settleMs);
  const effectiveNavGrace = Math.min(navGraceMs, timeoutMs);

  while (Date.now() - started < timeoutMs) {
    signal?.throwIfAborted();
    const tab = await chrome.tabs.get(tabId);
    if (tab.status !== "complete" || tab.pendingUrl) {
      fingerprint = "";
      softBlankSince = 0;
      await pause(400, signal);
      continue;
    }
    if (!sameTrendsQuery(tab.url, expectedUrl)) {
      if (tab.url && /^https:\/\/accounts\.google\.com\//i.test(tab.url)) {
        const error = new Error("请先在 Google Trends 页面登录 Google 账号，再继续采集。");
        error.fatal = true;
        throw error;
      }
      // Right after chrome.tabs.update(), the tab can briefly report the previous URL as "complete".
      if (!reachedTarget && Date.now() - started < effectiveNavGrace) {
        lastError = `等待页面跳转到目标词根（当前地址：${tab.url || "未知"}）。`;
        await pause(350, signal);
        continue;
      }
      throw new Error("Google Trends 页面已跳转或查询条件已改变，已停止当前词根。");
    }
    reachedTarget = true;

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
      softBlankSince = 0;
      await pause(500, signal);
      continue;
    }
    if (capture.softBlank) {
      lastError = capture.error || "Google Trends 榜单返回 0 行（疑似后端静默限流/风控）。";
      fingerprint = "";
      if (!softBlankSince) softBlankSince = Date.now();
      if (Date.now() - softBlankSince >= softBlankGraceMs) {
        const error = new Error(lastError);
        error.softBlank = true;
        throw error;
      }
      await pause(400, signal);
      continue;
    }
    softBlankSince = 0;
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

export async function trySwitchRootInTab(tabId, nextRoot, expectedUrl, { signal, timeoutMs = 3500 } = {}) {
  let previousFingerprint = null;
  try {
    const [before] = await chrome.scripting.executeScript({ target: { tabId }, func: readRisingQueriesPage });
    if (before?.result?.rows?.length) {
      previousFingerprint = rowFingerprint(before.result.rows);
    }
  } catch {
    // Proceed even if old page had no readable rows.
  }
  signal?.throwIfAborted();

  let switched = false;
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId }, func: switchRootInPage, args: [nextRoot] });
    switched = Boolean(res?.result?.ok);
  } catch {
    return { switched: false, previousFingerprint: null };
  }
  if (!switched) return { switched: false, previousFingerprint: null };

  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    signal?.throwIfAborted();
    try {
      const tab = await chrome.tabs.get(tabId);
      if (sameTrendsQuery(tab.pendingUrl || tab.url, expectedUrl)) {
        return { switched: true, previousFingerprint };
      }
    } catch {
      return { switched: false, previousFingerprint: null };
    }
    await pause(250, signal);
  }
  return { switched: false, previousFingerprint: null };
}

export async function collectRootTab(tabId, expectedUrl, { signal, settleMs = 3000, maxPages = 5, timeoutMs = 45000, maxSoftRetries = 2, softRetryBaseMs = 6000, softBlankGraceMs = 3000, minGrowthPercent = 0, onlyBreakout = false, jitterEnabled = true, pageDelayMs = null, initialPreviousFingerprint = null, onStatus } = {}) {
  let first;
  let prevFp = initialPreviousFingerprint;
  for (let attempt = 0; ; attempt++) {
    try {
      first = await waitForRisingPage(tabId, expectedUrl, { signal, settleMs, timeoutMs, softBlankGraceMs, previousFingerprint: prevFp });
      break;
    } catch (error) {
      if (!error.softBlank || signal?.aborted || attempt >= maxSoftRetries) {
        if (error.softBlank && attempt > 0) {
          const wrapped = new Error(`Google Trends 榜单持续返回空数据（疑似静默风控，已自动刷新重试 ${attempt} 次），建议调大词根间隔或稍后重试。`);
          wrapped.softBlank = true;
          throw wrapped;
        }
        throw error;
      }
      const waitMs = softRetryBaseMs * (attempt + 1);
      const waitSec = Math.max(1, Math.round(waitMs / 1000));
      for (let remain = waitSec; remain > 0; remain--) {
        signal?.throwIfAborted();
        onStatus?.(`榜单未加载（Google 静默风控），等待 ${remain} 秒后自动刷新重试（${attempt + 1}/${maxSoftRetries}）…`);
        await pause(Math.min(1000, waitMs), signal);
      }
      onStatus?.(`正在自动刷新页面重试（${attempt + 1}/${maxSoftRetries}）…`);
      prevFp = null;
      await chrome.tabs.reload(tabId);
      await pause(500, signal);
    }
  }
  const pages = [first.rows || []];
  let current = first;
  let stoppedEarly = false;

  while (!current.empty && current.hasNext && pages.length < maxPages) {
    signal?.throwIfAborted();
    if (shouldStopPagingByThreshold(current.rows, { minGrowthPercent, onlyBreakout })) {
      stoppedEarly = true;
      onStatus?.(onlyBreakout ? "当前页已低于暴增/飙升（Breakout）门槛，提前结束翻页。" : `当前页末尾已低于涨幅 ≥${minGrowthPercent}% 门槛，提前结束翻页。`);
      break;
    }
    const pauseMs = typeof pageDelayMs === "number" ? pageDelayMs : computePagePauseMs({ enabled: jitterEnabled });
    if (pauseMs > 0) {
      onStatus?.(`等待翻到第 ${pages.length + 1} 页…`);
      await pause(pauseMs, signal);
    }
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
    stoppedEarly,
    capturedAt: new Date().toISOString(),
  };
}
