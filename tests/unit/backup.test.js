import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeMovie } from "../../js/storage.js";
import { backupDue, fingerprint } from "../../js/backup.js";

const lib = (n) => Array.from({ length: n }, (_, i) => normalizeMovie({ mediaType: "movie", tmdbId: i + 1, title: `Film ${i}`, addedDate: "2026-01-01", watchLog: [] }));
const today = "2026-06-30";

test("never exported: remind, unless the library is tiny", () => {
  assert.equal(backupDue({ movies: lib(9), today }), null);
  assert.deepEqual(backupDue({ movies: lib(10), today }), { never: true, days: null, added: 10 });
});

test("a month later, only when something you entered has changed", () => {
  const movies = lib(12);
  const last = { date: "2026-05-31", print: fingerprint(movies) };
  assert.equal(backupDue({ movies, last, today }), null, "unchanged");
  const refreshed = movies.map((m) => ({ ...m, runtime: 100, metaDate: today }));
  assert.equal(backupDue({ movies: refreshed, last, today }), null, "TMDB refreshes don't count");
  const logged = [{ ...movies[0], watchLog: [{ date: today, rating: 9, notes: "" }] }, ...movies.slice(1)];
  assert.deepEqual(backupDue({ movies: logged, last, today }), { never: false, days: 30, added: 0 });
  assert.equal(backupDue({ movies: logged, last, today: "2026-06-29" }), null, "too soon");
  assert.ok(backupDue({ movies, last, notesChanged: true, today }), "episode notes count");
  assert.ok(backupDue({ movies, last: { date: last.date, print: null }, today }), "exports from before fingerprints");
});

test("Later hides it for a week; the interval is respected", () => {
  const movies = lib(12);
  assert.equal(backupDue({ movies, snoozedOn: "2026-06-24", today }), null);
  assert.ok(backupDue({ movies, snoozedOn: "2026-06-23", today }));
  assert.equal(backupDue({ movies, interval: "off", today }), null);
  assert.equal(backupDue({ movies, interval: "90", last: { date: "2026-05-01", print: null }, today }), null);
});

test("the fingerprint ignores order", () => {
  const movies = lib(3);
  assert.equal(fingerprint(movies), fingerprint([...movies].reverse()));
});
