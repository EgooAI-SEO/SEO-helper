import { PRESET_ROOTS } from "../../../shared/root-library.js";
import { parseRoots } from "../../../shared/root-batches.js";
import { TRENDS_ORIGIN, isTrendsUrl, validateDate, exploreUrl } from "../explore.js";

export { TRENDS_ORIGIN, isTrendsUrl, validateDate, exploreUrl };
export const STORAGE_KEY = "seoHelper:google-trends:rising";
export const DEFAULT_ROOTS = PRESET_ROOTS.map(({ root }) => root).join("\n");
export const DEFAULT_CONFIG = {
  roots: DEFAULT_ROOTS,
  date: "today 1-m",
  geo: "",
  intervalSeconds: 6,
  settleSeconds: 3,
  maxPages: 5,
  dedupeExport: true,
  minGrowthPercent: 0,
  jitterEnabled: true,
  batchRestEvery: 8,
  batchRestSeconds: 45,
  preferSpaSwitch: true,
};

export function parseRootList(text) {
  if (typeof text !== "string" || text.length > 32000) {
    throw new Error("词根列表应为文本，最多 32,000 个字符。");
  }
  return parseRoots(text);
}

export function validateConfig(value = {}) {
  const roots = parseRootList(typeof value.roots === "string" ? value.roots : "");
  const date = typeof value.date === "string" ? value.date : DEFAULT_CONFIG.date;
  const geo = typeof value.geo === "string" ? value.geo : DEFAULT_CONFIG.geo;
  exploreUrl("validation", { date, geo });
  const intervalSeconds = Number(value.intervalSeconds ?? DEFAULT_CONFIG.intervalSeconds);
  const settleSeconds = Number(value.settleSeconds ?? DEFAULT_CONFIG.settleSeconds);
  const maxPages = Number(value.maxPages ?? DEFAULT_CONFIG.maxPages);
  const batchRestEvery = Number(value.batchRestEvery ?? DEFAULT_CONFIG.batchRestEvery);
  const batchRestSeconds = Number(value.batchRestSeconds ?? DEFAULT_CONFIG.batchRestSeconds);
  const minGrowthRaw = value.minGrowthPercent === "" || value.minGrowthPercent === null || value.minGrowthPercent === undefined
    ? DEFAULT_CONFIG.minGrowthPercent
    : Number(value.minGrowthPercent);
  if (!Number.isFinite(intervalSeconds) || intervalSeconds < 2 || intervalSeconds > 60) {
    throw new Error("词根间隔应在 2–60 秒之间。");
  }
  if (!Number.isFinite(settleSeconds) || settleSeconds < 2 || settleSeconds > 30) {
    throw new Error("页面稳定等待应在 2–30 秒之间。");
  }
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 10) {
    throw new Error("单根词最大翻页数应在 1–10 页之间。");
  }
  if (!Number.isInteger(batchRestEvery) || batchRestEvery < 0 || batchRestEvery > 50) {
    throw new Error("阶段休息频次应在 0–50 个词根之间（0 为关闭）。");
  }
  if (!Number.isFinite(batchRestSeconds) || batchRestSeconds < 10 || batchRestSeconds > 300) {
    throw new Error("阶段长休息时长应在 10–300 秒之间。");
  }
  if (!Number.isFinite(minGrowthRaw) || minGrowthRaw < 0 || minGrowthRaw > 100000) {
    throw new Error("最小涨幅阈值应在 0–100000% 之间。");
  }
  return {
    roots: roots.join("\n"),
    date,
    geo,
    intervalSeconds,
    settleSeconds,
    maxPages,
    dedupeExport: Boolean(value.dedupeExport ?? DEFAULT_CONFIG.dedupeExport),
    minGrowthPercent: minGrowthRaw,
    jitterEnabled: Boolean(value.jitterEnabled ?? DEFAULT_CONFIG.jitterEnabled),
    batchRestEvery,
    batchRestSeconds,
    preferSpaSwitch: Boolean(value.preferSpaSwitch ?? DEFAULT_CONFIG.preferSpaSwitch),
  };
}

export function computeJitterSeconds(baseSeconds, { enabled = true, minSeconds = 2, minFactor = 0.8, maxFactor = 1.4, random = Math.random } = {}) {
  const base = Math.max(minSeconds, Number(baseSeconds) || minSeconds);
  if (!enabled) return Math.round(base);
  const clampedRandom = Math.min(1, Math.max(0, Number(random()) || 0));
  const factor = minFactor + clampedRandom * (maxFactor - minFactor);
  return Math.max(minSeconds, Math.round(base * factor));
}

