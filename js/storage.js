// Storage layer: one interface, two adapters.
//
//   adapter.getMovies()            -> Promise<Movie[]>
//   adapter.addMovie(movie)        -> Promise<void>
//   adapter.updateMovie(movie)     -> Promise<void>   (full replace, keyed by movie.id)
//   adapter.removeMovie(id)        -> Promise<void>
//   adapter.getLists()             -> Promise<List[]>
//   adapter.saveList(list)         -> Promise<void>   (create or full replace, keyed by list.id)
//   adapter.removeList(id)         -> Promise<void>
//
// The rest of the app only talks to this interface and never knows which backend is active.
// Everything passes through normalizeMovie() / normalizeList() before it is stored or used,
// so data from localStorage, Firestore and imported files is treated as untrusted alike.
//
// Movie ids (also the Firestore document id):
//   "603"        a TMDB movie (unchanged from v1, so existing data keeps working)
//   "tv-19885"   a TMDB TV show
//   "m-k3v9x2p1" an entry the user added by hand (mediaType "custom")

export const LOCAL_KEY = "movieTracker.library.v1";
export const LOCAL_LISTS_KEY = "movieTracker.lists.v1";
export const LOCAL_PREFS_KEY = "movieTracker.prefs.v1";
export const LOCAL_SETTINGS_KEY = "movieTracker.settings.v1";
export const LOCAL_EPNOTES_KEY = "movieTracker.epNotes.v1";
export const EP_NOTE_MAX = 500;      // characters per episode note
const EP_NOTES_MAX = 1500;           // notes per show
const EP_NOTES_BYTES = 900 * 1024;   // stay under Firestore's 1 MiB per document

const LIMITS = { title: 300, notes: 2000, url: 2048, watchLog: 1000, emoji: 16, listName: 80, listDesc: 300, listItems: 500 };
const POSTER_PATH_RE = /^\/[A-Za-z0-9_.-]{1,200}$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
export const MOVIE_ID_RE = /^(?:\d{1,12}|tv-\d{1,12}|m-[a-z0-9]{6,20})$/;
export const LIST_ID_RE = /^l-[a-z0-9]{6,20}$/;
const MEDIA_TYPES = ["movie", "tv", "custom"];

// ---------- small helpers ----------

