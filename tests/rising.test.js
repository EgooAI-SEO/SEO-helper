import test from "node:test";
import assert from "node:assert/strict";
import {
  STORAGE_KEY,
  DEFAULT_CONFIG,
  parseRootList,
  validateConfig,
  rootUrl,
  queryKey,
  parseGrowth,
  mergeRisingPages,
  buildDetailedRows,
  buildAggregatedRows,
  shouldStopPagingByThreshold,
  filterRows,
  summarizeProgress,
  buildCsv,
  buildTsv,
  buildJsonExport,
  exportFilename,
  computeJitterSeconds,
  computePagePauseMs,
  remainingCooldownSeconds,
} from "../src/platforms/google-trends/rising/core.js";
import { sameTrendsQuery, collectRootTab, trySwitchRootInTab } from "../src/platforms/google-trends/rising/collector.js";

test("rising root parsing, validation and URL building preserve phrases and filters", () => {
  assert.equal(STORAGE_KEY, "seoHelper:google-trends:rising");
  assert.deepEqual(parseRootList("Generator, ai writer\ngenerator；Translator"), ["Generator", "ai writer", "Translator"]);
  const config = validateConfig({ roots: "Generator\nConverter", date: "now 7-d", geo: "US", intervalSeconds: 5, settleSeconds: 3, maxPages: 4 });
  assert.equal(config.roots, "Generator\nConverter");
  assert.equal(config.intervalSeconds, 5);
  assert.equal(config.maxPages, 4);
  assert.throws(() => validateConfig({ ...DEFAULT_CONFIG, intervalSeconds: 1 }), /2–60/);
  assert.throws(() => validateConfig({ ...DEFAULT_CONFIG, maxPages: 12 }), /1–10/);
  assert.throws(() => validateConfig({ ...DEFAULT_CONFIG, batchRestEvery: 99 }), /0–50/);
  assert.throws(() => validateConfig({ ...DEFAULT_CONFIG, batchRestSeconds: 5 }), /10–300/);
  assert.equal(computeJitterSeconds(10, { enabled: false }), 10);
  assert.equal(computeJitterSeconds(10, { enabled: true, random: () => 0 }), 8);
  assert.equal(computeJitterSeconds(10, { enabled: true, random: () => 1 }), 14);
  assert.equal(computePagePauseMs({ enabled: false }), 1000);
  assert.equal(computePagePauseMs({ enabled: true, random: () => 0.5 }), 2000);
  assert.equal(remainingCooldownSeconds(10_500, 10_000), 1);
  assert.equal(remainingCooldownSeconds(9_000, 10_000), 0);
  assert.throws(() => rootUrl("a,b", config), /分隔符/);

  const url = rootUrl("ai writer", config, "https://trends.google.com/explore?q=old&cat=7&gprop=youtube&hl=zh-CN");
  const parsed = new URL(url);
  assert.equal(parsed.pathname, "/explore");
  assert.equal(parsed.searchParams.get("q"), "ai writer");
  assert.equal(parsed.searchParams.get("date"), "now 7-d");
  assert.equal(parsed.searchParams.get("geo"), "US");
  assert.equal(parsed.searchParams.get("cat"), "7");
  assert.equal(parsed.searchParams.get("gprop"), "youtube");
  assert.equal(parsed.searchParams.get("hl"), "zh-CN");
  assert.notEqual(queryKey("Generator", config), queryKey("Generator", { ...config, date: "today 1-m" }));
});

