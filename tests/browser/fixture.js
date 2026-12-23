// Opens the app with a made-up library, a fixed clock and stand-ins for every outside service,
// so the tests need no secrets, no network and never touch real data.
import { test as base, expect } from "@playwright/test";

export { expect };
export const NOW = "2026-12-23T12:00:00+07:00";
export const TODAY = "2026-12-23";

/** 150 films (40 queued, 110 watched) and two shows in progress. */
function library() {
  const genres = [28, 12, 16, 35, 80, 18, 14, 27, 878, 53];
  const a = ["Night", "River", "Glass", "Paper", "Winter", "Neon", "Silent", "Golden", "Broken", "Distant"];
  const b = ["Harbor", "Empire", "Garden", "Signal", "Mirror", "Station", "Letters", "Kingdom", "Thief", "Summer"];
  const pad = (n) => String(n).padStart(2, "0");
  const movies = {};
  for (let i = 0; i < 150; i++) {
    const queued = i < 40;
    movies[1000 + i] = {
      id: String(1000 + i), mediaType: "movie", tmdbId: 1000 + i, title: `The ${a[i % 10]} ${b[Math.floor(i / 10) % 10]}${i >= 100 ? " II" : ""}`,
      posterPath: `/p${i}.jpg`, inWatchlist: queued, addedDate: `2026-0${1 + (i % 9)}-11`,
      watchLog: queued ? [] : [{ date: i % 4 ? `20${24 + (i % 3)}-${pad(1 + (i % 12))}-${pad(1 + (i % 20))}` : null, rating: i % 5 ? 5 + (i % 6) : null, notes: "" }],
      genres: [genres[i % 10], genres[(i + 3) % 10]], releaseYear: 1980 + (i % 45), releaseDate: `${1980 + (i % 45)}-05-01`,
      runtime: 90 + (i % 60), metaDate: TODAY, origLang: "en",
    };
  }
  const tv = (id, title, seasons, progress, extra = {}) => {
    movies[`tv-${id}`] = {
      id: `tv-${id}`, mediaType: "tv", tmdbId: id, title, posterPath: `/t${id}.jpg`, inWatchlist: false, addedDate: "2026-02-01", watchLog: [],
      genres: [18], runtime: 47, seasons, progress, tvStatus: "ended", releaseYear: 2010, releaseDate: "2010-01-01", metaDate: TODAY,
      lastWatched: "2026-12-20", cycle: 1, origLang: "en", ...extra,
    };
  };
  tv(1396, "Long Desert Show", [1, 2, 3].map((n) => ({ n, c: n === 1 ? 7 : 13, d: "2010-01-01" })), { 1: "1111111", 2: "11111" }, { epRatings: { 1: "98a7898", 2: "98" } });
  tv(1400, "Harbor Doctors", [{ n: 1, c: 22, d: "2010-01-01" }], { 1: "111" });
  return { version: 2, movies };
}

function tmdb(url) {
  const season = url.match(/\/season\/(\d+)/);
  if (season) return { episodes: Array.from({ length: 13 }, (_, i) => ({ episode_number: i + 1, name: `Episode name ${i + 1}`, air_date: "2010-01-01" })) };
  if (url.includes("/search/")) {
    return { results: Array.from({ length: 12 }, (_, i) => ({ id: 5000 + i, media_type: i % 3 ? "movie" : "tv", title: `Result ${i}`, name: `Result ${i}`, poster_path: `/r${i}.jpg`, release_date: "2020-01-01", first_air_date: "2020-01-01", genre_ids: [18], vote_average: 7, vote_count: 500 })) };
  }
  if (/recommendations|trending|discover|upcoming|on_the_air/.test(url)) {
    return { results: Array.from({ length: 15 }, (_, i) => ({ id: 7000 + i + url.length * 20, media_type: "movie", title: `Suggested ${i}`, poster_path: `/s${i}.jpg`, release_date: "2027-02-01", genre_ids: [18], vote_average: 7.5, vote_count: 900 })) };
  }
  return { results: [] };
}

export const test = base.extend({
  // Preferences to start with; tests override with test.use({ prefs: {...} }).
  prefs: [{ "movieTracker.holdTipSeen": "1", "movieTracker.lastExport": TODAY }, { option: true }],
  app: async ({ page, context, prefs }, use) => {
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.clock.setFixedTime(new Date(NOW));
    await context.route(/^https:/, (route) => {
      const url = route.request().url();
      const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
      if (url.includes("image.tmdb.org")) return route.fulfill({ headers, contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="30"><rect width="20" height="30" fill="#456"/></svg>' });
      if (url.includes("api.themoviedb.org")) return route.fulfill({ headers, json: tmdb(url) });
      return route.abort();
    });
    await context.route("**/js/config.js*", (route) => route.fulfill({ contentType: "text/javascript", body: 'export const TMDB_READ_TOKEN = "test"; export const OWNER_EMAIL = ""; export const FIREBASE_CONFIG = null;' }));
    await page.addInitScript(({ lib, prefs }) => {
      if (localStorage.getItem("seeded")) return;
      localStorage.setItem("seeded", "1");
      localStorage.setItem("movieTracker.library.v1", JSON.stringify(lib));
      localStorage.setItem("movieTracker.settings.v1", JSON.stringify({ region: "TH" }));
      for (const [k, v] of Object.entries(prefs)) localStorage.setItem(k, v);
    }, { lib: library(), prefs });
    await page.goto("/");
    await expect(page.locator("#view .card").first()).toBeVisible();
    await use({
      page,
      go: async (view) => { await page.locator(`.rail-btn[data-view=${view}]`).click(); },
      saved: () => page.evaluate(() => JSON.parse(localStorage.getItem("movieTracker.library.v1")).movies),
      pref: (k) => page.evaluate((key) => localStorage.getItem(key), k),
      toastButton: (name) => page.locator(".toast").last().getByRole("button", { name }),
      hold: async (card) => {
        await card.scrollIntoViewIfNeeded();
        await page.waitForTimeout(200); // a scroll still settling would cancel the hold
        const box = await card.boundingBox();
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 4);
        await page.mouse.down();
        await page.waitForTimeout(600);
        await page.mouse.up();
      },
    });
    expect(errors, "errors thrown by the page").toEqual([]);
  },
});