export function todayISO() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function isValidDate(s) {
  if (typeof s !== "string") return false;
  const m = DATE_RE.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/** Returns the URL string if it is a well-formed https URL, else null. */
export function httpsUrlOrNull(value) {
  if (typeof value !== "string") return null;
  const s = value.trim();
  if (!s || s.length > LIMITS.url) return null;
  try {
    const u = new URL(s);
    return u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

export function posterUrl(movie, size = "w500") {
  if (movie.customPosterUrl) return movie.customPosterUrl;
  if (movie.posterPath) return `https://image.tmdb.org/t/p/${size}${movie.posterPath}`;
  return null;
}

/** Random id like "m-k3v9x2p1q7". */
export function newId(prefix) {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return `${prefix}-${[...bytes].map((b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("")}`;
}

export function idFor(mediaType, tmdbId) {
  return mediaType === "tv" ? `tv-${tmdbId}` : String(tmdbId);
}

/** Keeps the first emoji-ish grapheme cluster (or short text) the user typed; null when empty. */
export function cleanEmoji(value) {
  if (typeof value !== "string") return null;
  const s = value.trim();
  if (!s) return null;
  let first = s;
  if (typeof Intl !== "undefined" && Intl.Segmenter) {
    first = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(s)][0]?.segment || s;
  }
  return first.slice(0, LIMITS.emoji) || null;
}

// ---------- normalization / validation ----------

function normalizeEntry(e) {
  if (!e || typeof e !== "object") return null;
  // Date is optional (older watches you can't place); anything else must be a real date.
  let date = null;
  if (e.date !== null && e.date !== undefined && e.date !== "") {
    if (!isValidDate(e.date)) return null;
    date = e.date;
  }
  let rating = null;
  if (e.rating !== null && e.rating !== undefined && e.rating !== "") {
    const r = Number(e.rating);
    if (Number.isInteger(r) && r >= 1 && r <= 10) rating = r;
  }
  const notes = typeof e.notes === "string" ? e.notes.slice(0, LIMITS.notes) : "";
  return { date, rating, notes };
}

/** Returns a clean Movie object with exactly the model's fields, or null if unusable. */
export function normalizeMovie(raw) {
  if (!raw || typeof raw !== "object") return null;
  const mediaType = MEDIA_TYPES.includes(raw.mediaType) ? raw.mediaType : "movie";

  let tmdbId = null;
  let id;
  if (mediaType === "custom") {
    id = typeof raw.id === "string" && /^m-[a-z0-9]{6,20}$/.test(raw.id) ? raw.id : null;
    if (!id) return null;
  } else {
    tmdbId = Number(raw.tmdbId);
    if (!Number.isSafeInteger(tmdbId) || tmdbId <= 0) return null;
    id = idFor(mediaType, tmdbId);
  }

  const title = typeof raw.title === "string" ? raw.title.trim().slice(0, LIMITS.title) : "";
  if (!title) return null;
  const posterPath =
    mediaType !== "custom" && typeof raw.posterPath === "string" && POSTER_PATH_RE.test(raw.posterPath) ? raw.posterPath : null;
  const watchLog = (Array.isArray(raw.watchLog) ? raw.watchLog : [])
    .map(normalizeEntry)
    .filter(Boolean)
    .slice(0, LIMITS.watchLog);
  sortLog(watchLog);
  const meta = normalizeMeta(raw);
  // Hand-made entries have nothing to fetch; mark their meta as settled.
  if (mediaType === "custom" && meta.genres === null) meta.genres = [];
  return {
    id,
    mediaType,
    tmdbId,
    title,
    posterPath,
    customPosterUrl: httpsUrlOrNull(raw.customPosterUrl),
    emoji: cleanEmoji(raw.emoji),
    inWatchlist: raw.inWatchlist === true,
    addedDate: isValidDate(raw.addedDate) ? raw.addedDate : todayISO(),
    watchLog,
    ...meta,
    // TV progress (empty / defaults for everything else)
    progress: mediaType === "tv" ? normalizeProgress(raw.progress) : {},
    epRatings: mediaType === "tv" ? normalizeEpRatings(raw.epRatings) : {},
    cycle: mediaType === "tv" && Number.isInteger(raw.cycle) && raw.cycle >= 1 && raw.cycle <= 99 ? raw.cycle : 1,
    lastWatched: isValidDate(raw.lastWatched) ? raw.lastWatched : null,
  };
}

/**
 * Watched episodes per season: { "1": "1101", "2": "1" } — character i is episode i+1
 * ("1" watched). Trailing zeros are trimmed; empty seasons are dropped.
 */
export function normalizeProgress(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw).slice(0, 100)) {
    if (!/^\d{1,3}$/.test(k) || typeof v !== "string" || !/^[01]{1,2000}$/.test(v)) continue;
    const trimmed = v.replace(/0+$/, "");
    if (trimmed) out[String(Number(k))] = trimmed;
  }
  return out;
}

/**
 * Optional facts used by the stats page. null = not fetched yet (the app backfills it).
 * genres: TMDB genre ids · releaseYear: e.g. 2014 · runtime: minutes (movies only).
 */
