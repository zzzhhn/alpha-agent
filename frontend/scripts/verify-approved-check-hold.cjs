// Run from frontend. PLAYWRIGHT_MODULE may point to an existing external installation.
const assert = require("node:assert/strict");
const { chromium, webkit } = require(process.env.PLAYWRIGHT_MODULE || "playwright");

const zooKey = "alphacore.factor.zoo.v1";
const pause = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function mount(page, url, locale = "en") {
  page.setDefaultTimeout(5000);
  await page.route("**/approved-check-hold", route => route.fulfill({
    contentType: "text/html",
    body: '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div></body></html>',
  }));
  await page.goto(new URL("/approved-check-hold", url).href);
  await page.evaluate(async (language) => {
    const fixture = await import("/scripts/fixtures/approved-check-hold.tsx");
    fixture.mountFixture(language);
  }, locale);
}

async function verifyDesktop(page) {
  const schedule = page.getByRole("checkbox", { name: "Schedule" });
  const slot = page.getByRole("checkbox", { name: "Disabled slot" });
  const label = page.locator("label").filter({ has: schedule });
  const form = page.locator("#checkbox-fixture");
  const formState = () => form.evaluate(el => ({ data: [...new FormData(el)], valid: el.checkValidity() }));
  const motion = () => label.evaluate(el => el.getAnimations({ subtree: true }).map(a => a.transitionProperty));

  assert.deepEqual(await formState(), { data: [], valid: false });
  assert.ok(await slot.isDisabled());
  if (page.context().browser().browserType().name() === "webkit") {
    await schedule.focus();
  } else {
    await page.keyboard.press("Tab");
  }
  assert.ok(await schedule.evaluate(el => el === document.activeElement));
  assert.equal(await schedule.evaluate(el => getComputedStyle(el.nextElementSibling).outlineStyle), "solid");
  await page.keyboard.press("Space");
  const playing = await motion();
  assert.ok(playing.includes("transform") && playing.includes("stroke-dashoffset"), playing.join(", "));
  assert.deepEqual(await formState(), { data: [["schedule", "daily"]], valid: true });
  await label.click();
  assert.equal(await schedule.isChecked(), false);
  await page.getByText("Disabled slot", { exact: true }).click({ force: true });
  assert.ok(await slot.isChecked());

  const rowDelete = page.getByRole("button", { name: "Delete: Research draft", exact: true });
  const otherDelete = page.getByRole("button", { name: "Delete: Keep this factor", exact: true });
  const dialog = page.getByRole("dialog", { name: "Delete local factor" });
  const hold = dialog.getByRole("button", { name: "Hold to delete" });
  const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
  const attempts = async () => Number(await page.locator("#delete-attempts").textContent());
  const ids = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)).map(item => item.id), zooKey);
  const holding = hold.and(page.locator('[data-holding="true"]'));
  const down = async () => {
    await hold.evaluate(el => el.addEventListener("pointerdown", event => { window.lastPointer = event.pointerId; }, { once: true }));
    await hold.hover();
    await page.mouse.down();
    await holding.waitFor({ state: "attached" });
  };
  async function expectUntouched() {
    await pause(940);
    assert.equal(await attempts(), 0);
    assert.deepEqual(await ids(), ["draft", "other"]);
  }

  await rowDelete.click();
  await hold.click();
  await expectUntouched();
  await down();
  await page.mouse.move(0, 0);
  await page.mouse.up();
  await expectUntouched();
  await down();
  await hold.evaluate(el => el.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true, pointerId: window.lastPointer })));
  await holding.waitFor({ state: "detached" });
  await page.mouse.up();
  await expectUntouched();
  await hold.focus();
  await page.keyboard.press("Space");
  await expectUntouched();

  await page.keyboard.down("Enter");
  await page.keyboard.press("Escape");
  assert.ok(await dialog.isVisible(), "Escape first cancels the active hold");
  await page.keyboard.up("Enter");
  await expectUntouched();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.ok(await rowDelete.evaluate(el => el === document.activeElement));
  await rowDelete.click();
  await hold.focus();
  await page.keyboard.down("Space");
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await expectUntouched();
  await page.keyboard.up("Space");
  await down();
  await page.mouse.up();
  await cancel.click();
  await dialog.waitFor({ state: "hidden" });
  await expectUntouched();

  await rowDelete.click();
  await page.evaluate(key => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name, value) {
      if (name === key) {
        Storage.prototype.setItem = write;
        throw new DOMException("Simulated write failure", "QuotaExceededError");
      }
      write.call(this, name, value);
    };
  }, zooKey);
  await down();
  await pause(300);
  assert.equal(await attempts(), 0);
  if (page.context().browser().browserType().name() !== "webkit") {
    assert.ok(await hold.evaluate(el => el.getAnimations({ subtree: true }).some(a => a.transitionProperty === "transform")));
  }
  await dialog.getByRole("alert").getByText("Could not confirm", { exact: false }).waitFor();
  assert.deepEqual(await ids(), ["draft", "other"]);
  await pause(150);
  await page.mouse.up();
  assert.equal(await attempts(), 1);
  await hold.focus();
  await page.keyboard.down("Space");
  await dialog.waitFor({ state: "hidden" });
  await page.keyboard.up("Space");
  assert.equal(await attempts(), 2);
  assert.deepEqual(await ids(), ["other"]);
  assert.ok(await page.getByRole("searchbox").evaluate(el => el === document.activeElement));

  await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "light" });
  await page.locator("html").evaluate(el => el.dataset.theme = "light");
  await label.click();
  assert.deepEqual(await motion(), []);
  assert.equal(await schedule.evaluate(el => getComputedStyle(el.nextElementSibling.querySelector("svg")).strokeDashoffset), "0px");
  await otherDelete.click();
  await down();
  assert.equal(await hold.evaluate(el => getComputedStyle(el, "::before").transform), "none");
  assert.equal(await hold.evaluate(el => getComputedStyle(el, "::before").opacity), "1");
  await page.mouse.up();
  await dialog.getByRole("button", { name: "Use click confirmation" }).click();
  const confirm = dialog.getByRole("button", { name: "Confirm deletion" });
  assert.ok(await confirm.evaluate(el => el === document.activeElement));
  assert.equal(await attempts(), 2);
  await page.keyboard.press("Enter");
  await dialog.waitFor({ state: "hidden" });
  assert.deepEqual(await ids(), []);
  assert.equal(await attempts(), 3);
}

