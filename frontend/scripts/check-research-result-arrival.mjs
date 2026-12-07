import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const { chromium, webkit } = createRequire(import.meta.url)("playwright");
const origin = new URL(process.env.RESEARCH_TEST_ORIGIN || "http://127.0.0.1:3000").origin;
const screenEndpoint = "/api/v1/screener/run";
const backtestEndpoint = "/api/v1/factor/backtest";
const icEndpoint = "/api/v1/signal/ic_timeseries";
const factor = { id: "fixture", name: "Fixture factor", expression: "rank(close)", operators_used: ["rank"], lookback: 252 };
const date = "2026-01-02";
const metrics = { sharpe: 1.43, total_return: 0.14, ic_spearman: 0.02, n_days: 3, max_drawdown: -0.05, turnover: 0.2 };
const curve = [1, 1.05, 1.14].map((value, i) => ({ date: `2026-01-0${i + 2}`, value }));
const backtest = {
  factor_name: factor.name, equity_curve: curve, benchmark_curve: curve, train_end_index: 1,
  train_metrics: metrics, test_metrics: metrics, currency: "USD", benchmark_ticker: "SPY",
  alpha_pvalue: 0.28, beta_market: 0.1, oos_decay: 0.1,
};
const screen = {
  recommendations: Array.from({ length: 12 }, (_, i) => ({
    ticker: `FIX${i + 1}`, rank: i + 1, composite_score: 0.987 - i / 100,
    sector: "Technology", cap: 1e10, per_factor_scores: [],
  })),
  factor_diagnostics: [],
  metadata: { as_of_date: date, n_eligible_tickers: 25, method: "equal_z", lookback_days: 60 },
};

const responses = {
  [screenEndpoint]: screen,
  [backtestEndpoint]: backtest,
  "/api/v1/signal/today": { top: [], bottom: [], as_of: date, universe_size: 25, n_valid: 25 },
  "/api/v1/signal/exposure": { sector_exposure: [], cap_quintile: [], as_of: date },
  [icEndpoint]: { points: [], summary: { ic_mean: 0.02, ic_std: 0.1, ic_ir: 0.2, hit_rate: 0.55 } },
  "/api/v1/data/sectors": { sectors: ["Technology"], panel_has_sector: true },
  "/api/v1/data/universe": { universes: [{ id: "SP500_subset", ticker_count: 30 }] },
  "/api/auth/session": null,
  "/api/fe/version": { version: "dev" },
};

async function fixture(browser, target, routeOptions = {}) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: routeOptions.reducedMotion });
  const requests = [];
  const held = new Map();
  let failure;
  function hold(path) {
    const { promise, resolve } = Promise.withResolvers();
    held.set(path, promise);
    return () => { held.delete(path); resolve(); };
  }
  const releaseMetadata = routeOptions.holdMetadata ? hold("/api/v1/data/universe") : null;
  await page.addInitScript(({ target, factor }) => {
    if (target === "screener") {
      localStorage.setItem("alphacore.factor.zoo.v1", JSON.stringify([{ ...factor, direction: "long_short", savedAt: "2026-01-02" }]));
    }
    sessionStorage.setItem(`alphacore.${target}.prefill.v1`, JSON.stringify(target === "screener" ? { ids: [factor.id] } : factor));

    window.arrivals = [];
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (...args) {
      const animation = animate.apply(this, args);
      if (this.matches("[data-result-arrival]")) {
        // React's development effect replay cancels before paint.
        animation.ready.then(() => window.arrivals.push({
          title: this.parentElement.textContent.trim(),
          duration: animation.effect.getTiming().duration,
          marker: this.getBoundingClientRect().toJSON(),
        }), () => {});
      }
      return animation;
    };
  }, { target, factor });

  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith("/api/")) return route.continue();
    const path = url.pathname;
    if (route.request().method() === "POST") requests.push(path);
    await held.get(path);
    if (failure === path) return route.fulfill({ status: 422, json: { detail: "Fixture failure" } });
    return route.fulfill({ json: Object.hasOwn(responses, path) ? responses[path] : {} });
  });

  await page.goto(`${origin}/${target}`);
  return {
    page,
    requests,
    fail: (path) => { failure = path; },
    hold,
    releaseMetadata,
  };
}