export function normalizeMeta(raw) {
  const int = (v, lo, hi) => (Number.isInteger(v) && v >= lo && v <= hi ? v : null);
  const date = (v) => (isValidDate(v) ? v : null);
  return {
    genres: Array.isArray(raw.genres) ? [...new Set(raw.genres.filter((g) => Number.isInteger(g) && g > 0))].slice(0, 12) : null,
    releaseYear: int(raw.releaseYear, 1870, 2100),
    runtime: int(raw.runtime, 0, 1000),          // movies: length · TV: typical episode length
    releaseDate: date(raw.releaseDate),           // movies: release in your region · TV: first air date
    // TV only
    tvStatus: ["returning", "ended", "planned"].includes(raw.tvStatus) ? raw.tvStatus : null,
    nextAirDate: date(raw.nextAirDate),
    nextAirSeason: int(raw.nextAirSeason, 0, 999),
    nextAirEpisode: int(raw.nextAirEpisode, 0, 9999),
    seasons: Array.isArray(raw.seasons)
      ? raw.seasons
          .map((x) => x && typeof x === "object" ? { n: int(x.n, 0, 999), c: int(x.c, 0, 2000), d: date(x.d) } : null)
          .filter((x) => x && x.n !== null && x.c !== null)
          .slice(0, 100)
      : null,
    metaDate: date(raw.metaDate),                 // when the facts above were last fetched
    origLang: typeof raw.origLang === "string" && /^[a-z]{2}$/.test(raw.origLang) ? raw.origLang : null, // "xx" = none
  };
}

export const META_KEYS = ["genres", "releaseYear", "runtime", "releaseDate", "tvStatus", "nextAirDate", "nextAirSeason", "nextAirEpisode", "seasons", "metaDate", "origLang"];

export const hasMeta = (m) => Array.isArray(m.genres) && (m.mediaType !== "tv" || Array.isArray(m.seasons));

export function sortLog(log) {
  // Undated watches sort first (treated as the oldest); dated ones chronologically.
  const key = (e) => e.date || "";
  return log.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

/** Clean List object, or null. Items are movie ids, in order, deduplicated. */
export function normalizeList(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw.id !== "string" || !LIST_ID_RE.test(raw.id)) return null;
  const name = typeof raw.name === "string" ? raw.name.trim().slice(0, LIMITS.listName) : "";
  if (!name) return null;
  const items = [...new Set((Array.isArray(raw.items) ? raw.items : []).filter((x) => typeof x === "string" && MOVIE_ID_RE.test(x)))]
    .slice(0, LIMITS.listItems);
  return {
    id: raw.id,
    name,
    emoji: cleanEmoji(raw.emoji),
    description: typeof raw.description === "string" ? raw.description.trim().slice(0, LIMITS.listDesc) : "",
    ranked: raw.ranked === true,
    items,
    createdDate: isValidDate(raw.createdDate) ? raw.createdDate : todayISO(),
  };
}

/** Discover preferences. hidden = titles marked "Not interested" (newest last, capped). */
export function normalizePrefs(raw) {
  const hidden = Array.isArray(raw?.hidden) ? raw.hidden.filter((x) => typeof x === "string" && MOVIE_ID_RE.test(x)) : [];
  return { hidden: [...new Set(hidden)].slice(-1000) };
}

/**
 * Synced settings. region: ISO country code, or null = automatic from the phone.
 * thaiOriginals: show Thai-language films/shows with their Thai title and poster.
 */
export function normalizeSettings(raw) {
  return {
    region: typeof raw?.region === "string" && /^[A-Z]{2}$/.test(raw.region) ? raw.region : null,
    thaiOriginals: raw?.thaiOriginals === true,
    // My streaming services: TMDB provider ids.
    services: Array.isArray(raw?.services)
      ? [...new Set(raw.services.filter((x) => Number.isInteger(x) && x > 0 && x < 1e7))].slice(0, 50)
      : [],
  };
}

/**
 * Episode notes for one show: { "2-6": "text" } (season-episode → note). Kept apart from the
 * show itself so the library loads without them; one record per show, read when you open it.
 */
export function normalizeEpNotes(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw).slice(0, EP_NOTES_MAX)) {
    if (!/^\d{1,3}-\d{1,4}$/.test(k) || typeof v !== "string") continue;
    const t = v.trim().slice(0, EP_NOTE_MAX);
    if (t) out[k] = t;
  }
  return out;
}

