// Run against a local build with version polling enabled (VERCEL=1 at build time).
// Set PLAYWRIGHT_MODULE if Playwright is installed outside this project.
// WORKSTATION_ORIGIN defaults to http://127.0.0.1:3196.
// WORKSTATION_STORAGE_STATE optionally points to the local test session.
const assert = require("node:assert/strict");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");

const origin = new URL(process.env.WORKSTATION_ORIGIN || "http://127.0.0.1:3196");
assert.ok(
  ["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname) && origin.protocol === "http:",
  "Use a loopback HTTP build for this check.",
);

async function withPage(browser, options, verify) {
  const { width, height, font = 16, locale = "en", version = false, blockGuide } = options;
  const context = await browser.newContext({
    viewport: { width, height },
    isMobile: width < 768,
    hasTouch: width < 768,
    colorScheme: "light",
    reducedMotion: "reduce",
    serviceWorkers: "block",
    storageState: process.env.WORKSTATION_STORAGE_STATE || undefined,
  });

  try {
    await context.addCookies([{ name: "locale", value: locale, url: origin.origin }]);
    await context.addInitScript((language) => {
      localStorage.setItem("alphacore-locale", language);
      localStorage.setItem("alphacore-theme", "light");
    }, locale);
    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin.origin || !["GET", "HEAD"].includes(request.method())) {
        return route.abort();
      }
      if (version && url.pathname === "/api/fe/version") {
        return route.fulfill({ json: { version: "workstation-ui-regression-new-version" } });
      }
      if (blockGuide && url.pathname === "/guide" && request.headers().rsc) {
        await blockGuide.promise;
      }
      return route.continue();
    });

    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const cdp = await context.newCDPSession(page);
    await cdp.send("Page.setFontSizes", { fontSizes: { standard: font, fixed: font } });
    await verify(page);
  } finally {
    blockGuide?.release();
    await context.close();
  }
}

async function open(page, path) {
  await page.goto(new URL(path, origin).href, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
}

async function checkHitTarget(locator, name) {
  await locator.waitFor();
  const result = await locator.evaluate((element) => {
    const { left, top, right, bottom, width, height } = element.getBoundingClientRect();
    const viewport = window.visualViewport;
    return {
      contained: left >= 0 && top >= 0 && right <= viewport.width && bottom <= viewport.height,
      hit: element.contains(document.elementFromPoint(left + width / 2, top + height / 2)),
    };
  });
  assert.deepEqual(result, { contained: true, hit: true }, `${name} is visible and can be tapped`);
}

async function checkHeader(page) {
  await open(page, "/paper");
  await checkHitTarget(page.getByRole("button", { name: "Refresh account", exact: true }), "Refresh account");
  const paperTabs = page.getByRole("tablist", { name: "Paper account", exact: true });
  const paperBoxes = await paperTabs.evaluate((tabs) => ({
    header: tabs.previousElementSibling.getBoundingClientRect().bottom,
    tabs: tabs.getBoundingClientRect().top,
  }));
  assert.ok(paperBoxes.tabs >= paperBoxes.header, "Account tabs start below the header");
  const accountBar = await paperTabs.elementHandle();
  await paperTabs.getByRole("tab").first().press("End");
  await page.waitForURL(url => url.searchParams.get("account") === "bot");
  await page.waitForFunction(bar => bar.isConnected &&
    bar.querySelector('[aria-selected="true"]') === document.activeElement, accountBar);
  await paperTabs.getByRole("tab").last().press("Home");
  await page.waitForURL(url => url.searchParams.get("account") === "human");
  assert.ok(await accountBar.evaluate(bar => bar.isConnected &&
    bar.querySelector('[aria-selected="true"]') === document.activeElement),
  "Switching back preserves the account bar and keyboard focus");
  await accountBar.dispose();

  await open(page, "/data");
  const status = page.getByText("Research panel through", { exact: true });
  await status.waitFor();
  assert.ok(await status.evaluate((label) => {
    const header = label.closest("header");
    const statusValue = label.nextElementSibling;
    return statusValue.getBoundingClientRect().bottom <= header.getBoundingClientRect().bottom
      && header.getBoundingClientRect().bottom <= header.nextElementSibling.getBoundingClientRect().top;
  }), "The date stays in the header above the next strip");
}

async function checkLargeText(page, font, locale) {
  await open(page, "/picks");
  const notice = page.getByRole("status").filter({ hasText: /New version available|新版本已发布/ });
  await notice.waitFor();
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize), `${font}px`);
  const input = page.getByRole("textbox", { name: /Search.*NVDA|搜索股票代码/ });
  await input.fill("NVDA");
  const versionNotice = page.locator(".tm-notice").filter({ has: notice });
  const refresh = versionNotice.getByRole("button", { name: locale === "en" ? "Refresh now" : "立即刷新", exact: true });
  const defer = versionNotice.getByRole("button", { name: locale === "en" ? "Later" : "稍后", exact: true });
  await checkHitTarget(refresh, "Refresh now");
  await checkHitTarget(defer, "Defer update");
  await defer.tap();
  await notice.waitFor({ state: "hidden" });
  assert.equal(await input.inputValue(), "NVDA", "Deferring an update preserves the current search");

  const trigger = page.getByRole("button", { name: /^(Navigation|导航菜单)/ });
  const dialog = page.getByRole("dialog");
  await trigger.tap();
  await dialog.waitFor();
  const metrics = await dialog.getByRole("navigation").evaluate((menu) => ({
    columns: getComputedStyle(menu).gridTemplateColumns.split(" ").length,
    overflow: menu.scrollWidth > menu.clientWidth,
    clipped: [...menu.querySelectorAll("a > span:first-child > span")].filter(
      (label) => label.scrollWidth > label.clientWidth || label.scrollHeight > label.clientHeight,
    ).length,
    animations: menu.closest("[data-tm-layer]").getAnimations({ subtree: true }).length,
  }));
  assert.deepEqual(metrics, { columns: 1, overflow: false, clipped: 0, animations: 0 });
  assert.equal(await dialog.getByRole("link").count(), 15);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.ok(await trigger.evaluate((element) => element === document.activeElement), "Escape returns focus to navigation");
}

