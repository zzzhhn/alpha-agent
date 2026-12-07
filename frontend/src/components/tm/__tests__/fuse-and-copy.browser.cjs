// Run from frontend. Set PLAYWRIGHT_MODULE to an existing Playwright installation if needed.
const assert = require("node:assert/strict");
const { resolve } = require("node:path");
const { chromium, webkit } = require(process.env.PLAYWRIGHT_MODULE || "playwright");

const watchlistKey = "alpha-agent:watchlist";
const tickers = ["NVDA", "AAPL", "MSFT", "GOOG", "AMZN", "AMD", "META", "JPM", "SPY", "QQQ"];

async function mount(page, origin, path, locale = "en") {
  await page.clock.install();
  await page.route(`${origin}${path}`, route => route.fulfill({
    contentType: "text/html",
    body: '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div></body></html>',
  }));
  await page.goto(`${origin}${path}`);
  await page.evaluate(async (language) => {
    window.process = { env: { NODE_ENV: "development" } };
    const fixture = await import("/src/components/tm/__tests__/fuse-and-copy.fixture.tsx");
    fixture.mount(language);
  }, locale);
}

async function background(page, hidden) {
  await page.evaluate((value) => {
    Object.defineProperty(document, "hidden", { configurable: true, value });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
}

async function verifyWatchlist(page, origin) {
  const posts = [];
  await page.route("**/api/watchlist", async route => {
    assert.equal(route.request().method(), "POST");
    posts.push(route.request().postDataJSON().tickers);
    await route.fulfill({ json: { tickers: posts.at(-1) } });
  });
  await page.addInitScript(({ key, tickers }) => localStorage.setItem(key, JSON.stringify(tickers)), { key: watchlistKey, tickers });
  await mount(page, origin, "/settings");
  const button = (name) => page.getByRole("button", { name, exact: true });
  const remove = ticker => button(`Remove ${ticker}`);
  const undo = ticker => button(`Undo removal of ${ticker}`);
  const draft = page.getByRole("textbox", { name: "Ticker symbol" });
  const stored = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)), watchlistKey);
  const away = () => page.mouse.move(0, 400);
  const advance = ms => page.clock.runFor(ms);
  const focused = locator => locator.evaluate(el => el === document.activeElement);

  await remove("AAPL").press("Enter");
  await undo("AAPL").waitFor();
  await advance(5300);
  assert.ok(await focused(undo("AAPL")));
  assert.equal(posts.length, 0);
  await undo("AAPL").press("Escape");
  assert.ok(await focused(remove("AAPL")));
  assert.deepEqual(await stored(), tickers);
  assert.deepEqual(await page.getByRole("listitem").locator("div > span").allTextContents(), tickers.slice(0, 8));

  await remove("AAPL").click();
  await undo("AAPL").hover();
  await advance(5300);
  assert.equal(posts.length, 0);
  await away();
  await advance(1750);
  await background(page, true);
  await advance(5300);
  assert.deepEqual(await stored(), tickers);
  await background(page, false);
  await advance(2800);
  assert.deepEqual(await stored(), tickers);
  await advance(700);
  await remove("AAPL").waitFor({ state: "hidden" });
  const afterAapl = tickers.filter(t => t !== "AAPL");
  assert.deepEqual(await stored(), afterAapl);

  await page.evaluate(key => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name, value) {
      if (name === key) {
        Storage.prototype.setItem = write;
        throw new DOMException("Write denied", "QuotaExceededError");
      }
      write.call(this, name, value);
    };
  }, watchlistKey);
  await button("Next page").click();
  await remove("QQQ").click();
  await button("Previous page").click();
  await advance(5300);
  const qqqError = page.getByRole("alert").filter({ hasText: "Could not save the removal of QQQ" });
  assert.match(await qqqError.innerText(), /On page 2/);
  assert.deepEqual(await stored(), afterAapl);
  assert.equal(posts.length, 1);

  await remove("MSFT").click();
  await button("Next page").click();
  await remove("QQQ").click();
  await button("Previous page").click();
  await button("Next page").click();
  await button("Previous page").click();
  await away();
  await advance(5400);
  await page.waitForFunction(() => !localStorage.getItem("alpha-agent:watchlist").includes("QQQ"));
  const afterBoth = afterAapl.filter(t => t !== "MSFT" && t !== "QQQ");
  assert.deepEqual(await stored(), afterBoth);
  assert.deepEqual(posts, [afterAapl, afterAapl.filter(t => t !== "MSFT"), afterBoth]);
  assert.equal(await page.getByRole("navigation", { name: "Watchlist pagination" }).count(), 0);

  await remove("AMZN").click();
  await away();
  await advance(5300);
  await undo("AMZN").waitFor({ state: "hidden" });
  assert.equal((await stored()).includes("AMZN"), false);
  assert.equal(posts.length, 4);

  await remove("SPY").click();
  await draft.fill("SPY");
  await draft.press("Enter");
  await remove("SPY").waitFor();
  await remove("GOOG").click();
  await button("Leave surface").click();
  await advance(5600);
  await button("Return to surface").click();
  await remove("GOOG").waitFor();
  await remove("AMD").click();
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
  await advance(5600);
  await remove("AMD").waitFor();
  assert.equal(posts.length, 4);
}