/** True if a show's notes fit in one Firestore document (with room to spare). */
export function epNotesFit(notes) {
  return new TextEncoder().encode(JSON.stringify(notes)).length <= EP_NOTES_BYTES;
}

const SHOW_ID_RE = /^tv-\d{1,10}$/;

/** { showId: notes } from an export file, cleaned. */
function normalizeAllEpNotes(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [id, notes] of Object.entries(raw)) {
    if (!SHOW_ID_RE.test(id)) continue;
    const n = normalizeEpNotes(notes);
    if (Object.keys(n).length) out[id] = n;
  }
  return out;
}

// ---------- import / export / merge ----------

export function buildExport(movies, lists = [], epNotes = {}) {
  const notes = normalizeAllEpNotes(epNotes);
  return {
    app: "movie-tracker",
    version: 2,
    exportedAt: new Date().toISOString(),
    movies: movies.map(normalizeMovie).filter(Boolean),
    lists: lists.map(normalizeList).filter(Boolean),
    ...(Object.keys(notes).length ? { epNotes: notes } : {}),
  };
}

/** Accepts our export object (v1 or v2) or a bare array of movies. Returns { movies, lists, epNotes, skipped }. */
export function parseImport(json) {
  const list = Array.isArray(json) ? json : json && Array.isArray(json.movies) ? json.movies : null;
  if (!list) throw new Error("File doesn't look like a movie-tracker export.");
  const seen = new Map();
  let skipped = 0;
  for (const raw of list) {
    const m = normalizeMovie(raw);
    if (!m) { skipped++; continue; }
    seen.set(m.id, seen.has(m.id) ? mergeMovie(seen.get(m.id), m) : m);
  }
  const lists = (json && Array.isArray(json.lists) ? json.lists : []).map(normalizeList).filter(Boolean);
  const epNotes = normalizeAllEpNotes(json?.epNotes);
  for (const id of Object.keys(epNotes)) if (!seen.has(id)) delete epNotes[id];
  return { movies: [...seen.values()], lists, epNotes, skipped };
}

const entryKey = (e) => `${e.date}|${e.rating ?? ""}|${e.notes}`;

/** Merges two records for the same title without losing any watch or status. */
export function mergeMovie(a, b) {
  const log = [...a.watchLog];
  const keys = new Set(log.map(entryKey));
  for (const e of b.watchLog) if (!keys.has(entryKey(e))) { log.push(e); keys.add(entryKey(e)); }
  return {
    ...a,
    title: a.title || b.title,
    posterPath: a.posterPath || b.posterPath,
    customPosterUrl: a.customPosterUrl || b.customPosterUrl,
    emoji: a.emoji || b.emoji,
    inWatchlist: a.inWatchlist || b.inWatchlist,
    addedDate: a.addedDate < b.addedDate ? a.addedDate : b.addedDate,
    watchLog: sortLog(log).slice(0, LIMITS.watchLog),
    genres: a.genres ?? b.genres ?? null,
    releaseYear: a.releaseYear ?? b.releaseYear ?? null,
    runtime: a.runtime ?? b.runtime ?? null,
    progress: mergeProgress(a.progress || {}, b.progress || {}),
    epRatings: mergeEpRatings(a.epRatings || {}, b.epRatings || {}),
    lastWatched: [a.lastWatched, b.lastWatched].filter(Boolean).sort().pop() || null,
  };
}

/**
 * Episode ratings per season: { "1": "9a07" } — character i is episode i+1:
 * "0" unrated, "1"–"9", "a" = 10. Trailing zeros are trimmed; empty seasons are dropped.
 */
export function normalizeEpRatings(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw).slice(0, 100)) {
    if (!/^\d{1,3}$/.test(k) || typeof v !== "string" || !/^[0-9a]{1,2000}$/.test(v)) continue;
    const trimmed = v.replace(/0+$/, "");
    if (trimmed) out[String(Number(k))] = trimmed;
  }
  return out;
}