test("growth parsing and multi-page merging distinguish Breakout, percentages and topic IDs", () => {
  assert.deepEqual(parseGrowth("飙升"), { text: "飙升", isBreakout: true, percent: null });
  assert.deepEqual(parseGrowth("↑ 飙升"), { text: "飙升", isBreakout: true, percent: null });
  assert.deepEqual(parseGrowth("暴增"), { text: "暴增", isBreakout: true, percent: null });
  assert.deepEqual(parseGrowth("↑ 暴增"), { text: "暴增", isBreakout: true, percent: null });
  assert.deepEqual(parseGrowth("飆升"), { text: "飆升", isBreakout: true, percent: null });
  assert.deepEqual(parseGrowth("Breakout"), { text: "Breakout", isBreakout: true, percent: null });
  assert.deepEqual(parseGrowth("+1,250%"), { text: "+1,250%", isBreakout: false, percent: 1250 });
  assert.deepEqual(parseGrowth("↑ +4,500%"), { text: "+4,500%", isBreakout: false, percent: 4500 });
  assert.deepEqual(parseGrowth("+45%"), { text: "+45%", isBreakout: false, percent: 45 });

  const merged = mergeRisingPages([
    [
      { rank: 1, query: "ai video generator", translation: "AI 视频生成器", growth: "飙升", interest: 88 },
      { rank: 2, query: "/m/012345", growth: "Breakout", interest: 90 },
      { rank: 3, query: "pdf converter free", growth: "+350%", interest: "42" },
    ],
    [
      { rank: 1, query: "AI Video Generator", growth: "+200%", interest: 50 },
      { rank: 2, query: "image upscaler online", growth: "+180%", interest: null },
    ],
  ]);
  assert.equal(merged.pageCount, 2);
  assert.equal(merged.items.length, 3);
  assert.deepEqual(merged.items.map(item => [item.rank, item.query, item.isBreakout, item.growthPercent, item.interest]), [
    [1, "ai video generator", true, null, 88],
    [2, "pdf converter free", false, 350, 42],
    [3, "image upscaler online", false, 180, null],
  ]);
});

test("cross-root aggregation, filtering and CSV/TSV/JSON exports are Agent-ready", () => {
  const config = validateConfig({ roots: "Generator\nMaker\nEmptyRoot", date: "today 1-m", geo: "US" });
  const roots = parseRootList(config.roots);
  const records = {
    [queryKey("Generator", config)]: {
      root: "Generator",
      state: "done",
      url: rootUrl("Generator", config),
      pageCount: 2,
      capturedAt: "2026-11-27T08:00:00.000Z",
      items: mergeRisingPages([[
        { query: "sora video generator", translation: "Sora 视频生成器", growth: "Breakout", interest: 75 },
        { query: "quote, \"logo\" maker", growth: "+400%", interest: 40 },
      ]]).items,
    },
    [queryKey("Maker", config)]: {
      root: "Maker",
      state: "done",
      url: rootUrl("Maker", config),
      pageCount: 1,
      capturedAt: "2026-11-27T08:01:00.000Z",
      items: mergeRisingPages([[
        { query: "Sora Video Generator", growth: "+900%", interest: 92 },
        { query: "poster maker ai", growth: "+120%", interest: 30 },
      ]]).items,
    },
    [queryKey("EmptyRoot", config)]: {
      root: "EmptyRoot",
      state: "empty",
      url: rootUrl("EmptyRoot", config),
      pageCount: 0,
      items: [],
      capturedAt: "2026-11-27T08:02:00.000Z",
    },
  };

  const summary = summarizeProgress(roots, records, config);
  assert.equal(summary.doneRoots, 2);
  assert.equal(summary.emptyRoots, 1);
  assert.equal(summary.totalRawRows, 4);
  assert.equal(summary.uniqueQueries, 3);
  assert.equal(summary.breakoutQueries, 1);

  const detailed = buildDetailedRows(roots, records, config);
  assert.equal(detailed.length, 4);

  const aggregated = buildAggregatedRows(roots, records, config);
  assert.equal(aggregated.length, 3);
  assert.equal(aggregated[0].query, "sora video generator");
  assert.equal(aggregated[0].isBreakout, true);
  assert.equal(aggregated[0].rootCount, 2);
  assert.deepEqual(aggregated[0].roots, ["Generator", "Maker"]);
  assert.equal(aggregated[0].interest, 92);
  assert.equal(aggregated[1].query, 'quote, "logo" maker');
  assert.equal(aggregated[2].query, "poster maker ai");

  assert.equal(filterRows(aggregated, { onlyBreakout: true }).length, 1);
  assert.equal(filterRows(aggregated, { minGrowthPercent: 200 }).length, 2);
  assert.deepEqual(filterRows(aggregated, { minGrowthPercent: 200 }).map(row => row.query), ["sora video generator", 'quote, "logo" maker']);
  assert.equal(filterRows(aggregated, { minGrowthPercent: 400 }).length, 2);
  assert.equal(filterRows(aggregated, { minGrowthPercent: 401 }).length, 1);
  assert.equal(filterRows(aggregated, { search: "视频" }).length, 1);
  assert.equal(filterRows(aggregated, { search: "Generator" }).length, 2);

  const csv = buildCsv(aggregated, { aggregated: true });
  assert.ok(csv.startsWith("\uFEFFquery,translation,growth,is_breakout,growth_percent,interest,root_count,matched_roots,best_rank,date,geo,source_url,captured_at\r\n"));
  assert.ok(csv.includes('"quote, ""logo"" maker"'));
  assert.ok(csv.includes("Generator | Maker"));

  const tsv = buildTsv(detailed, { aggregated: false });
  assert.ok(tsv.startsWith("root\trank\tquery\ttranslation\tgrowth\t"));

  const parsedJson = JSON.parse(buildJsonExport({ roots, records, config, rows: aggregated, aggregated: true, minGrowthPercent: 200, onlyBreakout: false, exportedAt: "2026-11-27T08:05:00.000Z" }));
  assert.equal(parsedJson.mode, "aggregated");
  assert.equal(parsedJson.filters.minGrowthPercent, 200);
  assert.equal(parsedJson.filters.onlyBreakout, false);
  assert.equal(parsedJson.summary.exportedRows, 3);
  assert.equal(parsedJson.roots.length, 3);
  assert.equal(parsedJson.rows[0].query, "sora video generator");

  const filename = exportFilename(config, { aggregated: true, ext: "csv", now: new Date("2026-11-27T08:05:09.000Z") });
  assert.equal(filename, "google-trends-rising-today-1-m-us-summary-2026-11-27-080509.csv");
});