async function simulateClipboard(page) {
  await page.evaluate(() => {
    window.copyCalls = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      writeText: text => new Promise((resolve, reject) => window.copyCalls.push({ text, resolve, reject })),
    } });
  });
}

const finishCopy = (page, index, success) => page.evaluate(({ index, success }) => {
  const call = window.copyCalls[index];
  if (success) call.resolve();
  else call.reject(new DOMException("Clipboard blocked", "NotAllowedError"));
  return call.text;
}, { index, success });

async function verifyEvolution(page, origin, nativeClipboard) {
  await mount(page, origin, "/evolution");
  const history = page.getByRole("button", { name: /decided proposals loaded/ });
  const copies = page.getByRole("button", { name: "Copy expression" });
  const success = page.getByRole("region", { name: "Expression copied" });
  const failure = page.getByRole("region", { name: "Could not copy expression" });
  const close = page.getByRole("button", { name: "Dismiss copy receipt" });
  const manual = failure.getByRole("textbox", { name: "Expression for manual copy" });
  await history.click();

  if (nativeClipboard) {
    await copies.first().click();
    await success.getByText("rank(close)").waitFor();
    await success.getByText(/Expression copied · Proposal #\d+/).waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "rank(close)");
    await close.click();

    const cdp = await page.context().newCDPSession(page);
    const { targetInfo: { browserContextId } } = await cdp.send("Target.getTargetInfo");
    const permission = { name: "clipboard-write", allowWithoutSanitization: false };
    await cdp.send("Browser.setPermission", { permission, setting: "denied", origin, browserContextId });
    await copies.nth(1).click();
    await manual.waitFor();
    assert.equal(await manual.inputValue(), "rank(volume)");
    await cdp.send("Browser.setPermission", { permission, setting: "granted", origin, browserContextId });
    await failure.getByRole("button", { name: "Retry copy" }).click();
    await success.getByText("rank(volume)").waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "rank(volume)");
    await close.click();
  }

  await simulateClipboard(page);
  await copies.first().click();
  await copies.nth(1).click();
  assert.equal(await finishCopy(page, 1, true), "rank(volume)");
  assert.equal(await finishCopy(page, 0, false), "rank(close)");
  await success.getByText("rank(volume)").waitFor();
  await success.hover();
  await page.clock.runFor(4250);
  assert.equal(await success.count(), 1);
  await close.focus();
  await page.mouse.move(0, 400);
  await page.clock.runFor(4250);
  assert.equal(await success.count(), 1);
  await close.press("Escape");
  assert.ok(await copies.nth(1).evaluate(el => document.activeElement === el));

  await copies.nth(2).press("Enter");
  assert.equal(await finishCopy(page, 2, false), "ts_mean(close, 5)");
  await manual.waitFor();
  assert.ok(await manual.evaluate(el => document.activeElement === el));
  await page.clock.runFor(6000);
  assert.equal(await manual.inputValue(), "ts_mean(close, 5)");
  await failure.getByRole("button", { name: "Select original" }).click();
  assert.deepEqual(await manual.evaluate(el => [el.selectionStart, el.selectionEnd]), [0, "ts_mean(close, 5)".length]);
  await failure.getByRole("button", { name: "Retry copy" }).click();
  assert.equal(await finishCopy(page, 3, false), "ts_mean(close, 5)");
  await failure.getByRole("button", { name: "Retry copy" }).click();
  assert.equal(await finishCopy(page, 4, true), "ts_mean(close, 5)");
  await success.getByText("ts_mean(close, 5)").waitFor();
  await page.mouse.move(0, 400);
  await page.clock.runFor(4200);
  assert.equal(await success.count(), 0);

  await copies.first().click();
  await history.click();
  await finishCopy(page, 5, true);
  await history.click();
  assert.equal(await success.count(), 0);

  await copies.first().click();
  await finishCopy(page, 6, false);
  await failure.getByRole("button", { name: "Retry copy" }).click();
  await close.click();
  await finishCopy(page, 7, true);
  assert.equal(await success.count(), 0);
}