/** Ratings from `a` win; `b` fills episodes `a` hasn't rated. */
function mergeEpRatings(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) {
    const x = out[k] || "";
    let merged = "";
    for (let i = 0; i < Math.max(x.length, v.length); i++) merged += x[i] && x[i] !== "0" ? x[i] : v[i] || "0";
    out[k] = merged.replace(/0+$/, "");
    if (!out[k]) delete out[k];
  }
  return out;
}

function mergeProgress(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) {
    const x = out[k] || "";
    let merged = "";
    for (let i = 0; i < Math.max(x.length, v.length); i++) merged += x[i] === "1" || v[i] === "1" ? "1" : "0";
    out[k] = merged;
  }
  return out;
}

function mergeList(a, b) {
  return { ...a, items: [...new Set([...a.items, ...b.items])].slice(0, LIMITS.listItems) };
}

/**
 * Applies incoming movies (and lists) to an adapter. Used by JSON import AND the first-login
 * local→cloud merge, so both behave identically.
 * mode: "merge" (union with existing) or "replace" (wipe existing first).
 */
export async function applyImport(adapter, existing, incoming, mode = "merge", existingLists = [], incomingLists = [], incomingNotes = {}) {
  const byId = new Map(existing.map((m) => [m.id, m]));
  const listsById = new Map(existingLists.map((l) => [l.id, l]));
  if (mode === "replace") {
    await inChunks(existing, (m) => adapter.removeMovie(m.id));
    await inChunks(existing.filter((m) => m.mediaType === "tv"), (m) => adapter.saveEpNotes(m.id, {}).catch(() => {}));
    await inChunks(existingLists, (l) => adapter.removeList(l.id));
    byId.clear();
    listsById.clear();
  }
  let added = 0, merged = 0;
  await inChunks(incoming, async (m) => {
    const cur = byId.get(m.id);
    if (cur) {
      await adapter.updateMovie(mergeMovie(cur, m));
      merged++;
    } else {
      await adapter.addMovie(m);
      added++;
    }
  });
  await inChunks(incomingLists, async (l) => {
    const cur = listsById.get(l.id);
    await adapter.saveList(cur ? mergeList(cur, l) : l);
  });
  // Episode notes: a note you already have wins over the file's note for the same episode.
  await inChunks(Object.entries(incomingNotes), async ([id, notes]) => {
    const cur = mode === "replace" ? {} : await adapter.getEpNotes(id).catch(() => ({}));
    await adapter.saveEpNotes(id, { ...notes, ...cur });
  }, 5);
  return { added, merged, lists: incomingLists.length };
}

async function inChunks(items, fn, size = 20) {
  for (let i = 0; i < items.length; i += size) {
    await Promise.all(items.slice(i, i + size).map(fn));
  }
}

// ---------- adapter: localStorage ----------

function readJSON(key) {
  try { return JSON.parse(localStorage.getItem(key) || "null"); } catch { return null; }
}

function readLocal() {
  const parsed = readJSON(LOCAL_KEY);
  const list = parsed && typeof parsed.movies === "object" ? Object.values(parsed.movies) : [];
  return list.map(normalizeMovie).filter(Boolean);
}

function writeLocal(movies) {
  const out = { version: 2, movies: {} };
  for (const m of movies) out.movies[m.id] = m;
  localStorage.setItem(LOCAL_KEY, JSON.stringify(out));
}

function readLocalLists() {
  const parsed = readJSON(LOCAL_LISTS_KEY);
  return (parsed && Array.isArray(parsed.lists) ? parsed.lists : []).map(normalizeList).filter(Boolean);
}

function writeLocalLists(lists) {
  localStorage.setItem(LOCAL_LISTS_KEY, JSON.stringify({ version: 1, lists }));
}

