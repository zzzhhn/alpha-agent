// Run against a local Next dev server; no real requests or accounts are used.
const assert = require("node:assert/strict");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");

const origin = new URL(process.env.WORKSTATION_ORIGIN || "http://127.0.0.1:3217");
assert.equal(origin.hostname, "127.0.0.1");
const user = "101";
const open = { status: "open", snooze_until: null, resolved_at: null, note: null, updated_at: null };
const stamp = "2026-12-07T05:00:00Z";
const token = (id, claim = {}) => `header.${Buffer.from(JSON.stringify({ kind: "window", ids: [id], ...claim })).toString("base64url")}.signature`;
const alert = (id, ticker, overrides = {}) => ({
  id, ticker, type: "rating_change", payload: null, dedup_bucket: id,
  created_at: stamp, first_seen_at: stamp, last_seen_at: stamp,
  occurrences: 1, member_ids: [id], group_id: `${ticker}-read`, group_token: token(id),
  severity: "warning", relevance: "recommendation", triage_score: 65, freshness_score: 90,
  confidence: "medium", confidence_score: 72, source_count: 2, stale: false,
  context: { in_position: false, in_recommendation: true }, state: open, ...overrides,
});
const alerts = [
  alert(1, "NVDA", { severity: "critical" }),
  alert(2, "AMD"),
  alert(3, "MSFT", { context: { in_position: true, in_recommendation: true } }),
  alert(4, "AAPL", { occurrences: 2, member_ids: [4, 6] }),
  alert(5, "META", { group_token: token(5, { exp: 1 }) }),
];