export function computePagePauseMs({ enabled = true, random = Math.random } = {}) {
  if (!enabled) return 1000;
  const clampedRandom = Math.min(1, Math.max(0, Number(random()) || 0));
  return Math.round(1200 + clampedRandom * 1600);
}

export function remainingCooldownSeconds(cooldownUntil, now = Date.now()) {
  const target = Number(cooldownUntil);
  if (!Number.isFinite(target) || target <= now) return 0;
  return Math.ceil((target - now) / 1000);
}

export function rootUrl(root, config = DEFAULT_CONFIG, currentUrl) {
  if (typeof root !== "string") throw new Error("请输入有效的词根。");
  const clean = root.trim().replace(/\s+/g, " ");
  if (!clean || clean.length > 150 || /[\r\n,，;；]/.test(clean)) {
    throw new Error("单个词根不能为空、超过 150 字符或包含分隔符。");
  }
  return exploreUrl(clean, { date: config.date, geo: config.geo }, currentUrl);
}

export function queryKey(root, config = DEFAULT_CONFIG) {
  return JSON.stringify([root.trim().replace(/\s+/g, " ").toLowerCase(), config.date, config.geo || ""]);
}

const BREAKOUT_LABEL = /(暴增|飙升|飆升|激增|猛增|突增|breakout)/i;

export function parseGrowth(raw) {
  const text = typeof raw === "string" ? raw.replace(/[↑↓▲▼]/g, " ").replace(/\s+/g, " ").trim() : "";
  if (!text) return { text: "", isBreakout: false, percent: null };
  const breakoutMatch = text.match(BREAKOUT_LABEL);
  if (breakoutMatch) {
    const label = /breakout/i.test(breakoutMatch[1]) ? "Breakout" : breakoutMatch[1];
    return { text: label, isBreakout: true, percent: null };
  }
  const match = text.match(/([+-]?\s*[\d,]+(?:\.\d+)?)\s*%/);
  if (match) {
    const normalized = match[1].replace(/[\s,]/g, "");
    const parsed = Number(normalized);
    if (Number.isFinite(parsed)) {
      const display = match[0].replace(/\s+/g, "");
      return { text: display, isBreakout: false, percent: parsed };
    }
  }
  return { text, isBreakout: false, percent: null };
}

export function normalizeRisingItem(raw, fallbackRank = 1) {
  if (!raw || typeof raw.query !== "string") return null;
  const query = raw.query.replace(/\s+/g, " ").trim();
  if (!query || query.length > 200 || /^(\/m\/|\/g\/)/.test(query)) return null;
  const growth = parseGrowth(raw.growth ?? "");
  const interestRaw = raw.interest === null || raw.interest === undefined || raw.interest === "" ? null : Number(String(raw.interest).replace(/,/g, "").trim());
  const interest = Number.isFinite(interestRaw) ? interestRaw : null;
  const rankRaw = Number.parseInt(String(raw.rank ?? ""), 10);
  const rank = Number.isInteger(rankRaw) && rankRaw > 0 ? rankRaw : fallbackRank;
  const translation = typeof raw.translation === "string" ? raw.translation.replace(/\s+/g, " ").trim() : "";
  return {
    rank,
    query,
    translation,
    growth: growth.text,
    isBreakout: growth.isBreakout,
    growthPercent: growth.percent,
    interest,
  };
}

export function mergeRisingPages(pages) {
  const seen = new Set();
  const items = [];
  let pageCount = 0;
  for (const page of pages || []) {
    if (!Array.isArray(page)) continue;
    pageCount++;
    for (const raw of page) {
      const item = normalizeRisingItem(raw, items.length + 1);
      if (!item) continue;
      const key = item.query.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({ ...item, rank: items.length + 1 });
    }
  }
  return { items, pageCount };
}

export function compareGrowthDesc(a, b) {
  if (Boolean(a.isBreakout) !== Boolean(b.isBreakout)) return a.isBreakout ? -1 : 1;
  const percentA = typeof a.growthPercent === "number" ? a.growthPercent : -Infinity;
  const percentB = typeof b.growthPercent === "number" ? b.growthPercent : -Infinity;
  if (percentA !== percentB) return percentB - percentA;
  return 0;
}

