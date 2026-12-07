// Run against local Next dev with WORKSTATION_TEST_SECRET matching its dev-only NEXTAUTH_SECRET.
const assert = require("node:assert/strict");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");

const origin = new URL(process.env.WORKSTATION_ORIGIN || "http://127.0.0.1:3217");
assert.equal(origin.hostname, "127.0.0.1");
const text = "20 日成交量异常放大";
const history = [
  { id: "volume-1", timestamp: "2026-12-06T00:00:00Z", request: { text, universe: "SP500" }, result: { spec: { expression: "rank(volume)" } } },
  { id: "volume-2", timestamp: "2026-12-05T00:00:00Z", request: { text, universe: "SP500" }, result: { spec: { expression: "ts_zscore(volume, 20)" } } },
  { id: "momentum", timestamp: "2026-12-04T00:00:00Z", request: { text: "Momentum without the last month", universe: "SP500" }, result: { spec: { expression: "rank(close)" } } },
];

async function main() {
  const { encode } = await import("next-auth/jwt");
  const secret = process.env.WORKSTATION_TEST_SECRET;
  assert.ok(secret, "Provide the local test server's WORKSTATION_TEST_SECRET.");
  const cookie = "authjs.session-token";
  const jwt = await encode({ secret, salt: cookie, token: { sub: "101", name: "Local fixture" } });
  const browser = await chromium.launch({ executablePath: process.env.CHROME_EXECUTABLE });
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await context.addCookies([{ name: cookie, value: jwt, url: origin.href }, { name: "locale", value: "zh", url: origin.href }]);
    await context.addInitScript(entries => {
      localStorage.setItem("alphacore.hypothesis.history.v1", JSON.stringify(entries));
      localStorage.setItem("alphacore-locale", "zh");
    }, history);
    const writes = [];
    await context.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin.origin) return route.abort();
      if (route.request().method() === "POST") {
        writes.push(url.pathname);
        return route.fulfill({ json: { detail: "not sent to backend" }, status: 500 });
      }
      if (url.pathname.startsWith("/api/") && url.pathname !== "/api/auth/session") return route.fulfill({ json: {}, status: 404 });
      return route.continue();
    });

    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    const cdp = await context.newCDPSession(page);
    await page.goto(new URL("/alpha", origin).href, { waitUntil: "load", timeout: 60000 });
    const editor = page.getByRole("textbox", { name: "假设输入" });
    const options = page.getByRole("listbox", { name: "引用历史假设" });
    const trigger = page.getByRole("button", { name: "引用历史假设" });
    const fullHistory = page.getByRole("button", { name: "历史", exact: true });
    const savedVolume = page.locator("#alpha-input-history").getByText("rank(volume)", { exact: true });
    // Server HTML renders before the history control is hydrated.
    for (let attempts = 0; attempts < 3 && !await savedVolume.isVisible(); attempts++) {
      if (await fullHistory.getAttribute("aria-expanded") === "false") await fullHistory.click();
      if (!await savedVolume.isVisible()) await savedVolume.waitFor({ timeout: 2000 }).catch(() => {});
    }
    assert.equal(await savedVolume.isVisible(), true, await page.locator(".alpha-composer").innerText());
    await fullHistory.click();
    const setCaret = position => editor.evaluate((node, at) => node.setSelectionRange(at, at), position);
    const caret = () => editor.evaluate(node => node.selectionStart);
    const prefix = "只看大盘股 ";
    const suffix = "，行业中性。";

    await editor.fill(prefix + suffix);
    await setCaret(prefix.length);
    await page.keyboard.insertText("@成交量");
    try { await options.getByRole("option", { name: /rank\(volume\)/ }).waitFor(); } catch (error) {
      throw new Error(`Draft: ${await editor.inputValue()}, caret: ${await caret()}\n${await page.locator(".alpha-prompt-bar").innerText()}`, { cause: error });
    }
    assert.equal(await options.getByRole("option").count(), 2);
    await editor.press("ArrowDown");
    assert.equal(await options.getByRole("option", { selected: true }).getAttribute("id"), await editor.getAttribute("aria-activedescendant"));
    assert.match(await options.getByRole("option", { selected: true }).innerText(), /ts_zscore/);
    await editor.press("Enter");
    assert.equal(await editor.inputValue(), prefix + text + suffix);
    assert.equal(await caret(), prefix.length + text.length);
    assert.equal(await editor.evaluate(node => node === document.activeElement), true);
    await options.waitFor({ state: "hidden" });
    await editor.press("Enter");
    assert.equal(await editor.inputValue(), prefix + text + "\n" + suffix);

    await editor.fill(prefix + suffix);
    await setCaret(prefix.length);
    await page.keyboard.insertText("@");
    await cdp.send("Input.imeSetComposition", { text: "chengjiao", selectionStart: 9, selectionEnd: 9 });
    await options.waitFor({ state: "hidden" });
    await editor.dispatchEvent("keydown", { key: "Enter", keyCode: 229, isComposing: true });
    assert.match(await editor.inputValue(), /@chengjiao/);
    await cdp.send("Input.insertText", { text: "成交量" });
    await options.getByRole("option").first().waitFor();
    await editor.press("Escape");
    await options.waitFor({ state: "hidden" });
    assert.equal(await editor.inputValue(), prefix + "@成交量" + suffix);

    await editor.fill("draft tail");
    await editor.evaluate(node => node.setSelectionRange(0, 5));
    await trigger.tap();
    await options.getByRole("option", { name: /Momentum/ }).tap();
    assert.equal(await editor.inputValue(), "draft Momentum without the last month tail");
    assert.equal(await caret(), "draft Momentum without the last month".length);

    await editor.fill("@missing");
    await page.getByText("没有匹配的历史假设", { exact: true }).waitFor();
    await editor.press("Enter");
    assert.equal(await editor.inputValue(), "@missing\n");
    assert.deepEqual(writes, [], "history search, choosing and Enter never submit the model");
    await fullHistory.click();
    await page.locator("#alpha-input-history").getByRole("button", { name: /Momentum/ }).click();
    assert.equal(await editor.inputValue(), history[2].request.text, "the old History button still loads the full draft");
    assert.equal(await page.getByRole("button", { name: /翻译.*回测/ }).isEnabled(), true);
    console.log("Prompt Bar: caret splice, duplicate options, keyboard, composition, touch, full load and no model request passed.");
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
