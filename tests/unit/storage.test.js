import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeMovie, buildExport, parseImport, mergeMovie, applyImport, normalizeList, createFirestoreAdapter } from "../../js/storage.js";

const film = (x = {}) => ({ mediaType: "movie", tmdbId: 603, title: "The Matrix", addedDate: "2026-01-01", inWatchlist: false, watchLog: [], ...x });
const show = (x = {}) => ({ mediaType: "tv", tmdbId: 1396, title: "Long Desert Show", addedDate: "2026-01-01", watchLog: [], seasons: [{ n: 1, c: 3, d: "2010-01-01" }], ...x });

test("an export can be imported again without losing anything", () => {
  const movies = [
    normalizeMovie(film({ watchLog: [{ date: "2026-02-03", rating: 9, notes: "ดีมาก <b>" }, { date: null, rating: null, notes: "" }] })),
    normalizeMovie(show({ progress: { 1: "101" }, epRatings: { 1: "90a" }, cycle: 2, lastWatched: "2026-03-01" })),
    normalizeMovie({ mediaType: "custom", id: "m-abc12345", title: "Home video", emoji: "🎬", inWatchlist: true, addedDate: "2026-01-02" }),
  ];
  const lists = [normalizeList({ id: "l-abc12345", name: "Best", items: ["603", "tv-1396"], ranked: true, createdDate: "2026-01-01" })];
  const notes = { "tv-1396": { "1-3": "What an ending" } };
  const back = parseImport(JSON.parse(JSON.stringify(buildExport(movies, lists, notes))));
  assert.equal(back.skipped, 0);
  assert.deepEqual(back.movies, movies);
  assert.deepEqual(back.lists, lists);
  assert.deepEqual(back.epNotes, notes);
});

test("bad data is cleaned or skipped, never kept", () => {
  assert.equal(normalizeMovie({ title: "No id" }), null);
  const m = normalizeMovie(film({ customPosterUrl: "javascript:alert(1)", posterPath: "//evil.example/x.jpg", watchLog: [{ date: "2026-13-45" }, { date: "2026-01-01", rating: 11 }] }));
  assert.equal(m.customPosterUrl, null);
  assert.equal(m.posterPath, null);
  assert.deepEqual(m.watchLog, [{ date: "2026-01-01", rating: null, notes: "" }]);
  assert.equal(parseImport([film(), { nope: 1 }]).skipped, 1);
  assert.throws(() => parseImport({ hello: "world" }));
});

test("merging keeps every watch once, and both sides' episodes", () => {
  const same = { date: "2026-02-03", rating: 9, notes: "" };
  const a = normalizeMovie(film({ watchLog: [same] }));
  const b = normalizeMovie(film({ inWatchlist: true, watchLog: [same, { date: "2025-01-01", rating: 7, notes: "" }] }));
  const m = mergeMovie(a, b);
  assert.deepEqual(m.watchLog.map((e) => e.date), ["2025-01-01", "2026-02-03"]);
  assert.equal(m.inWatchlist, true);
  const tv = mergeMovie(normalizeMovie(show({ progress: { 1: "1" }, epRatings: { 1: "9" } })), normalizeMovie(show({ progress: { 1: "011" }, epRatings: { 1: "57" } })));
  assert.deepEqual(tv.progress, { 1: "111" });
  assert.deepEqual(tv.epRatings, { 1: "97" });
});

test("import: replace clears the old library, merge keeps it", async () => {
  for (const mode of ["merge", "replace"]) {
    const old = normalizeMovie(film({ tmdbId: 1, title: "Old" }));
    const store = new Map([[old.id, old]]);
    const adapter = {
      addMovie: async (m) => store.set(m.id, m), updateMovie: async (m) => store.set(m.id, m), removeMovie: async (id) => store.delete(id),
      saveList: async () => {}, removeList: async () => {}, getEpNotes: async () => ({}), saveEpNotes: async () => {},
    };
    await applyImport(adapter, [old], [normalizeMovie(film())], mode);
    assert.deepEqual([...store.keys()].sort(), mode === "merge" ? ["1", "603"] : ["603"]);
  }
});

test("cloud documents only use field names the Firestore rules allow", async () => {
  const { readFile } = await import("node:fs/promises");
  const rules = await readFile(new URL("../../firestore.rules", import.meta.url), "utf8");
  const block = rules.slice(rules.indexOf("function isValidMovie"));
  const allowed = new Set(block.match(/hasOnly\(\[([^\]]+)\]/)[1].match(/'(\w+)'/g).map((x) => x.slice(1, -1)));
  const written = [];
  const fb = { db: {}, doc: (...p) => p, collection: (...p) => p, setDoc: async (ref, d) => { written.push(d); }, deleteDoc: async () => {} };
  const adapter = createFirestoreAdapter(fb, "uid");
  await adapter.addMovie(normalizeMovie(film({ genres: [18], releaseYear: 1999, runtime: 136, releaseDate: "1999-03-31", metaDate: "2026-01-01", origLang: "en", emoji: "🎬" })));
  await adapter.addMovie(normalizeMovie(show({ genres: [18], tvStatus: "returning", nextAirDate: "2027-01-01", nextAirSeason: 2, nextAirEpisode: 1, progress: { 1: "1" }, epRatings: { 1: "9" }, cycle: 2, lastWatched: "2026-01-01", metaDate: "2026-01-01" })));
  assert.equal(written.length, 2);
  for (const d of written) assert.deepEqual(Object.keys(d).filter((k) => !allowed.has(k)), []);
});

test("the public repo never holds the owner's email", async () => {
  const { readFile } = await import("node:fs/promises");
  const rules = await readFile(new URL("../../firestore.rules", import.meta.url), "utf8");
  assert.match(rules, /token\.email == "YOUR_EMAIL_HERE"/);
});