async function verifyBrainTouch(page, origin) {
  await page.route("**/api/brain/runs/*/candidates?*", route => {
    const run = Number(new URL(route.request().url()).pathname.split("/")[4]);
    return route.fulfill({ json: { run_id: run, candidates: [{ id: 1, run_id: run, ordinal: 0,
      expression: `rank(${run === 1 ? "vwap" : "returns"})`, settings: {}, selected: true, stage: "screen", status: "selected" }], total: 1, limit: 100, offset: 0 } });
  });
  await mount(page, origin, "/brain", "zh");
  const copy = page.getByRole("button", { name: "复制表达式" });
  const success = page.getByRole("region", { name: "已复制表达式" });
  const failure = page.getByRole("region", { name: "无法复制表达式" });
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined }));
  await copy.tap();
  const manual = failure.getByRole("textbox", { name: "手动复制的表达式" });
  await manual.waitFor();
  assert.equal(await manual.inputValue(), "rank(vwap)");
  await failure.getByRole("button", { name: "选中原文" }).tap();
  assert.equal(await manual.evaluate(el => el.selectionEnd), "rank(vwap)".length);
  await page.getByRole("button", { name: "关闭复制回执" }).tap();

  await simulateClipboard(page);
  await copy.tap();
  await finishCopy(page, 0, true);
  await success.getByText("rank(vwap)").waitFor();
  const box = await success.boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 320 && box.y + box.height <= 740, JSON.stringify(box));
  const cdp = await page.context().newCDPSession(page);
  const x = Math.round(box.x + 30);
  const y = Math.round(box.y + 14);
  async function swipe(dx, dy) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + dx, y: y + dy }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }
  await swipe(80, 12);
  assert.equal(await success.count(), 1);
  await swipe(2, 54);
  await success.waitFor({ state: "hidden" });

  await copy.tap();
  await page.getByRole("button", { name: "Switch run" }).tap();
  await finishCopy(page, 1, true);
  await page.getByText("rank(returns)", { exact: true }).waitFor();
  assert.equal(await success.count(), 0);
}

(async () => {
  const { createServer } = await import("vite");
  const server = await createServer({
    configFile: false,
    define: { "process.env": {} },
    oxc: { jsx: { runtime: "automatic" } },
    resolve: { alias: { "@": resolve("src") } },
    optimizeDeps: { include: ["react", "react-dom", "react-dom/client", "react/jsx-dev-runtime", "clsx", "lucide-react", "next/link", "next/navigation", "next-auth/react", "next/dist/shared/lib/app-router-context.shared-runtime"] },
    server: { host: "127.0.0.1", port: 0, hmr: false },
  });
  await server.listen();
  const origin = new URL(server.resolvedUrls.local[0]).origin;
  try {
    for (const engine of [chromium, webkit]) {
      const executablePath = engine === chromium ? process.env.CHROME_PATH : process.env.WEBKIT_PATH;
      const browser = await engine.launch({ executablePath });
      try {
        const scenarios = [
          ["Fuse Button", {}, page => verifyWatchlist(page, origin)],
          ["Swipe Toast", engine === chromium ? { permissions: ["clipboard-read", "clipboard-write"] } : {}, page => verifyEvolution(page, origin, engine === chromium)],
        ];
        if (engine === chromium) scenarios.push(["BRAIN touch", { viewport: { width: 320, height: 740 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" }, page => verifyBrainTouch(page, origin)]);
        for (const [name, options, run] of scenarios) {
          const page = await browser.newPage(options);
          page.setDefaultTimeout(7000);
          const errors = [];
          page.on("pageerror", error => errors.push(error));
          await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
          try {
            await run(page);
            assert.deepEqual(errors, []);
            console.log(`${engine.name()} ${name}: PASS`);
          } catch (error) {
            throw new Error(`${engine.name()} ${name}: ${error.message}\n${errors.map(String).join("\n")}`, { cause: error });
          } finally {
            await page.context().close();
          }
        }
      } finally {
        await browser.close();
      }
    }
  } finally {
    await server.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