export function buildDetailedRows(roots, records, config) {
  const rows = [];
  const geo = config.geo || "GLOBAL";
  for (const root of roots) {
    const record = records?.[queryKey(root, config)];
    if (!record || record.state !== "done" || !Array.isArray(record.items) || !record.items.length) continue;
    for (const item of record.items) {
      rows.push({
        root,
        rank: item.rank,
        query: item.query,
        translation: item.translation || "",
        growth: item.growth || "",
        isBreakout: Boolean(item.isBreakout),
        growthPercent: typeof item.growthPercent === "number" ? item.growthPercent : null,
        interest: typeof item.interest === "number" ? item.interest : null,
        date: config.date,
        geo,
        sourceUrl: record.url || "",
        capturedAt: record.capturedAt || "",
      });
    }
  }
  return rows;
}

export function buildAggregatedRows(roots, records, config) {
  const detailed = buildDetailedRows(roots, records, config);
  const map = new Map();
  for (const row of detailed) {
    const key = row.query.toLowerCase();
    const existing = map.get(key);
    if (!existing) {
      map.set(key, {
        query: row.query,
        translation: row.translation,
        growth: row.growth,
        isBreakout: row.isBreakout,
        growthPercent: row.growthPercent,
        interest: row.interest,
        roots: [row.root],
        rootCount: 1,
        bestRank: row.rank,
        date: row.date,
        geo: row.geo,
        sourceUrl: row.sourceUrl,
        capturedAt: row.capturedAt,
      });
      continue;
    }
    if (!existing.roots.some(item => item.toLowerCase() === row.root.toLowerCase())) {
      existing.roots.push(row.root);
      existing.rootCount = existing.roots.length;
    }
    if (!existing.translation && row.translation) existing.translation = row.translation;
    if (compareGrowthDesc(row, existing) < 0) {
      existing.growth = row.growth;
      existing.isBreakout = row.isBreakout;
      existing.growthPercent = row.growthPercent;
      existing.sourceUrl = row.sourceUrl;
    }
    if (typeof row.interest === "number" && (existing.interest === null || row.interest > existing.interest)) {
      existing.interest = row.interest;
    }
    if (row.rank < existing.bestRank) existing.bestRank = row.rank;
    if (row.capturedAt > existing.capturedAt) existing.capturedAt = row.capturedAt;
  }
  return [...map.values()].sort((a, b) => {
    const byGrowth = compareGrowthDesc(a, b);
    if (byGrowth !== 0) return byGrowth;
    if (a.rootCount !== b.rootCount) return b.rootCount - a.rootCount;
    const interestA = a.interest ?? -1;
    const interestB = b.interest ?? -1;
    if (interestA !== interestB) return interestB - interestA;
    if (a.bestRank !== b.bestRank) return a.bestRank - b.bestRank;
    return a.query.localeCompare(b.query);
  });
}

export function shouldStopPagingByThreshold(rows, { onlyBreakout = false, minGrowthPercent = 0 } = {}) {
  const minGrowth = Number.isFinite(Number(minGrowthPercent)) && Number(minGrowthPercent) > 0
    ? Number(minGrowthPercent)
    : 0;
  if (!onlyBreakout && minGrowth <= 0) return false;
  if (!Array.isArray(rows) || !rows.length) return false;

  // Rising queries are sorted descending by growth (Breakout -> high % -> low %).
  // Inspect the last row that carries a parsed growth value; once it drops below threshold, later pages cannot qualify.
  let lastWithGrowth = null;
  for (let i = rows.length - 1; i >= 0; i--) {
    const item = rows[i];
    if (!item) continue;
    const isBreakout = typeof item.isBreakout === "boolean" ? item.isBreakout : parseGrowth(item.growth).isBreakout;
    const growthPercent = typeof item.growthPercent === "number" ? item.growthPercent : parseGrowth(item.growth).percent;
    if (isBreakout || typeof growthPercent === "number") {
      lastWithGrowth = { isBreakout, growthPercent };
      break;
    }
  }
  if (!lastWithGrowth) return false;
  if (onlyBreakout) return !lastWithGrowth.isBreakout;
  if (lastWithGrowth.isBreakout) return false;
  return lastWithGrowth.growthPercent < minGrowth;
}

export function filterRows(rows, { onlyBreakout = false, minGrowthPercent = 0, search = "" } = {}) {
  const term = search.trim().toLowerCase();
  const minGrowth = Number.isFinite(Number(minGrowthPercent)) && Number(minGrowthPercent) > 0
    ? Number(minGrowthPercent)
    : 0;
  return rows.filter(row => {
    if (onlyBreakout && !row.isBreakout) return false;
    if (minGrowth > 0) {
      if (!row.isBreakout && !(typeof row.growthPercent === "number" && row.growthPercent >= minGrowth)) {
        return false;
      }
    }
    if (!term) return true;
    const rootsText = Array.isArray(row.roots) ? row.roots.join(" ") : (row.root || "");
    return `${row.query} ${row.translation || ""} ${rootsText} ${row.growth || ""}`.toLowerCase().includes(term);
  });
}

