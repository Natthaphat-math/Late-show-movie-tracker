import { readFile, writeFile } from "node:fs/promises";
import { test, expect, TODAY } from "./fixture.js";

const seen = { "movieTracker.holdTipSeen": "1" };

test.describe("never exported", () => {
  test.use({ prefs: seen });

  test("the reminder exports a full file, then goes away", async ({ app: { page, saved, pref } }) => {
    const card = page.locator(".backup-card");
    await expect(card).toContainText("152 titles have never been exported");
    const [download] = await Promise.all([page.waitForEvent("download"), card.getByRole("button", { name: "Export backup" }).click()]);
    const file = JSON.parse(await readFile(await download.path(), "utf8"));
    expect(file.movies.map((m) => m.id).sort()).toEqual(Object.keys(await saved()).sort());
    await expect(card).toHaveCount(0);
    expect(await pref("movieTracker.lastExport")).toBe(TODAY);
    await page.reload();
    await expect(page.locator("#view .card").first()).toBeVisible();
    await expect(card).toHaveCount(0);
  });

  test("Later hides it for a week", async ({ app: { page } }) => {
    await page.locator(".backup-card").getByRole("button", { name: "Later" }).click();
    await expect(page.locator(".backup-card")).toHaveCount(0);
    await page.clock.setFixedTime(new Date("2026-12-29T12:00:00+07:00"));
    await page.reload();
    await expect(page.locator("#view .card").first()).toBeVisible();
    await expect(page.locator(".backup-card")).toHaveCount(0);
    await page.clock.setFixedTime(new Date("2026-12-30T12:00:00+07:00"));
    await page.reload();
    await expect(page.locator(".backup-card")).toBeVisible();
  });

  test("Never in Settings turns it off", async ({ app: { page } }) => {
    await page.locator("#settings-btn").click();
    await page.getByLabel("Remind me to export").selectOption("off");
    await page.keyboard.press("Escape");
    await expect(page.locator(".backup-card")).toHaveCount(0);
  });
});

test.describe("exported six weeks ago", () => {
  test.use({ prefs: { ...seen, "movieTracker.lastExport": "2026-11-11" } });
  test("says how long ago", async ({ app: { page } }) => {
    await expect(page.locator(".backup-card")).toContainText("42 days ago");
  });
});

test("an exported file restores a library that was wiped", async ({ app: { page, saved } }, info) => {
  const before = await saved();
  await page.locator("#settings-btn").click();
  const [download] = await Promise.all([page.waitForEvent("download"), page.locator('#settings-body [data-action="export"]').click()]);
  const path = info.outputPath("backup.json");
  await writeFile(path, await readFile(await download.path()));
  await page.evaluate(() => localStorage.removeItem("movieTracker.library.v1"));
  await page.reload();
  await expect(page.locator("#view")).toContainText("Nothing queued");
  await page.locator("#import-file").setInputFiles(path);
  await page.locator("#confirm-actions").getByRole("button", { name: "Merge" }).click();
  await expect(page.locator("#view .card").first()).toBeVisible();
  const after = await saved();
  expect(Object.keys(after).length).toBe(Object.keys(before).length);
  for (const id of Object.keys(before)) expect(after[id]).toMatchObject(before[id]);
});
