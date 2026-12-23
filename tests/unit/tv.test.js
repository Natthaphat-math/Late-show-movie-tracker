import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeMovie } from "../../js/storage.js";
import { setEpisode, setSeason, setAllAired, setEpRating, startRewatch, upNext, tvState, seasonAvg, totals } from "../../js/tv.js";

const show = (x = {}) => normalizeMovie({
  mediaType: "tv", tmdbId: 1396, title: "Long Desert Show", addedDate: "2026-01-01", watchLog: [], genres: [18], tvStatus: "ended",
  seasons: [{ n: 0, c: 5, d: "2009-01-01" }, { n: 1, c: 2, d: "2010-01-01" }, { n: 2, c: 3, d: "2011-01-01" }], ...x,
});

test("watching in order moves Up next across seasons and logs a finished season", () => {
  let m = show();
  assert.equal(tvState(m), "notstarted");
  m = setEpisode(m, 1, 1, true, "2026-05-01");
  assert.deepEqual(upNext(m), { season: 1, ep: 2 });
  assert.equal(m.watchLog.length, 0);
  m = setEpisode(m, 1, 2, true, "2026-05-02");
  assert.deepEqual(m.watchLog, [{ date: "2026-05-02", rating: null, notes: "Season 1" }]);
  assert.deepEqual(upNext(m), { season: 2, ep: 1 });
  assert.equal(tvState(m), "watching");
  assert.equal(tvState(setAllAired(m)), "finished");
});

test("specials don't count towards progress", () => {
  assert.deepEqual(totals(show()), { aired: 5, watched: 0, total: 5 });
});

test("episodes that haven't aired can't be marked in bulk", () => {
  const m = setAllAired(show({ tvStatus: "returning", nextAirSeason: 2, nextAirEpisode: 2, nextAirDate: "2099-01-01" }));
  assert.deepEqual(m.progress, { 1: "11", 2: "1" });
  assert.equal(tvState(m), "caughtup");
});

test("a season's rating follows its episodes until you set your own", () => {
  let m = setSeason(setEpRating(show(), 1, 1, 8), 1, true, "2026-05-02");
  assert.equal(m.watchLog[0].rating, 8);
  m = setEpRating(m, 1, 2, 10);
  assert.equal(seasonAvg(m, 1), 9);
  assert.equal(m.watchLog[0].rating, 9);
  m = { ...m, watchLog: [{ ...m.watchLog[0], rating: 5 }] };
  assert.equal(setEpRating(m, 1, 2, 7).watchLog[0].rating, 5);
});

test("a rewatch starts over and keeps the history", () => {
  const m = startRewatch(setAllAired(show()));
  assert.equal(m.cycle, 2);
  assert.equal(m.watchLog.length, 2);
  assert.deepEqual(upNext(m), { season: 1, ep: 1 });
  assert.equal(setSeason(m, 1, true).watchLog.at(-1).notes, "Season 1 · rewatch 1");
});