async function checkNavigation(page, guide) {
  await open(page, "/data");
  await page.getByText("Research panel through", { exact: true }).waitFor();
  const trigger = page.getByRole("button", { name: /^Navigation/ });
  const dialog = page.getByRole("dialog");
  await trigger.tap();
  const destination = dialog.getByRole("link", { name: /Guide/ });
  await destination.tap();
  await destination.getByRole("status").filter({ hasText: "Opening…" }).waitFor();
  assert.equal(new URL(page.url()).pathname, "/data");
  assert.equal(await dialog.getByRole("link", { name: /Data/ }).getAttribute("aria-current"), "page");

  guide.release();
  await page.waitForURL("**/guide");
  await dialog.waitFor({ state: "hidden" });
  assert.match(await trigger.innerText(), /Guide/);

  await trigger.tap();
  await dialog.getByRole("link", { name: /Guide/ }).tap();
  await dialog.waitFor({ state: "hidden" });
}

async function checkDelayedSession(page) {
  let release;
  const waiting = new Promise((resolve) => { release = resolve; });
  await page.route("**/api/auth/session", async (route) => {
    await waiting;
    await route.continue();
  });
  try {
    await open(page, "/picks");
    const input = page.getByRole("textbox", { name: /Search.*NVDA/ });
    const filtered = page.waitForResponse((r) =>
      new URL(r.url()).pathname === "/api/picks/lean" && r.url().includes("NVDA"));
    await input.fill("NVDA");
    await filtered;
    const session = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/auth/session");
    release();
    await session;
    assert.equal(await input.inputValue(), "NVDA", "Session resolution preserves an active search");
  } finally {
    release();
  }
}

async function main() {
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    await withPage(browser, { width: 390, height: 844 }, checkDelayedSession);
    console.log("PASS search started before session resolution");
    for (const [width, height] of [[320, 568], [390, 844], [1440, 900]]) {
      await withPage(browser, { width, height }, async (page) => {
        await checkHeader(page);
        if (width === 1440) {
          await page.locator("aside[data-sidebar]:visible").waitFor();
          assert.equal(await page.getByRole("button", { name: /^Navigation/ }).count(), 0);
        }
      });
      console.log(`PASS header and action at ${width}×${height}`);
    }
    for (const [font, locale] of [[24, "en"], [32, "en"], [32, "zh"]]) {
      await withPage(browser, { width: 320, height: 568, font, locale, version: true },
        (page) => checkLargeText(page, font, locale));
      console.log(`PASS large text, update and navigation at 320px, ${font}px, ${locale}`);
    }
    const guide = {};
    guide.promise = new Promise((resolve) => { guide.release = resolve; });
    await withPage(browser, { width: 390, height: 844, blockGuide: guide },
      (page) => checkNavigation(page, guide));
    console.log("PASS pending mobile route and drawer dismissal");
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