async function gesture(page, cdp, locator, dx, dy, end = "touchEnd") {
  await locator.scrollIntoViewIfNeeded();
  const { x, y, width, height } = await locator.boundingBox();
  const start = { x: x + width * .8, y: y + height * .5 };
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [start] });
  for (let step = 1; step <= 5; step++) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: start.x + dx * step / 5, y: start.y + dy * step / 5 }] });
  }
  await cdp.send("Input.dispatchTouchEvent", { type: end, touchPoints: [] });
}

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_EXECUTABLE });
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
    await context.addCookies([{ name: "locale", value: "en", url: origin.href }]);
    await context.addInitScript(() => localStorage.setItem("alphacore-locale", "en"));
    const writes = [];
    let mode = "error";
    let pending;
    let refreshed = false;
    let readCount = 0;
    await context.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin.origin) return route.abort();
      if (url.pathname === "/api/auth/session") return route.fulfill({ json: { user: { id: user, name: "Local fixture" }, expires: "2099-01-01T00:00:00.000Z" } });
      if (url.pathname === "/api/alerts/inbox") {
        readCount++;
        return route.fulfill({ json: {
          alerts: refreshed ? alerts.map(item => item.id === 2 ? { ...item, group_token: token(2, { reread: true }) } : item) : alerts,
          counts: { needs_action: 5, watch: 0, record: 0, resolved: 0 }, as_of: stamp, source_status: "fresh", next_offset: null,
        } });
      }
      if (url.pathname === "/api/alerts/state/group") {
        const body = route.request().postDataJSON();
        writes.push({ kind: "save", body, user: route.request().headers()["x-alpha-expected-user"] });
        if (mode === "error") return route.fulfill({ status: 500, json: { detail: "save rejected" } });
        if (mode === "conflict") {
          refreshed = true;
          return route.fulfill({ status: 422, json: { detail: "invalid group credential" } });
        }
        await new Promise(resolve => { pending = resolve; });
        return route.fulfill({ json: { updated: 1, state: { ...open, status: "snoozed", snooze_until: body.snooze_until }, undo_token: "test-receipt" } });
      }
      if (url.pathname === "/api/alerts/state/group/undo") {
        writes.push({ kind: "undo", body: route.request().postDataJSON(), user: route.request().headers()["x-alpha-expected-user"] });
        return route.fulfill({ json: { updated: 1, state: open, undo_token: null } });
      }
      if (url.pathname.startsWith("/api/")) return route.fulfill({ json: {}, status: 404 });
      return route.continue();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    const cdp = await context.newCDPSession(page);
    await page.goto(new URL("/alerts", origin).href, { waitUntil: "load", timeout: 60000 });
    const actions = page.getByRole("button", { name: "AMD quick actions" });
    const row = page.locator('[data-alert-row="2"]');
    const feedback = page.getByRole("group", { name: "Alert action feedback" });
    const snooze = page.getByRole("button", { name: "Snooze AMD for 4 hours" });
    try { await actions.waitFor(); } catch (error) {
      throw new Error(`Inbox reads: ${readCount}\n${await page.locator("main").innerText()}`, { cause: error });
    }
    assert.equal(await page.getByRole("button", { name: /quick actions/ }).count(), 1);

    await gesture(page, cdp, row, 0, -65);
    assert.equal(await actions.getAttribute("aria-expanded"), "false");
    await gesture(page, cdp, row, -100, 0, "touchCancel");
    assert.equal(await actions.getAttribute("aria-expanded"), "false");
    await gesture(page, cdp, row, -165, 0);
    await snooze.waitFor();
    assert.equal(writes.length, 0, "full swipe only reveals the action");
    assert.equal(await row.getAttribute("aria-pressed"), "false", "swipe does not select the inspector");
    await snooze.press("Escape");
    assert.equal(await actions.evaluate(button => document.activeElement === button), true);

    await actions.press("Enter");
    await page.keyboard.press("Tab");
    assert.equal(await snooze.evaluate(button => document.activeElement === button), true);
    await page.keyboard.press("Enter");
    await feedback.getByRole("alert").filter({ hasText: "save rejected" }).waitFor();
    assert.equal(await feedback.evaluate(el => el.closest(".alerts-inbox") !== null && document.activeElement === el), true);
    assert.equal(await row.isVisible(), true);
    assert.deepEqual(writes[0].body.group_token, token(2));

    mode = "conflict";
    await actions.click();
    await snooze.click();
    await feedback.getByRole("alert").filter({ hasText: "invalid group credential" }).waitFor();
    await page.waitForFunction(() => document.querySelector(".alerts-list-scroll").getAttribute("aria-busy") === "false");
    assert.ok(readCount >= 2);
    assert.equal(await row.isVisible(), true);
    assert.equal(await feedback.getByRole("button", { name: "Undo" }).count(), 0);

    mode = "success";
    await actions.click();
    await snooze.scrollIntoViewIfNeeded();
    const scroll = () => page.locator(".alerts-list-scroll").evaluate(el => el.scrollTop);
    const y = await scroll();
    await snooze.click();
    await feedback.getByText("Saving alert action…", { exact: true }).waitFor();
    assert.equal(await row.isVisible(), true, "do not remove before server confirmation");
    assert.equal(await scroll(), y);
    pending();
    await feedback.getByText("Snoozed AMD for 4 hours", { exact: true }).waitFor();
    await row.waitFor({ state: "detached" });
    assert.equal(writes[2].user, user);
    assert.equal(writes[2].body.group_token, token(2, { reread: true }));
    assert.equal(writes[2].body.status, "snoozed");
    assert.ok(Math.abs(Date.parse(writes[2].body.snooze_until) - Date.now() - 4 * 3600000) < 10000);
    await feedback.getByRole("button", { name: "Undo" }).press("Enter");
    await feedback.getByText("Undid action on AMD", { exact: true }).waitFor();
    await row.waitFor();
    assert.deepEqual(writes[3], { kind: "undo", user, body: { group_token: token(2, { reread: true }), undo_token: "test-receipt" } });
    assert.equal(await row.getAttribute("aria-pressed"), "false");
    assert.equal(await feedback.evaluate(el => document.activeElement === el), true);

    await page.setViewportSize({ width: 1440, height: 900 });
    await actions.waitFor({ state: "detached" });
    await page.getByRole("complementary", { name: "Alert details" }).getByRole("button", { name: "Snooze 4h" }).waitFor();
    console.log("Swipe Row: touch, scrolling, keyboard/focus, scope, save failure, credential refresh, server receipt and undo passed.");
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
