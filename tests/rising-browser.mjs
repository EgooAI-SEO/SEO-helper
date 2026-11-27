// Isolated browser check for Google Trends Rising Queries batch collection & export.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile, writeFile, mkdir, cp } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { STORAGE_KEY } from "../src/platforms/google-trends/rising/core.js";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../", import.meta.url));
const output = join(root, "output/playwright");
const extension = join(output, "trends-rising-extension");
await mkdir(extension, { recursive: true });
const manifest = JSON.parse(await readFile(join(root, "manifest.json"), "utf8"));
await writeFile(join(extension, "manifest.json"), JSON.stringify(manifest));
await cp(join(root, "src"), join(extension, "src"), { recursive: true });

const context = await chromium.launchPersistentContext(join(output, `trends-rising-profile-${Date.now()}`), {
  executablePath: process.env.CHROME_EXECUTABLE || undefined,
  headless: true,
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  viewport: { width: 380, height: 900 },
});

const errors = [];
context.on("page", page => page.on("pageerror", error => errors.push(error.message)));

const fixtureHtml = q => {
  if (q === "EmptyRoot") {
    return `<!doctype html><meta charset="utf-8"><title>Trends Empty</title>
      <section><div>热度上升的查询</div><p>哎呀，您的搜索没有足够的数据可供显示。</p></section>`;
  }
  const pages = q === "Generator"
    ? [
      [
        { rank: 1, query: "sora video generator", interest: 90, growth: "飙升" },
        { rank: 2, query: "ai logo generator", interest: 60, growth: "+320%" },
      ],
      [
        { rank: 3, query: "voice generator free", interest: 45, growth: "+180%" },
      ],
    ]
    : [
      [
        { rank: 1, query: "Sora Video Generator", interest: 95, growth: "+850%" },
        { rank: 2, query: "thumbnail maker ai", interest: 55, growth: "Breakout" },
      ],
    ];
  return `<!doctype html><meta charset="utf-8"><title>Trends ${q}</title>
    <div id="geo-card">
      <div>按区域显示的搜索热度</div>
      <div role="progressbar" aria-valuenow="100" style="width:100px;height:6px;background:#1a73e8"></div>
    </div>
    <div id="related-searches">
      <h2>关联的搜索</h2>
      <div class="cards" style="display:flex;gap:16px">
        <div class="fG3KIc" id="top-card">
          <h3>热门搜索</h3>
          <div class="topic-strip"><div>热门主题</div><div><span>Topic Card</span></div></div>
          <table role="table" aria-label="热门搜索"><thead><tr><th colspan="2" scope="col" role="columnheader" aria-label="索引和查询">查询</th><th scope="col" role="columnheader">搜索热度</th><th colspan="2" scope="col" role="columnheader" aria-label="更改和查询操作">变化</th></tr></thead>
            <tbody><tr><td>1</td><td><div><span>top query ignored</span></div></td><td><div data-query="top query ignored" data-search-interest="100" role="img"><div style="width:100%"></div></div></td><td><i class="google-symbols" aria-hidden="true">south</i><span>-10%</span></td><td><button aria-label="更多操作"></button></td></tr></tbody></table>
          <div class="pager"><div aria-label="目前显示的是第 1-10 行，共 50 行">第 1 – 10 行（共 50 行）</div><button type="button" disabled aria-label="返回上一页"></button><button type="button" aria-label="转到下一页"></button></div>
        </div>
        <div class="fG3KIc" id="rising-card">
          <h3>热度上升的搜索</h3>
          <div class="topic-strip"><div>热度上升的主题</div><div><span>Rising Topic Ignored</span></div></div>
          <table role="table" aria-label="热度上升的搜索"><thead><tr><th colspan="2" scope="col" role="columnheader" aria-label="索引和查询">查询</th><th scope="col" role="columnheader">搜索热度</th><th colspan="2" scope="col" role="columnheader" aria-label="更改和查询操作">变化</th></tr></thead><tbody id="rising-body"></tbody></table>
          <div class="pager"><div id="pager-text"></div><button id="prev-page" type="button" disabled aria-label="返回上一页"></button><button id="next-page" type="button" aria-label="转到下一页"></button></div>
        </div>
      </div>
    </div>
    <section><div>热度上升的主题</div><table><thead><tr><th></th><th>主题</th><th>搜索热度</th><th>变化</th></tr></thead>
      <tbody><tr><td>1</td><td><div><span>topic ignored</span></div></td><td>80</td><td>飙升</td></tr></tbody></table></section>
    <script>
      const pages = ${JSON.stringify(pages)};
      let idx = 0;
      const body = document.getElementById("rising-body");
      const next = document.getElementById("next-page");
      const pagerText = document.getElementById("pager-text");
      function render() {
        body.innerHTML = pages[idx].map(row =>
          '<tr><td>' + row.rank + '</td><td><div><span>' + row.query + '</span></div></td>'
          + '<td><div data-query="' + row.query + '" data-search-interest="' + row.interest + '" role="img"><div style="width:' + row.interest + '%"></div></div></td>'
          + '<td><i class="google-symbols" aria-hidden="true">north</i><span>' + row.growth + '</span></td><td><button aria-label="更多操作"></button></td></tr>'
        ).join("");
        pagerText.textContent = '第 ' + (idx * 2 + 1) + ' – ' + (idx * 2 + pages[idx].length) + ' 行（共 3 行）';
        next.disabled = idx >= pages.length - 1;
      }
      next.addEventListener("click", () => { if (idx < pages.length - 1) { idx++; render(); } });
      render();
    </script>`;
};

