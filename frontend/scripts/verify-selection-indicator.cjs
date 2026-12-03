// Run from frontend. PLAYWRIGHT_MODULE may point to an existing external installation.
const assert = require("node:assert/strict");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");

async function verify(page, markup) {
  await page.route("**/selection-fixture", route => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><div id="root">${markup}</div>`,
  }));
  const tabs = page.getByRole("tablist");
  const radios = page.getByRole("radiogroup");
  const indicator = group => group.locator("[data-selection-indicator]");
  async function aligned(group, target) {
    await page.waitForFunction(([layer, item]) => {
      const a = layer.getBoundingClientRect(), b = item.getBoundingClientRect();
      return ["x", "y", "width", "height"].every(k => Math.abs(a[k] - b[k]) < 0.1);
    }, [await indicator(group).elementHandle(), await target.elementHandle()]);
  }

  await page.goto("/selection-fixture");
  const first = tabs.getByRole("tab").first(), last = tabs.getByRole("tab").last();
  await page.evaluate(async () => {
    window.fixture = await import("/scripts/fixtures/selection-indicator.tsx");
  });
  assert.equal(await indicator(tabs).isVisible(), false);
  const serverPaint = await last.evaluate(el => getComputedStyle(el).backgroundImage);
  assert.ok(serverPaint.includes("linear-gradient"));
  await page.evaluate(() => window.fixture.hydrateFixture());
  await aligned(tabs, last);
  assert.equal(await indicator(tabs).evaluate(el => getComputedStyle(el).backgroundImage), serverPaint);
  assert.equal(await last.evaluate(el => getComputedStyle(el).backgroundImage), "none");
  assert.equal(await indicator(tabs).evaluate(el => el.hasAttribute("data-moving")), false);
  const original = await indicator(tabs).elementHandle();

  // Freeze a real CSS transition halfway. Reverse it and check the painted start rectangle.
  await tabs.evaluate(el => el.style.setProperty("--tm-motion-travel", "1000ms"));
  await last.press("Home");
  assert.equal(await first.getAttribute("aria-selected"), "true");
  assert.ok(await first.evaluate(el => el === document.activeElement));
  const halfway = await original.evaluate(el => {
    const transitions = el.getAnimations();
    for (const animation of transitions) {
      animation.pause();
      animation.currentTime = 500;
    }
    return el.getBoundingClientRect().toJSON();
  });
  const start = await first.boundingBox(), end = await last.boundingBox();
  assert.ok(halfway.x > start.x && halfway.x < end.x);
  assert.ok(halfway.width > start.width && halfway.width < end.width);
  const reversal = await last.evaluate(el => {
    el.click();
    return new Promise(resolve => queueMicrotask(() =>
      resolve(el.parentNode.querySelector("[data-selection-indicator]").getBoundingClientRect().toJSON())));
  });
  assert.ok(Math.abs(reversal.x - halfway.x) < 1 && Math.abs(reversal.width - halfway.width) < 1);
  await aligned(tabs, last);
  assert.ok(await indicator(tabs).evaluate((el, old) => el === old, original));

  // A clipped, bordered and padded scroller must carry the layer with the item.
  await tabs.evaluate(el => { el.style.cssText = "width:140px;padding:7px;border:2px solid;gap:3.5px"; el.scrollLeft = 83; });
  await aligned(tabs, last);
  assert.ok(await tabs.evaluate(el => el.scrollLeft > 0));
  await first.evaluate(el => { el.style.width = "90.5px"; });
  await aligned(tabs, last);
  await tabs.evaluate(el => { el.scrollLeft = 27; });
  await aligned(tabs, last);

  const bottom = radios.getByRole("radio").last();
  await radios.getByRole("radio").first().press("ArrowDown");
  assert.ok(await bottom.evaluate(el => el === document.activeElement && el.getAttribute("aria-checked") === "true"));
  assert.ok(await indicator(radios).evaluate(el => el.getAnimations().some(a => a.transitionProperty === "transform")));
  await aligned(radios, bottom);

  // Switch the preference during travel and require immediate alignment.
  await bottom.press("Home");
  await page.emulateMedia({ reducedMotion: "reduce" });
  assert.equal(await indicator(radios).evaluate(el => el.getAnimations().length), 0);
  await aligned(radios, radios.getByRole("radio").first());
  await last.press("ArrowRight");
  assert.equal(await first.getAttribute("aria-controls"), "accounts-panel-one");
  assert.equal(await indicator(tabs).evaluate(el => el.getAnimations().length), 0);
  await aligned(tabs, first);

  // Without ResizeObserver, selection commits and viewport resizes still repair geometry.
  await page.addInitScript(() => { window.ResizeObserver = undefined; });
  await page.reload();
  await page.evaluate(async () => (await import("/scripts/fixtures/selection-indicator.tsx")).hydrateFixture());
  await aligned(tabs, last);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await first.click();
  assert.equal(await indicator(tabs).evaluate(el => getComputedStyle(el).transitionDuration), "0.26s");
  await aligned(tabs, first);
  await page.addStyleTag({ content: '[role="tablist"] { padding-left: 5vw; }' });
  await page.setViewportSize({ width: 800, height: 600 });
  await aligned(tabs, first);
  assert.equal(await indicator(tabs).evaluate(el => el.hasAttribute("data-moving") || el.getAnimations().length > 0), false);
}

(async () => {
  const { createServer } = await import("vite");
  const server = await createServer({
    configFile: false,
    oxc: { jsx: { runtime: "automatic" } },
    server: { host: "127.0.0.1", port: 0, hmr: false },
    optimizeDeps: { include: ["react", "react-dom/client", "react/jsx-runtime", "react/jsx-dev-runtime", "clsx"] },
  });
  await server.listen();
  let browser;
  try {
    browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
    const page = await browser.newPage({ baseURL: server.resolvedUrls.local[0], reducedMotion: "no-preference" });
    page.on("pageerror", error => console.error(error));
    const { Fixture } = await server.ssrLoadModule("/scripts/fixtures/selection-indicator.tsx");
    const markup = require("react-dom/server").renderToString(require("react").createElement(Fixture));
    await verify(page, markup);
    console.log("Selection indicator browser checks passed.");
  } finally {
    await browser?.close();
    await server.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
