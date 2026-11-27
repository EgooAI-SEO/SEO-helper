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
    <section><div>热门查询</div><table><thead><tr><th></th><th>查询</th><th>搜索热度</th><th>变化</th></tr></thead>
      <tbody><tr><td>1</td><td><div><span>top query ignored</span></div></td><td>100</td><td>+5%</td></tr></tbody></table></section>
    <section id="rising"><div>热度上升的查询</div>
      <table><thead><tr><th></th><th>查询</th><th>搜索热度</th><th>变化</th></tr></thead><tbody id="rising-body"></tbody></table>
      <button id="next-page" type="button" aria-label="下一页">下一页</button>
    </section>
    <section><div>热度上升的主题</div><table><thead><tr><th></th><th>主题</th><th>搜索热度</th><th>变化</th></tr></thead>
      <tbody><tr><td>1</td><td><div><span>topic ignored</span></div></td><td>80</td><td>飙升</td></tr></tbody></table></section>
    <script>
      const pages = ${JSON.stringify(pages)};
      let idx = 0;
      const body = document.getElementById("rising-body");
      const next = document.getElementById("next-page");
      function render() {
        body.innerHTML = pages[idx].map(row =>
          '<tr><td>' + row.rank + '</td><td><div><span>' + row.query + '</span></div></td><td>' + row.interest + '</td><td>' + row.growth + '</td></tr>'
        ).join("");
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