try {
  await context.route("https://**/*", route => {
    const url = new URL(route.request().url());
    if (url.hostname === "trends.google.com") {
      const q = url.searchParams.get("q") || "";
      return route.fulfill({ contentType: "text/html", body: fixtureHtml(q) });
    }
    return route.abort();
  });

  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
  const id = new URL(worker.url()).hostname;
  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${id}/src/app/sidepanel.html`);
  await panel.getByRole("link", { name: "词根拓词", exact: true }).click();
  await panel.locator("#start-collect").waitFor();

  await panel.locator("#root-editor summary").click();
  await panel.locator("#roots").fill("Generator\nMaker\nEmptyRoot");
  await panel.locator("#save-roots").click();
  await panel.locator("#status").filter({ hasText: "词根列表已保存" }).waitFor();

  await panel.locator("#crawl-settings summary").click();
  await panel.locator("#interval-seconds").fill("2");
  await panel.locator("#settle-seconds").fill("2");
  await panel.locator("#save-settings").click();
  await panel.locator("#status").filter({ hasText: "采集节奏与翻页设置已保存" }).waitFor();

  await panel.locator("#start-collect").click();
  await panel.locator("#status").filter({ hasText: "本轮完成 3 个词根" }).waitFor({ timeout: 30000 });

  assert.equal(await panel.locator("#result-body tr").count(), 4);
  const firstText = await panel.locator("#result-body tr").first().innerText();
  assert.ok(firstText.includes("sora video generator"));
  assert.ok(firstText.includes("(2) Generator, Maker"));

  await panel.locator("#only-breakout").check();
  assert.equal(await panel.locator("#result-body tr").count(), 2);
  await panel.locator("#only-breakout").uncheck();

  await panel.locator('.preset-chip[data-min-growth="200"]').click();
  assert.equal(await panel.locator("#result-body tr").count(), 3);
  await panel.locator('.preset-chip[data-min-growth="0"]').click();
  assert.equal(await panel.locator("#result-body tr").count(), 4);

  await panel.locator("#dedupe-mode").uncheck();
  assert.equal(await panel.locator("#result-body tr").count(), 5);
  await panel.locator("#dedupe-mode").check();

  const saved = await panel.evaluate(async key => (await chrome.storage.local.get(key))[key], STORAGE_KEY);
  assert.equal(Object.keys(saved.records).length, 3);

  await panel.setViewportSize({ width: 280, height: 720 });
  assert.equal(await panel.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await panel.screenshot({ path: join(output, "trends-rising-narrow.png"), fullPage: true });
  assert.deepEqual(errors, []);
  console.log("PASS: Trends rising batch collector paginates, deduplicates, ignores Top/Topics, handles empty roots, persists state, and fits 280px.");
} finally {
  await context.close();
}