const arrivals = (page) => page.evaluate(() => window.arrivals);
const waitForArrivals = (page, count) => page.waitForFunction((count) => window.arrivals.length === count, count);

test("research arrival marks on the actual routes", async (t) => {
  const browser = process.env.RESEARCH_BROWSER_CHANNEL === "webkit"
    ? await webkit.launch()
    : await chromium.launch({ channel: process.env.RESEARCH_BROWSER_CHANNEL });
  t.after(() => browser.close());

  await t.test("screener prefill, same-input rerun, retained table, failure, and reduced motion", async () => {
    const { page, requests, fail, hold, releaseMetadata } = await fixture(browser, "screener", { holdMetadata: true });
    const run = page.getByRole("button", { name: "运行 Screener", exact: true });
    const title = page.getByText("选股结果", { exact: true });
    await run.click({ trial: true });
    assert.equal(requests.length, 0);
    assert.deepEqual(await arrivals(page), []);

    const release = hold(screenEndpoint);
    await run.click();
    await page.getByText(/正在筛选 ·/).waitFor();
    assert.deepEqual(await arrivals(page), []);
    release();
    await waitForArrivals(page, 1);
    const section = page.locator("section").filter({ has: title });
    assert.equal(await section.getByText("0.987", { exact: true }).count() >= 1, true);
    assert.equal((await arrivals(page))[0].title, "选股结果");
    assert.equal((await arrivals(page))[0].duration, 650);
    assert.equal((await arrivals(page))[0].marker.height, 2);
    await page.locator("[data-result-arrival]").evaluate((marker) => Promise.all(marker.getAnimations().map((a) => a.finished)));
    assert.equal(await page.locator("[data-result-arrival]").evaluate((marker) => getComputedStyle(marker).opacity), "0");
    releaseMetadata();
    await section.getByText("30", { exact: true }).waitFor();
    assert.equal((await arrivals(page)).length, 1);

    await page.setViewportSize({ width: 720, height: 900 });
    await section.getByRole("button", { name: "下一页", exact: true }).click();
    await section.getByText("FIX11", { exact: true }).waitFor();
    const table = await section.getByText("FIX11", { exact: true }).evaluateHandle((row) => row.closest(".overflow-x-auto"));
    const scrollLeft = await table.evaluate((node) => {
      node.scrollLeft = 80;
      return node.scrollLeft;
    });
    assert.ok(scrollLeft > 0);
    await run.click();
    await waitForArrivals(page, 2);
    assert.equal(await section.getByText("FIX11", { exact: true }).evaluate((row, previous) => row.closest(".overflow-x-auto") === previous, table), true);
    assert.equal(await table.evaluate((node) => node.scrollLeft), scrollLeft);

    await page.getByRole("textbox", { name: "输入要排除的股票代码" }).fill("FIX12");
    await page.getByRole("button", { name: "排除", exact: true }).click();
    await page.getByText("参数已修改，等待重新选股").waitFor();
    assert.deepEqual(requests, [screenEndpoint, screenEndpoint]);
    assert.equal((await arrivals(page)).length, 2);

    fail(screenEndpoint);
    await run.click();
    await page.getByRole("alert").filter({ hasText: "Fixture failure" }).waitFor();
    assert.equal((await arrivals(page)).length, 2);

    const reduced = await fixture(browser, "screener", { reducedMotion: "reduce" });
    await reduced.page.getByRole("button", { name: "运行 Screener", exact: true }).click();
    await reduced.page.getByText("选股结果", { exact: true }).waitFor();
    assert.equal(await reduced.page.locator("[data-result-arrival]").evaluate((marker) => getComputedStyle(marker).display), "none");
    assert.deepEqual(await arrivals(reduced.page), []);
    await reduced.page.close();
    await page.close();
  });

  await t.test("backtest handoff and history are quiet; manual rerun and successful retry arrive", async () => {
    const { page, requests, fail, hold } = await fixture(browser, "backtest");
    const run = page.getByRole("button", { name: "运行回测", exact: true });
    const refill = page.getByRole("button", { name: "用此运行回填表单" });
    await refill.first().waitFor();
    assert.deepEqual(requests, [backtestEndpoint]);
    assert.deepEqual(await arrivals(page), []);
    await page.locator("#backtest-expression").fill("rank(volume)");
    await page.getByText(/参数已修改，下方仍为上次运行结果/).waitFor();
    await refill.first().click();
    assert.equal(await page.locator("#backtest-expression").inputValue(), factor.expression);
    assert.deepEqual(requests, [backtestEndpoint]);
    assert.deepEqual(await arrivals(page), []);

    const release = hold(backtestEndpoint);
    await run.click();
    await page.getByText(/回测中…（耗时随股票池/).waitFor();
    assert.deepEqual(await arrivals(page), []);
    release();
    await waitForArrivals(page, 1);
    await refill.first().click();
    assert.deepEqual(requests, [backtestEndpoint, backtestEndpoint]);
    assert.equal((await arrivals(page)).length, 1);

    fail(backtestEndpoint);
    await run.click();
    const retry = page.getByRole("button", { name: "重新运行", exact: true });
    await retry.waitFor();
    assert.equal((await arrivals(page)).length, 1);
    fail(null);
    await retry.click();
    await waitForArrivals(page, 2);
    await page.close();
  });

  await t.test("report waits for all evidence, preserves the chart, and marks only the completed slot", async () => {
    const { page, requests, fail, hold } = await fixture(browser, "report");
    const verdict = page.getByRole("region", { name: "本次报告结论" });
    await verdict.waitFor();
    assert.equal(requests.length, 4);
    assert.deepEqual(await arrivals(page), []);

    const build = page.getByRole("button", { name: "生成报告", exact: true });
    const library = page.getByRole("button", { name: "从示例 / 因子库载入" });
    await library.click();
    await page.getByRole("dialog").waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    assert.equal(await library.evaluate((button) => button === document.activeElement), true);
    await library.click();
    await page.getByRole("button", { name: /Earnings Yield/ }).first().click();
    assert.equal(requests.length, 4);
    assert.deepEqual(await arrivals(page), []);

    const equity = page.locator(".report-tearsheet").first().locator(".recharts-wrapper").first();
    const chart = await equity.elementHandle();
    const release = hold(icEndpoint);
    await build.click();
    await page.getByText(/正在生成 .* 的报告/).waitFor();
    await page.waitForFunction(() => performance.getEntriesByType("resource")
      .filter((entry) => entry.name.endsWith("/api/v1/signal/today")).length === 2);
    await page.waitForFunction(() => document.querySelectorAll('[data-state="received"][data-evidence-key]').length === 3);
    assert.equal(await page.locator('[data-evidence-key="ic"]').getAttribute("data-state"), "running");
    assert.deepEqual(await arrivals(page), []);
    release();
    await waitForArrivals(page, 1);
    assert.deepEqual((await arrivals(page)).map(({ title }) => title), ["本次结论"]);
    assert.equal(await verdict.getByText("+1.43", { exact: true }).isVisible(), true);
    assert.equal(await equity.evaluate((node, previous) => node === previous, chart), true);

    await build.click();
    await waitForArrivals(page, 2);
    fail(icEndpoint);
    await build.click();
    await page.getByRole("alert").filter({ hasText: "Fixture failure" }).waitFor();
    assert.equal(await page.locator('[data-evidence-key="ic"]').getAttribute("data-state"), "failed");
    assert.equal(await page.locator('[data-state="received"][data-evidence-key]').count(), 3);
    assert.equal((await arrivals(page)).length, 2);
    fail(null);

    await page.getByRole("button", { name: /因子对比/ }).click();
    await page.getByRole("button", { name: "选择因子…" }).click();
    await page.getByRole("option", { name: /Volume Z-Score/ }).first().click();
    await page.getByRole("button", { name: "生成对比", exact: true }).click();
    await waitForArrivals(page, 3);
    assert.deepEqual((await arrivals(page)).map(({ title }) => title), ["本次结论", "本次结论", "当前对比："]);
    assert.equal(await equity.evaluate((node, previous) => node === previous, chart), true);
    await page.close();
  });
});