test("collector paginates rising queries, switches Top to Rising, detects empty and rate limits", async () => {
  const expected = "https://trends.google.com/explore?q=Generator&date=today+1-m";
  assert.equal(sameTrendsQuery("https://trends.google.com/explore?q=generator&date=today%201-m&hl=zh-CN", expected), true);
  assert.equal(sameTrendsQuery("https://trends.google.com/explore?q=Other&date=today%201-m", expected), false);

  const originalChrome = globalThis.chrome;
  try {
    let pageNumber = 1;
    let switched = false;
    let tabPolls = 0;
    globalThis.chrome = {
      tabs: {
        async get() {
          tabPolls++;
          // Simulate brief race right after chrome.tabs.update where previous URL still reports complete.
          if (tabPolls === 1) {
            return { id: 1, status: "complete", url: "https://trends.google.com/explore?q=PreviousRoot&date=today+1-m" };
          }
          return { id: 1, status: "complete", url: expected };
        },
      },
      scripting: {
        async executeScript({ func }) {
          if (func.name === "switchToRisingView") {
            switched = true;
            return [{ result: true }];
          }
          if (func.name === "clickNextRisingPage") {
            if (pageNumber < 2) { pageNumber++; return [{ result: true }]; }
            return [{ result: false }];
          }
          if (!switched) return [{ result: { url: expected, busy: false, needsSwitchToRising: true, rows: [], hasNext: false } }];
          if (pageNumber === 1) {
            return [{ result: { url: expected, busy: false, empty: false, hasNext: true, rows: [{ rank: 1, query: "term one", growth: "Breakout", interest: 80 }] } }];
          }
          return [{ result: { url: expected, busy: false, empty: false, hasNext: false, rows: [{ rank: 6, query: "term two", growth: "+250%", interest: 45 }] } }];
        },
      },
    };

    const result = await collectRootTab(1, expected, { settleMs: 1200, maxPages: 5, timeoutMs: 10000, pageDelayMs: 0 });
    assert.equal(switched, true);
    assert.equal(result.empty, false);
    assert.equal(result.pageCount, 2);
    assert.deepEqual(result.items.map(item => item.query), ["term one", "term two"]);

    // Rate limit should throw error with rateLimited = true.
    globalThis.chrome.scripting.executeScript = async () => [{ result: { url: expected, busy: false, rateLimited: true, error: "限流" } }];
    await assert.rejects(
      () => collectRootTab(1, expected, { settleMs: 1200, maxPages: 2, timeoutMs: 5000 }),
      error => error.rateLimited === true && error.message === "限流",
    );

    // Explicit empty state should return empty = true without failing.
    globalThis.chrome.scripting.executeScript = async () => [{ result: { url: expected, busy: false, empty: true, rows: [], hasNext: false } }];
    const emptyResult = await collectRootTab(1, expected, { settleMs: 1200, maxPages: 2, timeoutMs: 5000 });
    assert.equal(emptyResult.empty, true);
    assert.equal(emptyResult.items.length, 0);

    // Soft-blank (silent Google Trends empty RPC) should auto-reload and succeed on retry.
    let reloads = 0;
    globalThis.chrome.tabs.reload = async () => { reloads++; };
    globalThis.chrome.scripting.executeScript = async () => {
      if (reloads === 0) return [{ result: { url: expected, busy: false, softBlank: true, rows: [], hasNext: false, error: "0行" } }];
      return [{ result: { url: expected, busy: false, empty: false, hasNext: false, rows: [{ rank: 1, query: "recovered term", growth: "+320%", interest: 20 }] } }];
    };
    const recovered = await collectRootTab(1, expected, { settleMs: 1200, maxPages: 2, timeoutMs: 8000, softBlankGraceMs: 200, softRetryBaseMs: 50, maxSoftRetries: 2 });
    assert.equal(reloads, 1);
    assert.deepEqual(recovered.items.map(item => item.query), ["recovered term"]);

    // Early pagination stop when current page already drops below minGrowthPercent or onlyBreakout.
    assert.equal(shouldStopPagingByThreshold([{ growth: "+500%" }, { growth: "+200%" }], { minGrowthPercent: 200 }), false);
    assert.equal(shouldStopPagingByThreshold([{ growth: "+500%" }, { growth: "+190%" }], { minGrowthPercent: 200 }), true);
    assert.equal(shouldStopPagingByThreshold([{ growth: "暴增" }, { growth: "Breakout" }], { minGrowthPercent: 500, onlyBreakout: true }), false);
    assert.equal(shouldStopPagingByThreshold([{ growth: "暴增" }, { growth: "+900%" }], { onlyBreakout: true }), true);
    assert.equal(shouldStopPagingByThreshold([{ growth: "+50%" }], { minGrowthPercent: 0 }), false);

    let nextClicks = 0;
    globalThis.chrome.scripting.executeScript = async ({ func }) => {
      if (func.name === "clickNextRisingPage") { nextClicks++; return [{ result: true }]; }
      return [{
        result: {
          url: expected,
          busy: false,
          empty: false,
          hasNext: true,
          rows: [
            { rank: 1, query: "hot term", growth: "+450%", interest: 30 },
            { rank: 2, query: "cool term", growth: "+120%", interest: 10 },
          ],
        },
      }];
    };
    const early = await collectRootTab(1, expected, { settleMs: 1200, maxPages: 5, timeoutMs: 8000, minGrowthPercent: 200, pageDelayMs: 0 });
    assert.equal(nextClicks, 0);
    assert.equal(early.pageCount, 1);
    assert.equal(early.stoppedEarly, true);
    assert.deepEqual(early.items.map(item => item.query), ["hot term", "cool term"]);

    // SPA in-page root switch returns previousFingerprint and avoids stale rows from the previous root.
    let currentTabUrl = "https://trends.google.com/explore?q=Translator&date=today+1-m";
    let readCountAfterSpa = 0;
    globalThis.chrome.tabs.get = async () => ({ id: 1, status: "complete", url: currentTabUrl });
    globalThis.chrome.scripting.executeScript = async ({ func }) => {
      if (func.name === "switchRootInPage") {
        currentTabUrl = expected;
        return [{ result: { ok: true } }];
      }
      if (currentTabUrl !== expected) {
        return [{ result: { url: currentTabUrl, busy: false, empty: false, hasNext: false, rows: [{ rank: 1, query: "stale translator row", growth: "+500%", interest: 10 }] } }];
      }
      readCountAfterSpa++;
      if (readCountAfterSpa === 1) {
        // First read after SPA URL update still shows stale previous-root rows.
        return [{ result: { url: expected, busy: false, empty: false, hasNext: false, rows: [{ rank: 1, query: "stale translator row", growth: "+500%", interest: 10 }] } }];
      }
      return [{ result: { url: expected, busy: false, empty: false, hasNext: false, rows: [{ rank: 1, query: "fresh generator row", growth: "暴增", interest: 40 }] } }];
    };
    const spa = await trySwitchRootInTab(1, "Generator", expected, { timeoutMs: 2000 });
    assert.equal(spa.switched, true);
    assert.ok(spa.previousFingerprint);
    const fresh = await collectRootTab(1, expected, { settleMs: 1200, maxPages: 2, timeoutMs: 8000, pageDelayMs: 0, initialPreviousFingerprint: spa.previousFingerprint });
    assert.deepEqual(fresh.items.map(item => [item.query, item.isBreakout]), [["fresh generator row", true]]);
  } finally {
    globalThis.chrome = originalChrome;
  }
});