export const localStorageAdapter = {
  name: "local",
  async getMovies() {
    return readLocal();
  },
  async addMovie(movie) {
    const m = normalizeMovie(movie);
    if (!m) throw new Error("Invalid movie");
    writeLocal([...readLocal().filter((x) => x.id !== m.id), m]);
  },
  async updateMovie(movie) {
    return this.addMovie(movie);
  },
  async removeMovie(id) {
    writeLocal(readLocal().filter((x) => x.id !== id));
  },
  async getLists() {
    return readLocalLists();
  },
  async saveList(list) {
    const l = normalizeList(list);
    if (!l) throw new Error("Invalid list");
    const all = readLocalLists();
    const i = all.findIndex((x) => x.id === l.id);
    if (i >= 0) all[i] = l; else all.push(l);
    writeLocalLists(all);
  },
  async removeList(id) {
    writeLocalLists(readLocalLists().filter((x) => x.id !== id));
  },
  async getPrefs() {
    return normalizePrefs(readJSON(LOCAL_PREFS_KEY));
  },
  async savePrefs(prefs) {
    localStorage.setItem(LOCAL_PREFS_KEY, JSON.stringify(normalizePrefs(prefs)));
  },
  async getSettings() {
    return normalizeSettings(readJSON(LOCAL_SETTINGS_KEY));
  },
  async saveSettings(settings) {
    localStorage.setItem(LOCAL_SETTINGS_KEY, JSON.stringify(normalizeSettings(settings)));
  },
  async getEpNotes(showId) {
    return normalizeEpNotes(readJSON(LOCAL_EPNOTES_KEY)?.[showId]);
  },
  async getAllEpNotes() {
    return normalizeAllEpNotes(readJSON(LOCAL_EPNOTES_KEY));
  },
  async saveEpNotes(showId, notes) {
    const all = readJSON(LOCAL_EPNOTES_KEY) || {};
    const n = normalizeEpNotes(notes);
    if (Object.keys(n).length) all[showId] = n; else delete all[showId];
    localStorage.setItem(LOCAL_EPNOTES_KEY, JSON.stringify(all));
  },
};

export function localLibraryCount() {
  return readLocal().length;
}

// ---------- adapter: Firestore (users/{uid}/movies/{id}, users/{uid}/lists/{id}) ----------

/**
 * fb = { db, collection, doc, getDocs, setDoc, deleteDoc } from firebase-init.js.
 * The SDK is passed in so this module never imports Firebase itself.
 */