export function summarizeProgress(roots, records, config) {
  let done = 0;
  let empty = 0;
  let error = 0;
  let pending = 0;
  for (const root of roots) {
    const state = records?.[queryKey(root, config)]?.state;
    if (state === "done") done++;
    else if (state === "empty") empty++;
    else if (state === "error") error++;
    else pending++;
  }
  const detailed = buildDetailedRows(roots, records, config);
  const aggregated = buildAggregatedRows(roots, records, config);
  const breakoutCount = aggregated.filter(row => row.isBreakout).length;
  return {
    totalRoots: roots.length,
    doneRoots: done,
    emptyRoots: empty,
    errorRoots: error,
    pendingRoots: pending,
    totalRawRows: detailed.length,
    uniqueQueries: aggregated.length,
    breakoutQueries: breakoutCount,
  };
}

function csvCell(value) {
  const text = value === null || value === undefined ? "" : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function tsvCell(value) {
  const text = value === null || value === undefined ? "" : String(value);
  return text.replace(/[\t\r\n]+/g, " ");
}

function rowValues(row, aggregated) {
  if (aggregated) {
    return [
      row.query,
      row.translation || "",
      row.growth || "",
      row.isBreakout ? "true" : "false",
      row.growthPercent ?? "",
      row.interest ?? "",
      row.rootCount,
      Array.isArray(row.roots) ? row.roots.join(" | ") : "",
      row.bestRank,
      row.date,
      row.geo,
      row.sourceUrl,
      row.capturedAt,
    ];
  }
  return [
    row.root,
    row.rank,
    row.query,
    row.translation || "",
    row.growth || "",
    row.isBreakout ? "true" : "false",
    row.growthPercent ?? "",
    row.interest ?? "",
    row.date,
    row.geo,
    row.sourceUrl,
    row.capturedAt,
  ];
}

const AGGREGATED_HEADERS = ["query", "translation", "growth", "is_breakout", "growth_percent", "interest", "root_count", "matched_roots", "best_rank", "date", "geo", "source_url", "captured_at"];
const DETAILED_HEADERS = ["root", "rank", "query", "translation", "growth", "is_breakout", "growth_percent", "interest", "date", "geo", "source_url", "captured_at"];

export function buildCsv(rows, { aggregated = true } = {}) {
  const headers = aggregated ? AGGREGATED_HEADERS : DETAILED_HEADERS;
  const lines = [headers.map(csvCell).join(",")];
  for (const row of rows) lines.push(rowValues(row, aggregated).map(csvCell).join(","));
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}

export function buildTsv(rows, { aggregated = true } = {}) {
  const headers = aggregated ? AGGREGATED_HEADERS : DETAILED_HEADERS;
  const lines = [headers.map(tsvCell).join("\t")];
  for (const row of rows) lines.push(rowValues(row, aggregated).map(tsvCell).join("\t"));
  return lines.join("\n");
}

export function buildJsonExport({ roots, records, config, rows, aggregated = true, onlyBreakout = false, minGrowthPercent = 0, exportedAt = new Date().toISOString() }) {
  const summary = summarizeProgress(roots, records, config);
  const rootSummaries = roots.map(root => {
    const record = records?.[queryKey(root, config)];
    return {
      root,
      state: record?.state || "pending",
      count: record?.items?.length || 0,
      pageCount: record?.pageCount || 0,
      error: record?.error || null,
      url: record?.url || rootUrl(root, config),
      capturedAt: record?.capturedAt || null,
    };
  });
  return JSON.stringify({
    exportedAt,
    platform: "google-trends",
    mode: aggregated ? "aggregated" : "detailed",
    filters: {
      date: config.date,
      geo: config.geo || "GLOBAL",
      minGrowthPercent: Number(minGrowthPercent) || 0,
      onlyBreakout: Boolean(onlyBreakout),
    },
    summary: { ...summary, exportedRows: rows.length },
    roots: rootSummaries,
    rows,
  }, null, 2);
}

export function exportFilename(config, { aggregated = true, ext = "csv", now = new Date() } = {}) {
  const slug = value => String(value || "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "all";
  const datePart = slug(config.date);
  const geoPart = slug(config.geo || "global");
  const stamp = now.toISOString().slice(0, 19).replaceAll(":", "").replace("T", "-");
  return `google-trends-rising-${datePart}-${geoPart}-${aggregated ? "summary" : "detail"}-${stamp}.${ext}`;
}
