import { test, expect, TODAY } from "./fixture.js";

test("every tab, Settings, Batch and a title's page open without errors or sideways scrolling", async ({ app: { page, go } }) => {
  for (const view of ["watchlist", "watched", "discover", "lists", "stats"]) {
    await go(view);
    await expect(page.locator("#view-title")).toHaveText(new RegExp(view, "i"));
    await expect(page.locator("#view")).not.toBeEmpty();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), view).toBe(true);
  }
  await page.locator("#settings-btn").click();
  await expect(page.locator("#settings-title")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Batch add" }).click();
  await expect(page.locator("#batch-dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await go("watched");
  await page.locator(".card-open").first().click();
  await expect(page.locator("#drawer-title")).toBeVisible();
});

test("every icon used in the app exists", async ({ app: { page, go } }) => {
  for (const view of ["watchlist", "watched", "discover", "lists", "stats"]) {
    await go(view);
    expect(await page.evaluate(() => [...document.querySelectorAll("use")].map((u) => u.getAttribute("href")).filter((id) => !document.querySelector(id)))).toEqual([]);
  }
});

test("search shows your own titles above TMDB's, and adds a new one", async ({ app: { page, saved } }) => {
  await page.locator("#q").fill("night har");
  await expect(page.locator(".lib-row")).toHaveCount(2);
  await expect(page.locator("#view .card-search")).toHaveCount(12);
  await page.locator('[data-action="add-watchlist"][data-id="5001"]').click();
  await expect.poll(async () => (await saved())["5001"]?.inWatchlist).toBe(true);
});

test("filters narrow the grid to the number they promise", async ({ app: { page, go, saved } }) => {
  await go("watched");
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  await page.locator('[data-opt="genre:28"]').click();
  await page.locator('[data-opt="rating:9"]').click();
  const want = Object.values(await saved()).filter((m) => m.genres.includes(28) && (m.watchLog.at(-1)?.rating || 0) >= 9).length;
  const show = page.locator(".sheet-foot .btn-hero");
  await expect(show).toHaveText(`Show ${want} title${want === 1 ? "" : "s"}`);
  await show.click();
  await expect(page.locator("#view .card")).toHaveCount(want);
});

test("small-poster grid is remembered", async ({ app: { page, go } }) => {
  await go("watched");
  await page.getByRole("button", { name: "Compact grid" }).click();
  await page.reload();
  await go("watched");
  await expect(page.locator(".grid-compact").first()).toBeVisible();
});

test("holding a film logs it today, and Undo puts it back", async ({ app: { page, saved, hold, toastButton } }) => {
  const card = page.locator(".wl-section").last().locator(".card").nth(1);
  const id = await card.getAttribute("data-id");
  await hold(card);
  await expect(page.locator("#sheet-dialog")).toBeVisible();
  await expect(page.locator("#drawer")).toBeHidden();
  await page.getByRole("button", { name: "8 out of 10" }).click();
  await page.locator(".quick-log [type=submit]").click();
  await expect.poll(async () => (await saved())[id].watchLog).toEqual([{ date: TODAY, rating: 8, notes: "" }]);
  await toastButton("Undo").click();
  await expect.poll(async () => { const m = (await saved())[id]; return [m.watchLog.length, m.inWatchlist]; }).toEqual([0, true]);
});

test("holding a show logs and rates its next episode", async ({ app: { page, saved, hold } }) => {
  await hold(page.locator('.card[data-id="tv-1396"]'));
  await page.getByRole("button", { name: "9 out of 10" }).click();
  await page.locator(".quick-log [type=submit]").click();
  await expect.poll(async () => { const m = (await saved())["tv-1396"]; return [m.progress["2"], m.epRatings["2"]]; }).toEqual(["111111", "980009"]);
});

test("sheets open on screen after scrolling", async ({ app: { page, go } }) => {
  await go("watched");
  await page.evaluate(() => scrollTo(0, 5000));
  await page.waitForTimeout(300);
  const card = page.locator("#view .card").nth(30);
  await card.locator(".card-open").click();
  await page.getByRole("button", { name: "Remove from library" }).click();
  await expect(page.locator("#confirm-dialog")).toBeInViewport({ ratio: 1 });
});

test("a removed title can be undone", async ({ app: { page, go, saved, toastButton } }) => {
  await go("watched");
  const card = page.locator("#view .card").first();
  const id = await card.getAttribute("data-id");
  const before = (await saved())[id];
  await card.locator(".card-open").click();
  await page.getByRole("button", { name: "Remove from library" }).click();
  await page.locator("#confirm-actions").getByRole("button", { name: "Remove" }).click();
  await expect.poll(async () => id in (await saved())).toBe(false);
  await toastButton("Undo").click();
  await expect.poll(async () => (await saved())[id]).toMatchObject(before);
});

test("logging from a title's page saves date, rating and notes", async ({ app: { page, saved } }) => {
  const card = page.locator(".wl-section").last().locator(".card").first();
  const id = await card.getAttribute("data-id");
  await card.locator(".card-open").click();
  await page.locator(".log-form").getByRole("button", { name: "Today" }).click();
  await page.locator(".log-form .meter-input label").nth(6).click();
  await page.locator(".log-form textarea").fill("<img src=x onerror=alert(1)>");
  await page.locator(".log-form [type=submit]").click();
  await expect.poll(async () => (await saved())[id].watchLog).toEqual([{ date: TODAY, rating: 7, notes: "<img src=x onerror=alert(1)>" }]);
  await expect(page.locator(".history-notes")).toHaveText("<img src=x onerror=alert(1)>"); // shown as text, never as a page element
  await expect(page.locator(".history-notes img")).toHaveCount(0);
});