export function createFirestoreAdapter(fb, uid) {
  const col = (name) => fb.collection(fb.db, "users", uid, name);
  const ref = (name, id) => fb.doc(fb.db, "users", uid, name, String(id));

  // The document id is the movie id, so `id` isn't stored. Optional fields are left out while
  // empty, so a plain movie document keeps exactly its original v1 shape.
  const toDoc = (m, withMeta) => {
    const d = { ...m };
    delete d.id;
    if (d.mediaType === "movie") delete d.mediaType;
    if (d.tmdbId === null) delete d.tmdbId;
    if (d.emoji === null) delete d.emoji;
    if (!Object.keys(d.progress || {}).length) delete d.progress;
    if (!Object.keys(d.epRatings || {}).length) delete d.epRatings;
    if (d.cycle === 1) delete d.cycle;
    if (d.lastWatched === null) delete d.lastWatched;
    for (const k of META_KEYS) if (!withMeta || d[k] === null) delete d[k];
    return d;
  };

  // Writes are applied to Firestore's local cache at once; the returned promise only settles when
  // the server confirms. Offline that can take hours, so callers continue after a short wait and
  // the write keeps going in the background (reported through onWrite / onLateError).
  const commit = (adapter, p) => {
    adapter.onWrite?.(p);
    let settled = false;
    p.then(() => { settled = true; }, (err) => { if (settled === "timeout") adapter.onLateError?.(err); settled = true; });
    return Promise.race([
      p,
      new Promise((resolve) => setTimeout(() => { if (!settled) settled = "timeout"; resolve(); }, 1500)),
    ]);
  };

  return {
    name: "firestore",
    metaBlocked: false, // true once the rules have rejected meta fields: stop sending them
    async getMovies() {
      const snap = await fb.getDocs(col("movies"));
      return snap.docs.map((d) => normalizeMovie({ ...d.data(), id: d.id })).filter(Boolean);
    },
    async addMovie(movie) {
      const m = normalizeMovie(movie);
      if (!m) throw new Error("Invalid movie");
      const hasAnyMeta = META_KEYS.some((k) => m[k] !== null && !(k === "genres" && m.mediaType === "custom"));
      if (!hasAnyMeta || this.metaBlocked) return commit(this, fb.setDoc(ref("movies", m.id), toDoc(m, false)));
      try {
        await commit(this, fb.setDoc(ref("movies", m.id), toDoc(m, true)));
      } catch (err) {
        if (err?.code !== "permission-denied" || m.mediaType !== "movie") throw err;
        // Rules predate the stats fields: save without them and remember.
        this.metaBlocked = true;
        await commit(this, fb.setDoc(ref("movies", m.id), toDoc(m, false)));
      }
    },
    async updateMovie(movie) {
      return this.addMovie(movie);
    },
    async removeMovie(id) {
      await commit(this, fb.deleteDoc(ref("movies", id)));
    },
    async getLists() {
      try {
        const snap = await fb.getDocs(col("lists"));
        return snap.docs.map((d) => normalizeList({ ...d.data(), id: d.id })).filter(Boolean);
      } catch (err) {
        if (err?.code === "permission-denied") { this.listsBlocked = true; return []; }
        throw err;
      }
    },
    async saveList(list) {
      const l = normalizeList(list);
      if (!l) throw new Error("Invalid list");
      const d = { ...l };
      delete d.id;
      if (d.emoji === null) delete d.emoji;
      await commit(this, fb.setDoc(ref("lists", l.id), d));
    },
    async removeList(id) {
      await commit(this, fb.deleteDoc(ref("lists", id)));
    },
    // users/{uid}/prefs/discover
    async getPrefs() {
      try {
        const snap = await fb.getDoc(ref("prefs", "discover"));
        return normalizePrefs(snap.exists() ? snap.data() : null);
      } catch (err) {
        if (err?.code === "permission-denied") { this.prefsBlocked = true; return normalizePrefs(null); }
        throw err;
      }
    },
    async savePrefs(prefs) {
      await commit(this, fb.setDoc(ref("prefs", "discover"), normalizePrefs(prefs)));
    },
    // users/{uid}/prefs/settings
    async getSettings() {
      try {
        const snap = await fb.getDoc(ref("prefs", "settings"));
        return normalizeSettings(snap.exists() ? snap.data() : null);
      } catch (err) {
        if (err?.code === "permission-denied") { this.settingsBlocked = true; return null; }
        throw err;
      }
    },
    async saveSettings(settings) {
      const doc = normalizeSettings(settings);
      // Leave "services" out until some are picked, so older rules still accept the document.
      if (!doc.services.length) delete doc.services;
      await commit(this, fb.setDoc(ref("prefs", "settings"), doc));
    },
    // users/{uid}/epnotes/{showId} = { notes: { "2-6": "text" } }
    async getEpNotes(showId) {
      const snap = await fb.getDoc(ref("epnotes", showId));
      return normalizeEpNotes(snap.exists() ? snap.data().notes : null);
    },
    async getAllEpNotes() {
      const snap = await fb.getDocs(col("epnotes"));
      return normalizeAllEpNotes(Object.fromEntries(snap.docs.map((d) => [d.id, d.data().notes])));
    },
    async saveEpNotes(showId, notes) {
      const n = normalizeEpNotes(notes);
      if (!Object.keys(n).length) return commit(this, fb.deleteDoc(ref("epnotes", showId)));
      if (!epNotesFit(n)) throw Object.assign(new Error("Notes for this show are too long to save."), { code: "too-large" });
      await commit(this, fb.setDoc(ref("epnotes", showId), { notes: n }));
    },
  };
}