async function verifyTouch(page) {
  const remove = page.getByRole("button", { name: "删除: Research draft", exact: true });
  await remove.waitFor();
  const pageWidth = () => page.evaluate(() => document.documentElement.scrollWidth);
  const initialWidth = await pageWidth();
  await remove.tap();
  const dialog = page.getByRole("dialog", { name: "删除本地因子" });
  const hold = dialog.getByRole("button", { name: "按住删除" });
  await hold.tap();
  await pause(940);
  assert.ok(await dialog.isVisible());
  assert.equal(await page.locator("#delete-attempts").textContent(), "0");
  assert.ok(await dialog.evaluate(el => {
    const rect = el.getBoundingClientRect();
    const { width, offsetLeft } = window.visualViewport;
    return rect.left >= offsetLeft && rect.right <= offsetLeft + width + 1;
  }), JSON.stringify(await dialog.boundingBox()));
  assert.equal(await pageWidth(), initialWidth, "opening the dialog must not add page overflow");
  const { x, y, width, height } = await hold.boundingBox();
  const session = await page.context().newCDPSession(page);
  const touchPoints = [{ x: x + width / 2, y: y + height / 2 }];
  await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints });
  await dialog.waitFor({ state: "hidden" });
  await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  assert.equal(await page.locator("#delete-attempts").textContent(), "1");
}

(async () => {
  const { createServer } = await import("vite");
  const { resolve } = require("node:path");
  const server = await createServer({
    configFile: false,
    define: { "process.env": {} },
    oxc: { jsx: { runtime: "automatic" } },
    resolve: { alias: { "@": resolve("src"), "next/navigation": require.resolve("next/navigation"), "next/link": require.resolve("next/link") } },
    optimizeDeps: { include: ["react-dom/client", "react", "react/jsx-dev-runtime", "clsx", "lucide-react", "next/link", "next/navigation", "react-dom"] },
    server: { host: "127.0.0.1", port: 0, hmr: false },
  });
  await server.listen();
  try {
    const url = server.resolvedUrls.local[0];
    for (const engine of [chromium, webkit]) {
      const browser = await engine.launch(engine === chromium && process.env.CHROME_PATH
        ? { executablePath: process.env.CHROME_PATH } : {});
      try {
        const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        const errors = [];
        page.on("pageerror", error => errors.push(error));
        await mount(page, url);
        await verifyDesktop(page);
        assert.deepEqual(errors, []);
        if (engine === chromium) {
          const touch = await browser.newPage({ viewport: { width: 320, height: 740 }, hasTouch: true });
          touch.on("pageerror", error => errors.push(error));
          await mount(touch, url, "zh");
          await verifyTouch(touch);
          assert.deepEqual(errors, []);
        }
        console.log(`${engine.name()}: Spring Check and Hold Button browser checks passed.`);
      } finally {
        await browser.close();
      }
    }
  } finally {
    await server.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
