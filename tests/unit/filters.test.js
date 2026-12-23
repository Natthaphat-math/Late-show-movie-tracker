import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeMovie } from "../../js/storage.js";
import { noFilters, matches, searchLibrary } from "../../js/filters.js";

let next = 1;
const film = (title, x = {}) => normalizeMovie({ mediaType: "movie", tmdbId: next++, title, addedDate: "2026-01-01", watchLog: [], ...x });
const titles = (list) => list.map((m) => m.title);

test("library search: best match first, accents ignored, Thai works", () => {
  const lib = [film("Midnight Run"), film("The Night Manager"), film("Night"), film("Amélie"), film("Spider-Man", { releaseYear: 2002 }), film("ฉลาดเกมส์โกง")];
  assert.deepEqual(titles(searchLibrary(lib, "night")), ["Night", "The Night Manager", "Midnight Run"]);
  assert.deepEqual(titles(searchLibrary(lib, "amelie")), ["Amélie"]);
  assert.deepEqual(titles(searchLibrary(lib, "spider man 2002")), ["Spider-Man"]);
  assert.deepEqual(titles(searchLibrary(lib, "เกมส์")), ["ฉลาดเกมส์โกง"]);
  assert.deepEqual(searchLibrary(lib, "  "), []);
});

test("filters combine", () => {
  const f = (x) => ({ ...noFilters(), ...x });
  const m = film("A", { genres: [28], releaseYear: 1999, watchLog: [{ date: "2025-04-01", rating: 8, notes: "" }] });
  assert.ok(matches(m, noFilters()));
  assert.ok(matches(m, f({ type: "movie", genre: 28, rating: "8", decade: 1990, seen: "2025" })));
  assert.ok(!matches(m, f({ genre: 28, rating: "9" })));
  assert.ok(!matches(m, f({ type: "tv" })));
  const blank = film("B", { watchLog: [{ date: null, rating: null, notes: "" }] });
  assert.ok(matches(blank, f({ rating: "none", seen: "none" })));
  assert.ok(!matches(blank, f({ rating: "low" })));
});
