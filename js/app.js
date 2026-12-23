// App entry: state, rendering and event wiring.

import {
  localStorageAdapter, createFirestoreAdapter, normalizeMovie, posterUrl, todayISO,
  isValidDate, httpsUrlOrNull, buildExport, parseImport, applyImport, localLibraryCount, hasMeta,
  newId, normalizeList, cleanEmoji, normalizeEpNotes, epNotesFit, EP_NOTE_MAX,
} from "./storage.js";
import { listShelf, listDetail } from "./lists.js";
import { renderDiscover, refreshSources, cachedSources, cacheIsFresh } from "./discover.js";
import { listForm, listPicker, customForm } from "./sheets.js";
import {
  initSearch, searchMovies, isAbort, fetchMovieMeta, fetchSeason, fetchRelated, fetchProviders,
  userRegion, autoRegion, setRegionOverride, setThaiOriginals,
} from "./search.js";
import {
  seasonsOf, isWatched, isAired, airedIn, watchedIn, episodesWatched, totals, upNext, tvState, epLabel,
  setEpisode, setSeason, setAllAired, startRewatch,
  epRating, setEpRating, seasonAvg, ratedEpisodes, showEpisodeAvg,
} from "./tv.js";
import { tasteProfile, genreName } from "./stats.js";
import {
  h, icon, posterSlot, setSlotImage, libraryCard, searchCard, emptyState, statusLeds,
  miniMeter, ratingInput, crtTv, toast, choose, libraryRow,
} from "./ui.js";
import { noFilters, matches, activeFilters, openFilters, viewTools, searchLibrary } from "./filters.js";
import { watchHolds, openQuickLog } from "./quicklog.js";
import { backupDue, fingerprint, daysBetween, INTERVALS, DEFAULT_INTERVAL } from "./backup.js";
import * as fire from "./firebase-init.js";
import { initBatch, openBatch } from "./batch.js";
import { openYearReview, reviewYears, defaultReviewYear, yearInReview } from "./wrapped.js";
import { catalogFor, loadCatalog, recordAvailability, onMyServices, refreshAvailability } from "./services.js";

const $ = (sel) => document.querySelector(sel);
const THEME_KEY = "movieTracker.theme";
const LAST_EXPORT_KEY = "movieTracker.lastExport";
const EXPORT_PRINT_KEY = "movieTracker.lastExportPrint"; // fingerprint of what that export held
const NOTES_CHANGED_KEY = "movieTracker.notesChanged";   // "1" once an episode note changes after an export
const BACKUP_SNOOZE_KEY = "movieTracker.backupSnooze";
const BACKUP_EVERY_KEY = "movieTracker.backupEvery";
const TRASH_KEY = "movieTracker.recentlyRemoved.v1";
const TRASH_MAX = 30;
const COMPACT_KEY = "movieTracker.compactViews"; // e.g. "watched" or "watchlist,watched" (this device)
const HOLD_TIP_KEY = "movieTracker.holdTipSeen";
const LIB_HITS = 4; // library matches shown above TMDB's before "Show all"
const MERGED_KEY = (uid) => `movieTracker.mergedLocal.${uid}`;
const THEMES = ["marquee", "matinee", "arcade", "drivein"];

const state = {
  config: { TMDB_READ_TOKEN: null, OWNER_EMAIL: null, FIREBASE_CONFIG: null },
  adapter: localStorageAdapter,
  movies: new Map(),
  view: "watchlist",
  sort: { watchlist: "added", watched: "recent", discover: "all" },
  prefs: { hidden: [] },  // Discover "Not interested" (synced)
  settings: { region: null, thaiOriginals: false }, // Settings panel (synced)
  discover: { data: null, loading: false, error: null },
  search: { query: "", results: [], loading: false, error: null, allMine: false },
  drawer: null, // { id } or { pending: movie }
  posterEditId: null,
  owner: null,  // signed-in owner user
  review: null, // { queue: [{ id, rating }], i } — one-by-one detail pass after batch add
  editing: null, // { id, idx } — watch entry being edited in the drawer
  booting: false, // owner device opening for the first time: waiting for the cloud library
  svcOnly: false, // Watchlist filter: only titles streaming on my services
  showAllServices: false, // Settings: show every service, not just the popular ones
  filters: { watchlist: noFilters(), watched: noFilters() }, // kept while the app is open
  compact: new Set(), // views showing the small-poster grid
  lists: [],     // custom lists, in creation order
  listId: null,  // list open in the Lists view (null = the shelf)
  busy: false,
};

// ---------------------------------------------------------------- boot

boot();

/**
 * Phones: the top bar sticks to the top, slides away while you scroll down and comes back as
 * soon as you scroll up. It stays put while you're searching. (CSS only moves it on phones.)
 */
function watchTopbarScroll() {
  let lastY = window.scrollY;
  let ticking = false;
  const update = () => {
    ticking = false;
    const y = window.scrollY;
    const searching = document.activeElement === $("#q") || Boolean(state.search.query);
    if (searching || y < 80) document.body.classList.remove("bar-hidden");
    else if (y > lastY + 6) document.body.classList.add("bar-hidden");
    else if (y < lastY - 6) document.body.classList.remove("bar-hidden");
    if (Math.abs(y - lastY) > 6) lastY = y;
  };
  window.addEventListener("scroll", () => {
    if (!ticking) { ticking = true; requestAnimationFrame(update); }
  }, { passive: true });
  $("#q").addEventListener("focus", () => document.body.classList.remove("bar-hidden"));
  // The one-row phone bar has room for a short hint only.
  const narrow = window.matchMedia("(max-width: 480px)");
  const hint = () => { if (tmdbReady) $("#q").placeholder = narrow.matches ? "Search…" : "Search films & shows…"; };
  narrow.addEventListener?.("change", hint);
  hint();
}

async function boot() {
  applyTheme(readPref(THEME_KEY) || "marquee");
  state.compact = new Set((readPref(COMPACT_KEY) || "").split(",").filter((v) => v === "watchlist" || v === "watched"));
  try {
    state.config = { ...state.config, ...(await import("./config.js")) };
  } catch {
    showBanner("No js/config.js found — copy js/config.example.js to js/config.js and add your TMDB token. Library features still work.");
  }
  tmdbReady = initSearch(state.config.TMDB_READ_TOKEN);
  if (!tmdbReady) {
    $("#q").placeholder = "Add a TMDB token in js/config.js to search";
  }
  wireEvents();
  initBatch({ getMovie: (id) => state.movies.get(id), getLists: () => state.lists, apply: applyBatch, startReview });
  registerServiceWorker();

  const ownerDevice = ownerModeAvailable() && fire.shouldAutoLoadFirebase();
  if (ownerDevice) {
    $("#owner-btn").hidden = false;
    const snap = readSnapshot();
    if (snap && Array.isArray(snap.movies)) {
      await useAdapter(snapshotAdapter(snap)); // last-known cloud library, instantly
    } else {
      state.booting = true; // first open on this device: a loader, never a false "Nothing queued"
      render();
    }
    startFirebase().catch(firebaseFailed);
    return;
  }
  await useAdapter(localStorageAdapter);
  if (ownerModeAvailable()) $("#owner-btn").hidden = false;
}

function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.register("sw.js").catch((err) => console.warn("Offline files unavailable", err));
}

function ownerModeAvailable() {
  const { FIREBASE_CONFIG, OWNER_EMAIL } = state.config;
  return Boolean(FIREBASE_CONFIG && OWNER_EMAIL && OWNER_EMAIL.includes("@"));
}

// ---- cloud save indicator: counts Firestore writes still waiting for the server.
let pendingWrites = 0;

function track(promise) {
  pendingWrites++;
  renderSync();
  return promise.finally(() => { pendingWrites--; renderSync(); });
}

/**
 * Hooks the Firestore adapter so every write shows on the owner pill until the server confirms
 * it (writes made offline stay counted until they upload), and late failures are reported.
 */
function withSyncTracking(adapter) {
  if (adapter.name !== "firestore" || adapter.tracked) return adapter;
  adapter.tracked = true;
  adapter.onWrite = (p) => { track(p).catch(() => {}); };
  adapter.onLateError = (err) => {
    console.error(err);
    toast(err?.code === "permission-denied" ? "A change was rejected by the Firestore rules — publish the latest rules." : "A queued change couldn't be saved. Reopen the app to retry.", "error");
  };
  return adapter;
}

function renderSync() {
  const btn = $("#owner-btn");
  if (btn.dataset.mode !== "on") return;
  const busy = pendingWrites > 0;
  const offline = navigator.onLine === false;
  btn.dataset.sync = busy ? "busy" : offline ? "offline" : "idle";
  btn.querySelector(".owner-label").textContent = offline ? (busy ? `Offline · ${pendingWrites} waiting` : "Offline") : busy ? "Saving…" : "Owner";
  btn.title = offline
    ? "No connection. Changes are kept on this phone and upload when you're back online."
    : busy ? "Saving to the cloud…" : `Signed in as ${state.owner?.email || "owner"} · all changes saved`;
}

// ---- instant start: a copy of the cloud library kept on this phone, shown while Firebase loads.
const SNAPSHOT_KEY = "movieTracker.cloudSnapshot.v1";
let snapshotTimer = null;

function readSnapshot() {
  try { return JSON.parse(localStorage.getItem(SNAPSHOT_KEY) || "null"); } catch { return null; }
}

function scheduleSnapshot() {
  if (state.adapter.name !== "firestore" || state.adapter.deferred || !state.owner) return;
  clearTimeout(snapshotTimer);
  snapshotTimer = setTimeout(() => {
    try {
      localStorage.setItem(SNAPSHOT_KEY, JSON.stringify({
        uid: state.owner.uid, savedAt: Date.now(),
        movies: [...state.movies.values()], lists: state.lists, prefs: state.prefs, settings: state.settings,
      }));
    } catch (err) {
      console.warn("Couldn't save the offline snapshot", err); // storage full: start-up just shows the loader
    }
  }, 800);
}

function clearSnapshot() {
  try { localStorage.removeItem(SNAPSHOT_KEY); } catch {}
}

/**
 * Stand-in adapter for the moment between opening the app and Firebase being ready: reads come
 * from the snapshot, writes wait for the real cloud adapter.
 */
let cloudReady = null;
function snapshotAdapter(snap) {
  let resolve, reject;
  cloudReady = new Promise((res, rej) => { resolve = res; reject = rej; });
  cloudReady.catch(() => {});
  cloudReady.resolve = resolve;
  cloudReady.reject = reject;
  const later = (fn) => async (...args) => fn(await cloudReady, ...args);
  return {
    name: "firestore",
    deferred: true,
    getMovies: async () => (snap.movies || []).map(normalizeMovie).filter(Boolean),
    getLists: async () => (snap.lists || []).map(normalizeList).filter(Boolean),
    getPrefs: async () => snap.prefs || { hidden: [] },
    getSettings: async () => snap.settings || null,
    addMovie: later((a, m) => a.addMovie(m)),
    updateMovie: later((a, m) => a.updateMovie(m)),
    removeMovie: later((a, id) => a.removeMovie(id)),
    saveList: later((a, l) => a.saveList(l)),
    removeList: later((a, id) => a.removeList(id)),
    savePrefs: later((a, p) => a.savePrefs(p)),
    saveSettings: later((a, x) => a.saveSettings(x)),
    getEpNotes: later((a, id) => a.getEpNotes(id)),
    getAllEpNotes: later((a) => a.getAllEpNotes()),
    saveEpNotes: later((a, id, n) => a.saveEpNotes(id, n)),
  };
}

async function useAdapter(adapter) {
  adapter = withSyncTracking(adapter);
  state.adapter = adapter;
  const list = await adapter.getMovies();
  state.movies = new Map(list.map((m) => [m.id, m]));
  state.lists = await adapter.getLists().catch((err) => { console.warn("Couldn't load lists", err); return []; });
  state.prefs = await adapter.getPrefs().catch(() => ({ hidden: [] }));
  // Cloud settings when available; this device's copy otherwise (e.g. rules not yet published).
  const cloud = adapter.name === "firestore" ? await adapter.getSettings().catch(() => null) : null;
  applySettings(cloud || await localStorageAdapter.getSettings());
  if (state.listId && !state.lists.some((l) => l.id === state.listId)) state.listId = null;
  $("#storage-note").textContent = adapter.name === "firestore" ? "Synced to owner cloud" : "Saved in this browser";
  metaTried.clear();
  epNotesCache.clear();
  exportNotes = null;
  render();
  backfillMeta();
}

// ---- genres / year / runtime for the stats page, fetched quietly in the background.
const metaTried = new Set();
const forceMeta = new Set(); // ids to re-fetch now (region or language changed)
let backfilling = false;
let tmdbReady = false;

/**
 * Fetch (or re-fetch) TMDB facts when they're missing, or once a day for things that change:
 * shows still airing, upcoming/just-released movies, and entries never fetched with dates.
 */
function needsMeta(m) {
  if (m.mediaType === "custom") return false;
  if (forceMeta.has(m.id)) return true;
  if (!hasMeta(m)) return true;
  if (m.origLang === null) return true; // fetched before original language was stored (one-time)
  const today = todayISO();
  if (m.metaDate === today) return false;
  if (!m.metaDate) return true; // fetched before release dates were stored
  if (m.mediaType === "tv") return m.tvStatus !== "ended";
  return Boolean(m.releaseDate && m.releaseDate >= addDays(today, -7)) || (m.inWatchlist && !m.releaseDate);
}

function addDays(iso, n) {
  const d = new Date(`${iso}T12:00:00`);
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function metaPending() {
  return [...state.movies.values()].filter((m) => !hasMeta(m) && !metaTried.has(m.id)).length;
}

async function backfillMeta() {
  if (backfilling || !tmdbReady) return;
  backfilling = true;
  try {
    for (;;) {
      const todo = [...state.movies.values()].filter((m) => needsMeta(m) && !metaTried.has(m.id)).slice(0, 3);
      if (!todo.length) break;
      await Promise.all(todo.map(async (m) => {
        metaTried.add(m.id);
        try {
          forceMeta.delete(m.id);
          const meta = await fetchMovieMeta(m);
          const cur = state.movies.get(m.id);
          if (!cur) return;
          const next = normalizeMovie({ ...cur, ...meta });
          await state.adapter.updateMovie(next);
          state.movies.set(next.id, next);
          // A TV drawer waiting for its season list can draw it now.
          if (state.drawer?.id === next.id && next.mediaType === "tv" && !state.editing) renderDrawer();
        } catch (err) {
          console.warn("Couldn't fetch details for", m.id, err);
        }
      }));
      if (!state.search.query) render({ drawer: false });
    }
  } finally {
    backfilling = false;
    if (!state.search.query) render({ drawer: false });
  }
}

// ---------------------------------------------------------------- owner / Firebase

let firebaseStarted = null;

function startFirebase() {
  if (firebaseStarted) return firebaseStarted;
  setOwnerButton("loading");
  firebaseStarted = (async () => {
    await fire.loadFirebase(state.config.FIREBASE_CONFIG);
    fire.onOwnerAuth(handleAuth);
    await fire.completeLinkSignIn(askEmailForLink).catch((err) => {
      toast(`Sign-in link failed: ${friendlyAuthError(err)}`, "error");
    });
  })();
  return firebaseStarted;
}

function firebaseFailed(err) {
  console.error(err);
  firebaseStarted = null;
  cloudReady?.reject(err);
  if (state.adapter.deferred) {
    // Showing the saved copy: keep it on screen (read-only) rather than an empty local library.
    setOwnerButton("on");
    toast("Can't reach the cloud — showing your saved copy. Changes need a connection.", "error");
    return;
  }
  setOwnerButton("off");
  toast("Couldn't reach Firebase. Staying in local mode.", "error");
  if (state.booting) { state.booting = false; useAdapter(localStorageAdapter); }
}

async function handleAuth(user) {
  const ownerEmail = state.config.OWNER_EMAIL.toLowerCase();
  if (user && (user.email || "").toLowerCase() === ownerEmail && user.emailVerified) {
    state.owner = user;
    fire.markOwnerDevice(true);
    setOwnerButton("on");
    if ($("#signin-dialog").open) $("#signin-dialog").close();
    const fb = await fire.loadFirebase(state.config.FIREBASE_CONFIG);
    const snap = readSnapshot();
    if (snap && snap.uid !== user.uid) clearSnapshot();
    const cloud = withSyncTracking(createFirestoreAdapter(fb, user.uid));
    cloudReady?.resolve(cloud); // writes made while the snapshot was showing go through now
    state.booting = false; // the next render shows the cloud library instead of the loader
    try {
      await useAdapter(cloud);
    } catch (err) {
      console.error(err);
      render();
      toast("Firestore refused access — check your security rules.", "error");
      return;
    }
    await offerLocalMerge(user.uid);
  } else {
    if (user) {
      // Someone signed in with a non-owner email. Rules would block them anyway.
      await fire.signOutOwner();
      toast("That account isn't the owner. Staying in local mode.", "error");
    }
    const wasOwner = Boolean(state.owner);
    state.owner = null;
    fire.markOwnerDevice(false);
    clearSnapshot();
    cloudReady?.reject(new Error("signed out"));
    state.booting = false;
    setOwnerButton("off");
    if (wasOwner || state.adapter.name !== "local") await useAdapter(localStorageAdapter);
  }
}

async function offerLocalMerge(uid) {
  if (readPref(MERGED_KEY(uid))) return;
  const count = localLibraryCount();
  if (!count) { writePref(MERGED_KEY(uid), "1"); return; }
  const choice = await choose({
    kicker: "First sign-in",
    title: `Merge ${count} local movie${count === 1 ? "" : "s"} into your cloud library?`,
    text: "This browser has a library saved locally. Merging combines it with your Firestore library — watch histories are joined, nothing is deleted. The local copy stays untouched.",
    buttons: [{ label: "Keep separate", value: "skip" }, { label: "Merge into cloud", value: "merge", kind: "hero" }],
  });
  if (!choice) return; // Esc: ask again next time
  writePref(MERGED_KEY(uid), "1");
  if (choice !== "merge") return;
  const local = await localStorageAdapter.getMovies();
  await runImport(local, "merge", await localStorageAdapter.getLists(), await localStorageAdapter.getAllEpNotes());
  const localSettings = await localStorageAdapter.getSettings();
  if ((localSettings.region || localSettings.thaiOriginals) && !state.settings.region && !state.settings.thaiOriginals) {
    await saveSettings(localSettings).catch(() => {});
  }
  const localPrefs = await localStorageAdapter.getPrefs();
  if (localPrefs.hidden.length) {
    state.prefs = { hidden: [...new Set([...state.prefs.hidden, ...localPrefs.hidden])] };
    await state.adapter.savePrefs(state.prefs).catch(() => {});
  }
}

function setOwnerButton(mode) {
  const btn = $("#owner-btn");
  btn.dataset.mode = mode;
  const label = btn.querySelector(".owner-label");
  label.textContent = mode === "on" ? "Owner" : mode === "loading" ? "Connecting…" : "Local";
  btn.setAttribute("aria-label", mode === "on" ? "Signed in as owner — sign out" : "Local mode — owner sign-in");
  btn.title = mode === "on" ? `Signed in as ${state.owner?.email || "owner"}` : "Data saved in this browser. Owner? Sign in.";
  if (mode === "on") renderSync(); else delete btn.dataset.sync;
}

async function onOwnerButton() {
  if (state.owner) {
    const c = await choose({
      kicker: "Owner",
      title: "Sign out?",
      text: "You'll switch back to this browser's local library. Your cloud library stays safe in Firestore.",
      buttons: [{ label: "Cancel", value: "no" }, { label: "Sign out", value: "yes", kind: "hero" }],
    });
    if (c === "yes") await fire.signOutOwner();
    return;
  }
  try {
    await startFirebase();
  } catch (err) {
    firebaseFailed(err);
    return;
  }
  $("#signin-hint").textContent = "We'll email a one-time sign-in link. No password.";
  $("#signin-hint").className = "hint";
  if (!$("#signin-email").value) $("#signin-email").value = fire.storedSignInEmail();
  $("#paste-url").value = "";
  $("#paste-hint").hidden = true;
  if (!fire.isStandaloneApp()) {
    $("#paste-form .micro").textContent = "Link opened somewhere else?";
    $("#paste-help").textContent = "If you opened the email on another device or browser, copy the sign-in link from it and paste it here to sign in on this one.";
  }
  $("#signin-dialog").showModal();
}

async function onPasteSubmit(e) {
  e.preventDefault();
  const hint = $("#paste-hint");
  const say = (text, kind) => { hint.textContent = text; hint.className = `hint hint-${kind}`; hint.hidden = false; };
  const email = $("#signin-email").value.trim();
  const link = $("#paste-url").value.trim();
  if (email.toLowerCase() !== state.config.OWNER_EMAIL.toLowerCase()) { say("Enter the owner email in the field above first.", "warn"); return; }
  let url = null;
  try { url = new URL(link); } catch {}
  if (!url || url.protocol !== "https:") { say("Paste the full https:// link from the email.", "warn"); return; }
  const btn = $("#paste-go");
  btn.disabled = true;
  try {
    await startFirebase();
    await fire.signInWithPastedLink(email, url.href);
    say("Signed in.", "ok");
  } catch (err) {
    say(`Couldn't sign in: ${friendlyAuthError(err)}`, "warn");
  } finally {
    btn.disabled = false;
  }
}

async function onSignInSubmit(e) {
  e.preventDefault();
  const email = $("#signin-email").value.trim();
  const hint = $("#signin-hint");
  if (email.toLowerCase() !== state.config.OWNER_EMAIL.toLowerCase()) {
    hint.textContent = "Owner sign-in only. There's no public sign-up — your library is saved in this browser.";
    hint.className = "hint hint-warn";
    return;
  }
  const btn = $("#signin-send");
  btn.disabled = true;
  try {
    await fire.sendOwnerLink(email);
    hint.textContent = "Link sent. Open it on this device to finish signing in.";
    hint.className = "hint hint-ok";
  } catch (err) {
    hint.textContent = `Couldn't send link: ${friendlyAuthError(err)}`;
    hint.className = "hint hint-warn";
  } finally {
    btn.disabled = false;
  }
}

function askEmailForLink() {
  // Link opened on a different device/browser than the one that requested it.
  return Promise.resolve(window.prompt("Confirm your owner email to finish signing in:") || null);
}

function friendlyAuthError(err) {
  const code = err?.code || "";
  if (code === "app/not-a-signin-link") return err.message;
  if (code.includes("are-blocked")) return "your Firebase API key's API restrictions block this. In Google Cloud → Credentials, allow Identity Toolkit API and Token Service API.";
  if (code.includes("referer") || code.includes("referrer")) return "your Firebase API key doesn't allow this website. Add it under Website restrictions in Google Cloud → Credentials.";
  if (code.includes("invalid-action-code")) return "the link is expired or already used.";
  if (code.includes("unauthorized-continue-uri") || code.includes("unauthorized-domain")) return "this domain isn't in Firebase Auth → Authorized domains.";
  if (code.includes("operation-not-allowed")) return "Email link sign-in isn't enabled in Firebase Auth.";
  if (code.includes("invalid-email")) return "email mismatch.";
  return err?.message || "unknown error";
}

// ---------------------------------------------------------------- data mutations

async function saveMovie(movie, { isNew = false } = {}) {
  const m = normalizeMovie(movie);
  if (!m) throw new Error("Invalid movie data");
  try {
    if (isNew) await state.adapter.addMovie(m);
    else await state.adapter.updateMovie(m);
  } catch (err) {
    console.error(err);
    toast(state.adapter.name === "firestore" ? "Cloud save failed — check your connection or rules." : "Couldn't save (browser storage full or blocked).", "error");
    throw err;
  }
  state.movies.set(m.id, m);
  render();
  if (!hasMeta(m)) backfillMeta();
  return m;
}

async function deleteMovie(id) {
  const removed = state.movies.get(id);
  const inLists = state.lists.filter((l) => l.items.includes(id)).map((l) => l.id);
  // A show's episode notes live in their own record: keep a copy for Undo, then remove them.
  let notes = {};
  if (removed?.mediaType === "tv") {
    notes = await loadEpNotes(removed).catch(() => ({}));
    if (Object.keys(notes).length) await state.adapter.saveEpNotes(id, {}).catch(() => {});
    epNotesCache.delete(id);
  }
  try {
    await state.adapter.removeMovie(id);
  } catch (err) {
    toast("Couldn't remove movie.", "error");
    throw err;
  }
  state.movies.delete(id);
  // Drop it from any list that referenced it.
  for (const l of state.lists.filter((x) => x.items.includes(id))) {
    await saveList({ ...l, items: l.items.filter((x) => x !== id) }).catch(() => {});
  }
  if (removed) rememberRemoved(removed, inLists, notes);
  render();
}

// ---------------------------------------------------------------- recently removed (this device)

function readTrash() {
  try {
    const v = JSON.parse(localStorage.getItem(TRASH_KEY) || "[]");
    return Array.isArray(v) ? v.filter((x) => x && x.movie && typeof x.movie.id === "string") : [];
  } catch { return []; }
}

function writeTrash(items) {
  try { localStorage.setItem(TRASH_KEY, JSON.stringify(items.slice(0, TRASH_MAX))); } catch {}
}

function rememberRemoved(movie, lists, epNotes = {}) {
  const item = { movie, lists, at: new Date().toISOString(), ...(Object.keys(epNotes).length ? { epNotes } : {}) };
  writeTrash([item, ...readTrash().filter((x) => x.movie.id !== movie.id)]);
}

async function restoreRemoved(id) {
  const item = readTrash().find((x) => x.movie.id === id);
  if (!item) return;
  if (!state.movies.has(id)) {
    let m;
    try { m = normalizeMovie(item.movie); } catch { m = null; }
    if (!m) { toast("Couldn't restore that title.", "error"); return; }
    await saveMovie(m, { isNew: true });
    for (const l of state.lists.filter((x) => (item.lists || []).includes(x.id) && !x.items.includes(id))) {
      await saveList({ ...l, items: [...l.items, id] }).catch(() => {});
    }
    const notes = normalizeEpNotes(item.epNotes);
    if (m.mediaType === "tv" && Object.keys(notes).length) {
      await state.adapter.saveEpNotes(id, notes).catch(() => toast("Restored, but its episode notes couldn't be saved.", "error"));
      epNotesCache.set(id, notes);
    }
  }
  writeTrash(readTrash().filter((x) => x.movie.id !== id));
  if ($("#settings-dialog").open) renderSettings();
  toast(`Restored “${item.movie.title}”`);
}

function removedSection() {
  const items = readTrash();
  return h("section", { class: "panel set-section" },
    h("span", { class: "micro panel-label", text: "Recently removed" }),
    items.length
      ? h("ul", { class: "trash-list" }, items.map((x) => h("li", { class: "trash-row" },
        h("span", { class: "trash-title" },
          h("strong", { text: x.movie.title || "Untitled" }),
          h("span", { class: "hint", text: ` · ${x.movie.mediaType === "tv" ? "TV" : x.movie.mediaType === "custom" ? "Own entry" : "Film"} · ${removedWhen(x.at)}` })),
        state.movies.has(x.movie.id)
          ? h("span", { class: "hint", text: "In library" })
          : h("button", { type: "button", class: "btn btn-sm", onclick: () => restoreRemoved(x.movie.id).catch(() => {}) }, "Restore"))))
      : h("p", { class: "hint", text: "Nothing removed yet." }),
    h("p", { class: "hint", text: `The last ${TRASH_MAX} titles you removed, with their watches and lists. Kept on this device only.` }));
}

function removedWhen(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const days = Math.floor((Date.now() - d.getTime()) / 86400000);
  return days <= 0 ? "today" : days === 1 ? "yesterday" : `${days} days ago`;
}

/** A fresh library entry from a TMDB search result. */
function fromResult(r, extra = {}) {
  return normalizeMovie({
    mediaType: r.mediaType, tmdbId: r.tmdbId, title: r.title, posterPath: r.posterPath,
    customPosterUrl: null, inWatchlist: false, addedDate: todayISO(), watchLog: [], ...extra,
  });
}

function resultById(id) {
  return state.search.results.find((r) => r.id === id);
}

async function addToWatchlist(id) {
  const existing = state.movies.get(id);
  if (existing) {
    await saveMovie({ ...existing, inWatchlist: true });
  } else {
    const r = resultById(id);
    if (!r) return;
    await saveMovie(fromResult(r, { inWatchlist: true }), { isNew: true });
  }
  toast("Added to watchlist");
}

// ---------------------------------------------------------------- rendering

const VIEW_META = {
  watchlist: { kicker: "Channel 01", title: "Watchlist" },
  watched: { kicker: "Channel 02", title: "Watched" },
  discover: { kicker: "Channel 03", title: "Discover" },
  lists: { kicker: "Channel 04", title: "Lists" },
  stats: { kicker: "Channel 05", title: "Stats" },
};

const SORTS = {
  watchlist: [["added", "Newest"], ["title", "A–Z"]],
  watched: [["recent", "Recent"], ["count", "Most watched"], ["rating", "Rating"], ["title", "A–Z"]],
  discover: [["all", "All"], ["movie", "Movies"], ["tv", "TV"]],
};

function lastEntry(m) { return m.watchLog[m.watchLog.length - 1]; }
function latestRating(m) {
  for (let i = m.watchLog.length - 1; i >= 0; i--) if (m.watchLog[i].rating) return m.watchLog[i].rating;
  return 0;
}

/** Last time anything was logged: a dated watch or an episode. */
function lastActivity(m) {
  return [m.lastWatched, ...m.watchLog.map((e) => e.date)].filter(Boolean).sort().pop() || "";
}

/**
 * The Watchlist, in three sections:
 *   upNext — shows you're partway through (whether or not they're on the watchlist)
 *   soon   — watchlist titles not out yet, and caught-up shows with a next episode date
 *   out    — everything else on the watchlist
 */
function watchlistSections() {
  const today = todayISO();
  const upNextList = [], soon = [], out = [];
  for (const m of state.movies.values()) {
    if (m.mediaType === "tv") {
      const st = tvState(m, today);
      if (st === "watching") { upNextList.push(m); continue; }
      if (st === "caughtup" && m.nextAirDate && m.nextAirDate >= today) { soon.push(m); continue; }
      if (!m.inWatchlist || st === "caughtup" || st === "finished") continue;
      if ((m.releaseDate && m.releaseDate > today) || (m.tvStatus === "planned" && !m.releaseDate)) { soon.push(m); continue; }
      out.push(m);
      continue;
    }
    if (!m.inWatchlist) continue;
    if (m.releaseDate && m.releaseDate > today) soon.push(m); else out.push(m);
  }
  const byTitle = (a, b) => a.title.localeCompare(b.title);
  const soonDate = (m) => (m.mediaType === "tv" && tvState(m) === "caughtup" ? m.nextAirDate : m.releaseDate) || "9999";
  upNextList.sort((a, b) => lastActivity(b).localeCompare(lastActivity(a)) || byTitle(a, b));
  soon.sort((a, b) => soonDate(a).localeCompare(soonDate(b)) || byTitle(a, b));
  if (state.sort.watchlist === "title") out.sort(byTitle);
  else out.sort((a, b) => b.addedDate.localeCompare(a.addedDate) || byTitle(a, b));
  return { upNext: upNextList, soon, out, soonDate };
}

function listFor(view) {
  const all = [...state.movies.values()];
  const byTitle = (a, b) => a.title.localeCompare(b.title);
  if (view === "watchlist") {
    const { upNext: u, soon, out } = watchlistSections();
    return [...u, ...soon, ...out];
  }
  const list = all.filter((m) => m.watchLog.length > 0 || episodesWatched(m) > 0);
  switch (state.sort.watched) {
    case "title": return list.sort(byTitle);
    case "count": return list.sort((a, b) => b.watchLog.length - a.watchLog.length || byTitle(a, b));
    case "rating": return list.sort((a, b) => latestRating(b) - latestRating(a) || byTitle(a, b));
    default: return list.sort((a, b) => lastActivity(b).localeCompare(lastActivity(a)) || byTitle(a, b));
  }
}

/** "Today", "Tomorrow", "Fri", "in 12 days", "Mar 2027" — or "TBA". */
function whenLabel(iso) {
  if (!iso) return "TBA";
  const today = todayISO();
  const days = Math.round((new Date(`${iso}T12:00:00`) - new Date(`${today}T12:00:00`)) / 86400000);
  if (days <= 0) return "Today";
  if (days === 1) return "Tomorrow";
  if (days < 7) return new Date(`${iso}T12:00:00`).toLocaleDateString(undefined, { weekday: "short" });
  if (days < 60) return `in ${days} days`;
  return new Date(`${iso}T12:00:00`).toLocaleDateString(undefined, { month: "short", year: "numeric" });
}

function isNew(iso) {
  const today = todayISO();
  return Boolean(iso && iso <= today && iso >= addDays(today, -7));
}

/** Card with a "+1" button for the next episode of a show you're watching. */
function upNextCard(m) {
  const nx = upNext(m);
  const card = libraryCard(m, { caption: nx ? `Next ${epLabel(nx.season, nx.ep)}` : null, extra: serviceStrip(m) });
  if (nx) {
    card.append(h("div", { class: "card-tools" },
      h("button", { type: "button", class: "btn btn-xs btn-hero", dataset: { action: "ep-plus", id: m.id }, "aria-label": `Mark ${m.title} ${epLabel(nx.season, nx.ep)} watched` }, icon("plus"), `E${nx.ep}`)));
  }
  return card;
}

// ---------------------------------------------------------------- my streaming services

/** Your services as { id, name, logo }, names from the cached catalog when known. */
function myServiceList() {
  const ids = state.settings.services;
  if (!ids.length) return [];
  const cat = catalogFor(userRegion()) || [];
  return ids.map((id) => cat.find((p) => p.id === id) || { id, name: `Service ${id}`, logo: null });
}

/** Logos of your services a title streams on, for a card. null when none or not checked. */
function serviceStrip(m) {
  const region = userRegion();
  if (!state.settings.services.length || !region) return null;
  const on = onMyServices(m.id, region, state.settings.services);
  if (!on?.length) return null;
  return h("span", { class: "svc-strip", title: `Streaming on ${on.map((p) => p.name).join(", ")}` },
    on.slice(0, 3).map((p) => p.logo
      ? h("img", { src: `https://image.tmdb.org/t/p/w92${p.logo}`, alt: "", loading: "lazy", referrerpolicy: "no-referrer" })
      : h("span", { class: "svc-initial", text: p.name.slice(0, 1) })),
    h("span", { class: "svc-name", text: on.length === 1 ? on[0].name : `${on[0].name} +${on.length - 1}` }));
}

let availTimer = null;
/** Checks watchlist titles against your services in the background, then re-renders. */
function scheduleAvailability(titles) {
  const region = userRegion();
  if (!tmdbReady || !region || !state.settings.services.length) return;
  clearTimeout(availTimer);
  availTimer = setTimeout(() => {
    refreshAvailability(titles, region, () => { if (state.view === "watchlist" && !state.search.query) render({ drawer: false }); });
  }, 600);
}

function renderWatchlist() {
  let { upNext: u, soon, out, soonDate } = watchlistSections();
  if (!u.length && !soon.length && !out.length) {
    return emptyState("Nothing queued", "Search above and add films or shows to your watchlist.", focusSearchButton());
  }
  let chip = null;
  const f = state.filters.watchlist;
  const everything = [...u, ...soon, ...out];
  const keep = (m) => matches(m, f);
  u = u.filter(keep); soon = soon.filter(keep); out = out.filter(keep);
  const region = userRegion();
  if (state.settings.services.length && region && tmdbReady) {
    const all = [...soon, ...u, ...out];
    scheduleAvailability(everything);
    const isOn = (m) => Boolean(onMyServices(m.id, region, state.settings.services)?.length);
    const n = all.filter(isOn).length;
    const pending = all.some((m) => m.mediaType !== "custom" && onMyServices(m.id, region, state.settings.services) === undefined);
    chip = h("button", {
        type: "button", class: `filter-chip svc-chip${state.svcOnly ? " on" : ""}`, "aria-pressed": String(state.svcOnly),
        onclick: () => { state.svcOnly = !state.svcOnly; render(); },
      }, icon("tv"), `On my services · ${n}${pending ? "…" : ""}`, state.svcOnly ? icon("x") : null);
    if (state.svcOnly && all.length) {
      soon = soon.filter(isOn); u = u.filter(isOn); out = out.filter(isOn);
      if (!u.length && !soon.length && !out.length) {
        return h("div", {}, tools("watchlist", everything, 0, chip), emptyState(pending ? "Checking…" : "Nothing streaming", pending
          ? "Checking which titles are on your services."
          : "None of your watchlist is on your services right now. Discover has an \u201cOn your services\u201d row."));
      }
    }
  }
  const shown = u.length + soon.length + out.length;
  const head = tools("watchlist", everything, shown, chip);
  if (!shown) return h("div", {}, head, noMatches("watchlist"));
  const section = (title, sub, cards, big = false) => h("section", { class: "wl-section" },
    h("div", { class: "wl-head" }, h("h2", { class: "wl-title", text: title }), sub ? h("span", { class: "micro", text: sub }) : null),
    big ? h("div", { class: "grid" }, cards) : grid("watchlist", cards));
  return h("div", {}, head,
    soon.length ? section("Coming soon", null, soon.map((m) => {
      const caughtUp = m.mediaType === "tv" && tvState(m) === "caughtup";
      return libraryCard(m, {
        badge: whenLabel(soonDate(m) === "9999" ? null : soonDate(m)),
        caption: caughtUp && m.nextAirSeason ? `New ${epLabel(m.nextAirSeason, m.nextAirEpisode)}` : null,
        extra: serviceStrip(m),
      });
    })) : null,
    u.length ? section("Up next", `${u.length} show${u.length === 1 ? "" : "s"} in progress`, u.map(upNextCard), true) : null,
    out.length ? (soon.length || u.length ? (cards) => section("Out now", null, cards) : (cards) => grid("watchlist", cards))(
      out.map((m) => libraryCard(m, { badge: m.mediaType !== "tv" && isNew(m.releaseDate) ? "NEW" : null, extra: serviceStrip(m) }))) : null);
}

/** Re-renders the current view. { drawer: false } leaves an open drawer untouched (background updates). */
function render({ drawer = true } = {}) {
  scheduleSnapshot();
  const inSearch = Boolean(state.search.query);
  const counts = { watchlist: listFor("watchlist").length, watched: listFor("watched").length };
  document.querySelectorAll("[data-count]").forEach((el) => (el.textContent = counts[el.dataset.count]));
  document.querySelectorAll(".rail-btn").forEach((b) => {
    const active = !inSearch && b.dataset.view === state.view;
    b.classList.toggle("active", active);
    if (active) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
  });

  const view = $("#view");
  const sortEl = $("#sort-control");

  if (inSearch) {
    $("#view-kicker").textContent = "Search";
    $("#view-title").textContent = `“${state.search.query}”`;
    sortEl.hidden = true;
    view.replaceChildren(renderSearch());
  } else {
    const meta = VIEW_META[state.view];
    const openList = state.view === "lists" && state.listId ? state.lists.find((l) => l.id === state.listId) : null;
    $("#view-kicker").textContent = openList ? `${meta.kicker} · ${openList.ranked ? "Ranked list" : "List"}` : meta.kicker;
    $("#view-title").textContent = openList ? `${openList.emoji ? openList.emoji + " " : ""}${openList.name}` : meta.title;
    renderSort(sortEl);
    view.replaceChildren(
      (state.view === "watchlist" && backupCard()) || "",
      state.booting ? h("div", { class: "booting" }, h("span", { class: "led led-on booting-led", "aria-hidden": "true" }), h("p", { class: "micro", text: "Tuning in to your library…" }))
        : state.view === "stats" ? renderStats()
        : state.view === "discover" ? discoverView()
        : state.view === "lists" ? (openList ? listDetail(openList, state.movies) : listShelf(state.lists, state.movies))
        : renderGrid(state.view));
  }
  if (drawer && state.drawer) renderDrawer();
}

function renderSort(el) {
  const opts = SORTS[state.view];
  el.hidden = !opts;
  if (!opts) return;
  el.replaceChildren(...opts.map(([value, label]) =>
    h("button", { type: "button", role: "radio", class: "seg-btn", "aria-checked": String(state.sort[state.view] === value), dataset: { sort: value }, text: label })));
}

function renderGrid(view) {
  if (view === "watchlist") return renderWatchlist();
  const all = listFor("watched");
  if (!all.length) return emptyState("No watches logged", "Mark a watchlist title as watched, or log one straight from search.", focusSearchButton());
  const list = all.filter((m) => matches(m, state.filters.watched));
  return h("div", {}, tools("watched", all, list.length),
    !list.length ? noMatches("watched")
      : state.sort.watched === "recent" ? diary(list)
      : grid("watched", list.map((m) => libraryCard(m))));
}

/** Poster grid in the size chosen for that view. */
function grid(view, cards) {
  return h("div", { class: `grid${state.compact.has(view) ? " grid-compact" : ""}` }, cards);
}

function setFilters(view, next) {
  state.filters[view] = next;
  render({ drawer: false });
}

/** Filters + layout row above the Watchlist and Watched grids, with a one-time tip about holding a card. */
function tools(view, all, shown, extra = null) {
  const row = viewTools({
    filters: state.filters[view], shown, total: all.length, extra,
    compact: state.compact.has(view),
    onOpen: () => openFilters({ list: all, watched: view === "watched", get: () => state.filters[view], set: (f) => setFilters(view, f) }),
    onRemove: (key) => setFilters(view, { ...state.filters[view], [key]: null }),
    onLayout: () => {
      if (state.compact.has(view)) state.compact.delete(view); else state.compact.add(view);
      writePref(COMPACT_KEY, [...state.compact].join(","));
      render({ drawer: false });
      $(".tool-layout")?.focus({ preventScroll: true });
    },
  });
  if (readPref(HOLD_TIP_KEY) || backupNeeded()) return row; // one message at a time
  return h("div", {}, row, h("p", { class: "hold-tip" },
    h("span", {}, h("strong", { text: "Tip: " }), "press and hold a poster to log it."),
    h("button", { type: "button", class: "icon-btn", "aria-label": "Dismiss tip", onclick: () => { writePref(HOLD_TIP_KEY, "1"); render({ drawer: false }); } }, icon("x"))));
}

function noMatches(view) {
  return emptyState("No matches", `Nothing in ${view === "watched" ? "Watched" : "your watchlist"} fits these filters.`,
    activeFilters(state.filters[view]).length
      ? h("button", { type: "button", class: "btn btn-hero", text: "Clear filters", onclick: () => setFilters(view, noFilters()) }) : null);
}

/** Held a card: log a film, or a show's next episode, without opening its page. */
function quickLog(id) {
  const movie = state.movies.get(id);
  if (!movie) return;
  if (!readPref(HOLD_TIP_KEY)) { writePref(HOLD_TIP_KEY, "1"); render({ drawer: false }); }
  const next = movie.mediaType === "tv" ? upNext(movie) : null;
  // Nothing to log in one step: a caught-up or finished show, or one whose seasons aren't loaded.
  if (movie.mediaType === "tv" && !next) { openDrawer({ id }); return; }
  openQuickLog(movie, {
    next,
    onDetails: () => openDrawer({ id }),
    onSave: ({ date, rating }) => saveQuickLog(id, next, date, rating).catch(() => {}),
  });
}

async function saveQuickLog(id, next, date, rating) {
  const before = state.movies.get(id);
  if (!before) return;
  let saved, text;
  if (next) {
    saved = await tvChange(before, (cur) => {
      const m = setEpisode(cur, next.season, next.ep, true, todayISO());
      return rating ? setEpRating(m, next.season, next.ep, rating) : m;
    });
    text = `${before.title} · ${epLabel(next.season, next.ep)} watched`;
  } else {
    saved = await saveMovie({ ...before, inWatchlist: false, watchLog: [...before.watchLog, { date, rating, notes: "" }] });
    text = saved.watchLog.length > 1 ? `Logged “${before.title}” — watched ${saved.watchLog.length}×` : `Logged “${before.title}”`;
  }
  toast(`${text}${rating ? ` · ${rating}/10` : ""}`, "info", { label: "Undo", run: () => {
    // Put back only what the log changed, and only if you haven't edited it again since.
    const pick = ({ inWatchlist, watchLog, progress, epRatings, lastWatched }) => ({ inWatchlist, watchLog, progress, epRatings, lastWatched });
    const cur = state.movies.get(id);
    if (!cur || JSON.stringify(pick(cur)) !== JSON.stringify(pick(saved))) { toast("It has changed since — open it to edit."); return; }
    saveMovie({ ...cur, ...pick(before) }).then(() => toast("Undone")).catch(() => {});
  } });
}

/** Watched, newest first, grouped by the month of the last watch — like a diary. */
function diary(list) {
  const groups = [];
  for (const m of list) {
    const iso = lastActivity(m);
    const key = iso ? iso.slice(0, 7) : "";
    let g = groups[groups.length - 1];
    if (!g || g.key !== key) groups.push(g = { key, items: [] });
    g.items.push(m);
  }
  // Mostly one title per month would leave half-empty rows; a plain grid reads better then.
  if (list.length < groups.length * 2) return grid("watched", list.map((m) => libraryCard(m)));
  const thisYear = todayISO().slice(0, 4);
  const label = (key) => {
    if (!key) return "No date";
    const d = new Date(`${key}-15T12:00:00`);
    return d.toLocaleDateString(undefined, key.startsWith(thisYear) ? { month: "long" } : { month: "long", year: "numeric" });
  };
  return h("div", {}, groups.map((g) => h("section", { class: "wl-section" },
    h("div", { class: "wl-head" },
      h("h2", { class: "wl-title", text: label(g.key) }),
      h("span", { class: "micro", text: `${g.items.length} title${g.items.length === 1 ? "" : "s"}` })),
    grid("watched", g.items.map((m) => libraryCard(m))))));
}

function focusSearchButton() {
  return h("button", { type: "button", class: "btn btn-hero", onclick: () => $("#q").focus() }, icon("search"), "Search films");
}

/** Your own titles first (instant, works offline), then TMDB's results. */
function renderSearch() {
  const s = state.search;
  const mine = searchLibrary(state.movies.values(), s.query);
  if (!mine.length) return renderTmdbResults(s.results);
  const shown = s.allMine ? mine : mine.slice(0, LIB_HITS);
  const listed = new Set(mine.map((m) => m.id));
  return h("div", {},
    h("section", { class: "wl-section" },
      h("div", { class: "wl-head" }, h("h2", { class: "wl-title", text: "In your library" }), h("span", { class: "micro", text: String(mine.length) })),
      h("ol", { class: "lib-rows" }, shown.map(libraryRow)),
      mine.length > shown.length
        ? h("button", { type: "button", class: "btn btn-sm btn-ghost lib-more", onclick: () => { s.allMine = true; render({ drawer: false }); } }, `Show all ${mine.length}`) : null),
    h("section", { class: "wl-section" },
      h("div", { class: "wl-head" }, h("h2", { class: "wl-title", text: "From TMDB" })),
      renderTmdbResults(s.results.filter((r) => !listed.has(r.id)), true)));
}

function renderTmdbResults(results, haveMine = false) {
  const s = state.search;
  if (s.error) return haveMine ? h("p", { class: "muted", text: s.error }) : emptyState("No signal", s.error);
  if (s.loading && !results.length) return h("p", { class: "loading micro", text: "Tuning…" });
  const addOwn = h("button", { type: "button", class: "btn", dataset: { action: "custom-add" } }, icon("plus"), "Add it yourself");
  if (!results.length) {
    return haveMine ? h("div", { class: "search-foot" }, h("span", { class: "muted", text: "Nothing else on TMDB." }), addOwn)
      : emptyState("No matches", "Try a different spelling — or add it yourself if TMDB doesn't have it.", addOwn);
  }
  return h("div", {},
    h("div", { class: "grid" }, results.map((r) => searchCard(r, state.movies.get(r.id)))),
    h("div", { class: "search-foot" }, h("span", { class: "muted", text: "Can't find it?" }), addOwn));
}

function renderStats() {
  const all = [...state.movies.values()];
  const entries = all.flatMap((m) => m.watchLog.map((e) => ({ ...e, movie: m })));
  const watchedTitles = all.filter((m) => m.watchLog.length || episodesWatched(m)).length;
  const episodes = all.reduce((sum, m) => sum + episodesWatched(m), 0);
  const year = todayISO().slice(0, 4);
  const rated = entries.filter((e) => e.rating);
  const avg = rated.length ? (rated.reduce((s, e) => s + e.rating, 0) / rated.length).toFixed(1) : "—";
  // A film's repeat watches, or a show's extra watch-throughs, count as rewatches.
  // (Finished seasons are a show's history entries, not rewatches.)
  const timesWatched = (m) => (m.mediaType === "tv" ? (m.watchLog.length || episodesWatched(m) ? m.cycle || 1 : 0) : m.watchLog.length);
  const rewatches = all.reduce((sum, m) => sum + Math.max(0, timesWatched(m) - 1), 0);
  const top = all.filter((m) => timesWatched(m) > 1).sort((a, b) => timesWatched(b) - timesWatched(a))[0];
  const pad = (n) => String(n).padStart(2, "0");

  const tv = crtTv([
    ["Watchlist", pad(listFor("watchlist").length)], // same count as the tab
    ["Titles seen", pad(watchedTitles)],
    ["Watches logged", pad(entries.length)],
    ["Rewatches", pad(rewatches)],
    [`In ${year}`, pad(entries.filter((e) => (e.date || "").startsWith(year)).length)],
    ["Avg rating", avg],
    ["Hours watched", formatHours(all)],
    ["Episodes", pad(episodes)],
    ["Most rewatched", top ? `${top.title} ×${timesWatched(top)}` : "—", true],
  ]);

  const recent = entries.sort((a, b) => (b.date || "").localeCompare(a.date || "")).slice(0, 6);
  const recentPanel = h("section", { class: "panel recent" },
    h("span", { class: "micro panel-label", text: "Recent watches" }),
    recent.length
      ? h("ol", { class: "recent-list" }, recent.map((e) =>
          h("li", {},
            h("button", { type: "button", class: "recent-item", dataset: { action: "open", id: e.movie.id } },
              h("span", { class: "mono", text: e.date || "—" }),
              h("span", { class: "recent-title", text: e.movie.title }),
              miniMeter(e.rating)))))
      : h("p", { class: "muted", text: "Nothing logged yet." }));

  const dataPanel = reviewCard();

  const taste = tasteProfile(all, {
    pending: tmdbReady ? metaPending() : 0,
    blocked: Boolean(state.adapter.metaBlocked),
    onGenre: (id) => {
      state.filters.watched = { ...noFilters(), genre: id };
      state.view = "watched";
      render();
      window.scrollTo({ top: 0 });
    },
  });

  return h("div", {},
    h("div", { class: "stats" }, h("div", { class: "stats-hero" }, tv), h("div", { class: "stats-side" }, recentPanel, dataPanel)),
    taste);
}

/** Stats card that opens Year in review. */
function reviewCard() {
  const years = reviewYears(state.movies);
  const year = defaultReviewYear(state.movies);
  const d = yearInReview(state.movies, year);
  const open = (y) => openYearReview(state.movies, y, {
    years,
    onOpenTitle: (id) => { $("#wrapped-dialog").close(); openDrawer({ id }); },
  });
  return h("section", { class: "panel review-card" },
    h("span", { class: "micro panel-label", text: "Year in review" }),
    h("div", { class: "review-card-body" },
      h("span", { class: "review-card-year", text: String(year) }),
      h("p", { class: "muted", text: d.count
        ? `${d.count} dated watch${d.count === 1 ? "" : "es"} so far${d.top[0] ? ` · top rated: ${d.top[0].movie.title}` : ""}.`
        : "Log watches with a date and your year comes together here." })),
    h("button", { type: "button", class: "btn btn-hero", disabled: !years.length, onclick: () => open(year) }, icon("tv"), `Play ${year}`));
}

/**
 * Movies: runtime × watches. TV: episode length × episodes watched, plus whole seasons
 * finished on earlier watch-throughs. Titles without a runtime yet are left out.
 */
function formatHours(movies) {
  const minutes = movies.reduce((sum, m) => {
    if (!m.runtime) return sum;
    if (m.mediaType !== "tv") return sum + m.runtime * m.watchLog.length;
    let eps = episodesWatched(m);
    for (const e of m.watchLog) {
      const x = /^Season (\d+)(?: · rewatch (\d+))?/.exec(e.notes || "");
      if (!x) continue;
      const cycle = x[2] ? Number(x[2]) + 1 : 1;
      if (cycle < (m.cycle || 1)) eps += (m.seasons || []).find((s) => s.n === Number(x[1]))?.c || 0;
    }
    return sum + m.runtime * eps;
  }, 0);
  if (!minutes) return "—";
  const hours = minutes / 60;
  return hours < 10 ? `${hours.toFixed(1)} h` : `${Math.round(hours)} h`;
}

// ---------------------------------------------------------------- batch add

/**
 * Saves batch-add choices. items: [{ id, mediaType, tmdbId, title, posterPath, action: "watchlist"|"watched", rating }].
 * Watched ones get an undated entry; they're returned in `review` for the optional detail pass.
 */
async function applyBatch(items, target = {}) {
  let added = 0, updated = 0, failed = 0;
  const review = [];
  document.body.classList.add("busy");
  for (const it of items) {
    const cur = state.movies.get(it.id);
    const base = cur || {
      id: it.id, mediaType: it.mediaType, tmdbId: it.tmdbId, title: it.title, posterPath: it.posterPath, emoji: it.emoji || null,
      releaseYear: it.mediaType === "custom" && /^\d{4}$/.test(it.year || "") ? Number(it.year) : null,
      customPosterUrl: null, inWatchlist: false, addedDate: todayISO(), watchLog: [],
    };
    let next = it.action === "watchlist"
      ? { ...base, inWatchlist: true }
      : { ...base, inWatchlist: false, watchLog: [...base.watchLog, { date: null, rating: it.rating ?? null, notes: "" }] };
    let tvDone = false;
    if (it.action === "watched" && it.mediaType === "tv") {
      // "Watched" for a show = every aired episode, with each finished season in its history.
      try {
        const withMeta = normalizeMovie({ ...base, ...(Array.isArray(base.seasons) ? {} : await fetchMovieMeta(base)) });
        next = setAllAired({ ...withMeta, inWatchlist: false }, it.rating ?? null);
        tvDone = true;
      } catch (err) {
        console.warn("Couldn't load seasons for", it.id, err);
      }
    }
    const m = normalizeMovie(next);
    try {
      if (!m) throw new Error("invalid");
      if (cur) await state.adapter.updateMovie(m); else await state.adapter.addMovie(m);
      state.movies.set(m.id, m);
      if (cur) updated++; else added++;
      if (it.action === "watched" && !tvDone) review.push({ id: m.id, rating: it.rating ?? null });
    } catch (err) {
      console.error(err);
      failed++;
    }
  }
  document.body.classList.remove("busy");
  let listName = null;
  const savedIds = items.map((it) => it.id).filter((id) => state.movies.has(id));
  if (savedIds.length && (target.listId || target.newListName)) {
    try {
      const list = target.listId ? state.lists.find((l) => l.id === target.listId) : await createList({ name: target.newListName, emoji: "📼" });
      if (list) { await addToList(list.id, savedIds); listName = list.name; }
    } catch (err) {
      console.error(err);
      toast("Movies saved, but adding them to the list failed.", "error");
    }
  }
  render();
  backfillMeta();
  if (failed) toast(`${failed} movie${failed === 1 ? "" : "s"} couldn't be saved.`, "error");
  return { added, updated, failed, review, listName };
}

function startReview(queue) {
  if (!queue.length) return;
  state.review = { queue, i: 0 };
  openDrawer({ id: queue[0].id });
}

function reviewItem(movie) {
  const r = state.review;
  return r && r.queue[r.i]?.id === movie.id ? r.queue[r.i] : null;
}

function nextReview() {
  const r = state.review;
  r.i++;
  if (r.i >= r.queue.length) {
    state.review = null;
    $("#drawer").close();
    toast("Review done");
    return;
  }
  state.drawer = { id: r.queue[r.i].id };
  renderDrawer();
  $("#drawer").scrollTop = 0;
}

/** Replaces the undated entry batch add created with the details entered now. */
async function saveReviewEntry(movie, item, date, rating, notes) {
  if (date && !isValidDate(date)) { toast("That date isn't valid.", "error"); return; }
  const cur = state.movies.get(movie.id);
  const log = [...cur.watchLog];
  let idx = -1;
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i];
    if (e.date === null && e.notes === "" && (e.rating ?? null) === (item.rating ?? null)) { idx = i; break; }
  }
  const entry = { date: date || null, rating: rating ?? null, notes: (notes || "").trim() };
  if (idx >= 0) log[idx] = entry; else log.push(entry);
  await saveMovie({ ...cur, watchLog: log });
  nextReview();
}

// ---------------------------------------------------------------- drawer

function openDrawer(target) {
  state.drawer = target;
  renderDrawer();
  const dlg = $("#drawer");
  if (!dlg.open) dlg.showModal();
}

function drawerMovie() {
  if (!state.drawer) return null;
  if (state.drawer.pending) return state.movies.get(state.drawer.pending.id) || state.drawer.pending;
  return state.movies.get(state.drawer.id) || null;
}

function renderDrawer() {
  const movie = drawerMovie();
  const body = $("#drawer-body");
  if (!movie) { $("#drawer").close(); return; }
  const inLib = state.movies.has(movie.id);
  const n = movie.watchLog.length;
  const logId = `log-${movie.id}`;

  const ed = inLib && state.editing?.id === movie.id ? movie.watchLog[state.editing.idx] || null : null;
  const rv = inLib && !ed ? reviewItem(movie) : null;
  const rating = ratingInput(`${logId}-rating`, ed ? ed.rating : rv ? rv.rating : null);
  // Blank by default: the date is often unknown for older watches, and the picker opens on today anyway.
  const dateInput = h("input", { type: "date", id: `${logId}-date`, max: "2100-12-31" });
  if (ed?.date) dateInput.value = ed.date;
  const notes = h("textarea", { id: `${logId}-notes`, rows: 3, maxlength: 2000, placeholder: "Where, with whom, what stuck with you…" });
  if (ed) notes.value = ed.notes;

  const submit = (e) => {
    e.preventDefault();
    if (ed) saveEditedEntry(movie, state.editing.idx, dateInput.value, rating.value, notes.value).catch(() => {});
    else if (rv) saveReviewEntry(movie, rv, dateInput.value, rating.value, notes.value).catch(() => {});
    else logWatch(movie, dateInput.value, rating.value, notes.value);
  };
  const formLabel = ed ? "Edit watch" : rv ? `Add details · ${state.review.i + 1} of ${state.review.queue.length}` : n ? "Log a rewatch" : "Log a watch";
  const logForm = h("form", { class: `panel log-form${ed ? " is-editing" : ""}`, onsubmit: submit },
    h("span", { class: "micro panel-label", text: formLabel }),
    h("div", { class: "field-row" },
      h("label", { class: "field-label", for: dateInput.id, text: "Date" }),
      h("button", { type: "button", class: "btn btn-xs btn-ghost", text: "Today", onclick: () => { dateInput.value = todayISO(); } })),
    dateInput,
    h("span", { class: "field-label", text: "Rating" }), rating.el,
    h("label", { class: "field-label", for: notes.id, text: "Notes" }), notes,
    ed
      ? h("div", { class: "review-actions" },
          h("button", { type: "button", class: "btn btn-ghost", text: "Cancel", onclick: () => { state.editing = null; renderDrawer(); } }),
          h("button", { type: "submit", class: "btn btn-hero", text: "Save changes" }))
      : rv
      ? h("div", { class: "review-actions" },
          h("button", { type: "button", class: "btn btn-ghost", text: "Skip", onclick: nextReview }),
          h("button", { type: "submit", class: "btn btn-hero" }, state.review.i + 1 < state.review.queue.length ? "Save & next →" : "Save & finish"))
      : h("button", { type: "submit", class: "btn btn-hero btn-block" }, icon("eye"), n ? "Watch again" : "Mark watched"));

  const history = h("section", { class: "screen history" },
    h("div", { class: "screen-head" },
      h("span", { class: "screen-label", text: "Watch history" }),
      h("span", { class: "screen-count", text: !n && episodesWatched(movie) ? `${episodesWatched(movie)} EP` : `×${String(n).padStart(2, "0")}` })),
    n
      ? h("ol", { class: "history-list" }, [...movie.watchLog].reverse().map((e, i) => {
          const idx = n - 1 - i;
          const when = e.date || "unknown date";
          return h("li", { class: `history-item${state.editing?.id === movie.id && state.editing.idx === idx ? " is-editing" : ""}` },
            h("div", { class: "history-row" },
              h("span", { class: "mono", text: e.date || "Date unknown" }),
              movie.mediaType === "tv" ? null : h("span", { class: "screen-tag", text: idx === 0 ? "First watch" : `Rewatch #${idx}` }),
              miniMeter(e.rating),
              h("span", { class: "history-btns" },
                h("button", { type: "button", class: "icon-btn icon-btn-screen", "aria-label": `Edit watch on ${when}`, title: "Edit", onclick: () => startEditEntry(movie, idx) }, icon("pencil")),
                h("button", { type: "button", class: "icon-btn icon-btn-screen", "aria-label": `Delete watch on ${when}`, title: "Delete", onclick: () => deleteEntry(movie, idx) }, icon("trash")))),
            e.notes ? h("p", { class: "history-notes", text: e.notes }) : null);
        }))
      : h("p", { class: "screen-empty", text: movie.mediaType === "tv" ? "Each season you finish is logged here." : "No signal yet — log your first watch." }));

  const tmdbLink = movie.tmdbId
    ? h("a", { href: `https://www.themoviedb.org/${movie.mediaType === "tv" ? "tv" : "movie"}/${movie.tmdbId}`, target: "_blank", rel: "noopener noreferrer", class: "micro link", text: "View on TMDB ↗" })
    : h("span", { class: "micro", text: movie.releaseYear ? `Added by hand · ${movie.releaseYear}` : "Added by hand" });

  const actions = h("div", { class: "drawer-actions" });
  if (inLib) {
    actions.append(
      movie.inWatchlist
        ? h("button", { type: "button", class: "btn btn-sm", onclick: () => removeFromWatchlist(movie) }, icon("x"), "Remove from watchlist")
        : h("button", { type: "button", class: "btn btn-sm", onclick: () => addToWatchlist(movie.id) }, icon("plus"), n ? "Queue a rewatch" : "Add to watchlist"),
      h("button", { type: "button", class: "btn btn-sm btn-danger", onclick: () => removeMovie(movie) }, icon("trash"), "Remove from library"));
  }

  body.replaceChildren(...[
    h("div", { class: "drawer-head" },
      h("span", { class: "micro", text: inLib ? "Now showing" : "Not in library yet" }),
      h("button", { type: "button", class: "icon-btn", "aria-label": "Close", onclick: () => $("#drawer").close() }, icon("x"))),
    h("div", { class: "drawer-hero" },
      h("div", { class: "drawer-poster" },
        posterSlot(posterUrl(movie), { alt: `Poster for ${movie.title}`, lazy: false }),
        inLib ? h("button", { type: "button", class: "icon-btn card-edit", "aria-label": "Edit poster", title: "Edit poster", onclick: () => openPosterEditor(movie.id) }, icon("pencil")) : null),
      h("div", { class: "drawer-title-block" },
        h("h2", { id: "drawer-title", text: movie.title }),
        inLib ? statusLeds(movie) : null,
        inLib ? h("span", { class: "micro", text: `Added ${movie.addedDate}` }) : null,
        tmdbLink)),
    movie.mediaType === "tv" && !ed ? tvPanel(movie) : logForm,
    inLib ? history : null,
    listsSection(movie),
    providersSection(movie),
    relatedSection(movie),
    actions].filter(Boolean));
}

function startEditEntry(movie, idx) {
  state.review = null;
  state.editing = { id: movie.id, idx };
  renderDrawer();
  $("#drawer .log-form")?.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
}

async function saveEditedEntry(movie, idx, date, rating, notes) {
  if (date && !isValidDate(date)) { toast("That date isn't valid.", "error"); return; }
  const cur = state.movies.get(movie.id);
  if (!cur?.watchLog[idx]) { state.editing = null; renderDrawer(); return; }
  const watchLog = cur.watchLog.map((e, i) => i === idx ? { date: date || null, rating: rating ?? null, notes: (notes || "").trim() } : e);
  state.editing = null;
  await saveMovie({ ...cur, watchLog });
  toast("Watch updated");
}

async function logWatch(movie, date, rating, notes) {
  if (date && !isValidDate(date)) { toast("That date isn't valid.", "error"); return; }
  const isNew = !state.movies.has(movie.id);
  const base = isNew ? movie : state.movies.get(movie.id);
  const next = {
    ...base,
    inWatchlist: false,
    watchLog: [...base.watchLog, { date: date || null, rating: rating ?? null, notes: (notes || "").trim() }],
  };
  await saveMovie(next, { isNew });
  if (isNew) state.drawer = { id: movie.id };
  renderDrawer();
  toast(next.watchLog.length > 1 ? `Logged rewatch — watched ${next.watchLog.length}×` : "Marked as watched");
}

async function deleteEntry(movie, idx) {
  const cur = state.movies.get(movie.id);
  const e = cur.watchLog[idx];
  const c = await choose({
    kicker: "Watch history", title: "Delete this watch?", text: e.date ? `The entry from ${e.date} will be removed from the history.` : "This undated entry will be removed from the history.",
    buttons: [{ label: "Cancel", value: "no" }, { label: "Delete", value: "yes", kind: "danger" }],
  });
  if (c !== "yes") return;
  const watchLog = cur.watchLog.filter((_, i) => i !== idx);
  state.editing = null;
  // A film with no watches and not on the watchlist would vanish from both views, so keep it queued.
  await saveMovie({ ...cur, watchLog, inWatchlist: cur.inWatchlist || watchLog.length === 0 });
}

async function removeFromWatchlist(movie) {
  const inAList = state.lists.some((l) => l.items.includes(movie.id));
  if (movie.watchLog.length === 0 && !inAList) return removeMovie(movie);
  await saveMovie({ ...movie, inWatchlist: false });
}

async function removeMovie(movie) {
  const c = await choose({
    kicker: "Library", title: `Remove “${movie.title}”?`,
    text: movie.watchLog.length ? `This deletes it, its ${movie.watchLog.length} logged watch${movie.watchLog.length === 1 ? "" : "es"}, and removes it from any lists.` : "It will be removed from your library and any lists.",
    buttons: [{ label: "Cancel", value: "no" }, { label: "Remove", value: "yes", kind: "danger" }],
  });
  if (c !== "yes") return;
  await deleteMovie(movie.id);
  if ($("#drawer").open) $("#drawer").close();
  toast(`Removed “${movie.title}”`, "info", { label: "Undo", run: () => restoreRemoved(movie.id).catch(() => {}) });
}

// ---------------------------------------------------------------- TV episodes

const seasonCache = new Map(); // `${tmdbId}:${season}` → [{ e, name, airDate }]
let openSeason = null;         // `${id}:${season}` expanded in the drawer
let ratingEp = null;           // `${id}:${season}:${ep}` whose 1–10 picker is open
let notingEp = null;           // `${id}:${season}:${ep}` whose note editor is open
let noteDraft = null;          // { key, text } — survives a redraw of the drawer while typing
const epNotesCache = new Map(); // show id → { "2-6": "text" } | Promise

/** A show's episode notes (one read per show per session). Not-yet-added shows have none. */
function loadEpNotes(movie) {
  if (movie.mediaType !== "tv" || !state.movies.has(movie.id)) return Promise.resolve({});
  const cached = epNotesCache.get(movie.id);
  if (cached) return cached instanceof Promise ? cached : Promise.resolve(cached);
  const p = state.adapter.getEpNotes(movie.id)
    .then((n) => { epNotesCache.set(movie.id, n); return n; })
    .catch((err) => { epNotesCache.delete(movie.id); throw err; });
  epNotesCache.set(movie.id, p);
  return p;
}

/** Notes for drawing now: the map, or null while loading (and starts the load). */
function epNotesNow(movie) {
  const c = epNotesCache.get(movie.id);
  if (c && !(c instanceof Promise)) return c;
  if (!c) loadEpNotes(movie).then(() => { if (!state.editing && $("#drawer").open) renderDrawer(); }, (err) => {
    console.warn("Couldn't load episode notes", err);
    epNotesCache.set(movie.id, {});
    if (err?.code === "permission-denied") toast("Episode notes need the updated Firestore rules — see DEPLOY.md.", "error");
  });
  return null;
}

async function saveEpNote(movie, season, ep, text) {
  const key = `${season}-${ep}`;
  const cur = await loadEpNotes(movie).catch(() => ({}));
  const next = { ...cur };
  const t = text.trim().slice(0, EP_NOTE_MAX);
  if (t) next[key] = t; else delete next[key];
  if (!epNotesFit(next)) { toast("This show's notes are full — shorten some to add more.", "error"); return; }
  epNotesCache.set(movie.id, next);
  notingEp = null;
  noteDraft = null;
  renderDrawer();
  try {
    await state.adapter.saveEpNotes(movie.id, next);
    writePref(NOTES_CHANGED_KEY, "1");
    exportNotes = null; // anything read ahead for an export is out of date now
    toast(t ? `Note saved · ${epLabel(season, ep)}` : "Note deleted");
  } catch (err) {
    console.error(err);
    epNotesCache.set(movie.id, cur);
    renderDrawer();
    toast(err?.code === "permission-denied" ? "Episode notes need the updated Firestore rules — see DEPLOY.md." : "Couldn't save the note.", "error");
  }
}

/** Saves a TV change from the drawer or a card. Works for shows not yet in the library. */
async function tvChange(movie, fn) {
  const cur = state.movies.get(movie.id) || movie;
  const before = cur.watchLog.length;
  let next = fn(cur);
  // Once you've started a show it lives in Up next / Watched, not the plain watchlist.
  if (episodesWatched(next) > 0) next = { ...next, inWatchlist: false };
  const isNew = !state.movies.has(movie.id);
  const saved = await saveMovie(next, { isNew });
  if (isNew && state.drawer?.pending) state.drawer = { id: saved.id };
  if (saved.watchLog.length > before) {
    const e = saved.watchLog.find((x) => !cur.watchLog.some((y) => y.notes === x.notes && y.date === x.date));
    toast(`${e?.notes || "Season"} finished — added to history`);
  }
  return saved;
}

async function plusOne(id) {
  const m = state.movies.get(id);
  const nx = m && upNext(m);
  if (!nx) return;
  await tvChange(m, (cur) => setEpisode(cur, nx.season, nx.ep, true, todayISO()));
  toast(`${m.title} · ${epLabel(nx.season, nx.ep)} watched`, "info", { label: "Rate", run: () => promptRate(id, nx.season, nx.ep) });
}

/** Opens the show's drawer at one episode with its rating picker showing. */
function promptRate(id, season, ep) {
  openSeason = `${id}:${season}`;
  ratingEp = `${id}:${season}:${ep}`;
  if ($("#drawer").open && state.drawer?.id === id) renderDrawer();
  else openDrawer({ id });
  requestAnimationFrame(() => {
    const picker = document.querySelector(".ep-picker");
    picker?.scrollIntoView({ block: "center", behavior: "smooth" });
    picker?.querySelector("button")?.focus({ preventScroll: true });
  });
}

function rateEpisode(movie, season, ep, rating) {
  ratingEp = null;
  return tvChange(movie, (c) => setEpRating(c, season, ep, rating)).catch(() => {});
}

/** Loads the season list for a show that doesn't have it yet (e.g. opened from search). */
async function ensureSeasons(movie) {
  if (Array.isArray(movie.seasons) || metaTried.has(`drawer:${movie.id}`)) return;
  metaTried.add(`drawer:${movie.id}`);
  try {
    const meta = await fetchMovieMeta(movie);
    if (state.movies.has(movie.id)) {
      const next = normalizeMovie({ ...state.movies.get(movie.id), ...meta });
      await state.adapter.updateMovie(next);
      state.movies.set(next.id, next);
    } else if (state.drawer?.pending?.id === movie.id) {
      state.drawer = { pending: normalizeMovie({ ...state.drawer.pending, ...meta }) };
    }
    if (!state.editing) renderDrawer();
  } catch (err) {
    console.warn(err);
  }
}

function tvPanel(movie) {
  if (!Array.isArray(movie.seasons)) {
    ensureSeasons(movie);
    return h("section", { class: "panel tv-panel" },
      h("span", { class: "micro panel-label", text: "Episodes" }),
      h("p", { class: "muted", text: tmdbReady ? "Loading seasons…" : "Seasons need a TMDB token." }));
  }
  const st = tvState(movie);
  const { aired, watched } = totals(movie);
  const nx = upNext(movie);

  let head;
  if (nx) {
    head = h("div", { class: "upnext" },
      h("div", {},
        h("span", { class: "micro", text: st === "notstarted" ? "Start with" : "Up next" }),
        h("strong", { class: "upnext-ep mono", text: epLabel(nx.season, nx.ep) })),
      h("button", { type: "button", class: "btn btn-hero", onclick: () => tvChange(movie, (c) => setEpisode(c, nx.season, nx.ep, true, todayISO()))
        .then(() => toast(`${epLabel(nx.season, nx.ep)} watched`, "info", { label: "Rate", run: () => promptRate(movie.id, nx.season, nx.ep) })).catch(() => {}) },
        icon("eye"), `Watched E${nx.ep}`));
  } else if (st === "caughtup") {
    head = h("p", { class: "upnext-note", text: movie.nextAirDate ? `Caught up · ${epLabel(movie.nextAirSeason, movie.nextAirEpisode)} airs ${whenLabel(movie.nextAirDate).toLowerCase()} (${movie.nextAirDate})` : "Caught up · waiting for new episodes" });
  } else if (st === "finished") {
    head = h("div", { class: "upnext" },
      h("p", { class: "upnext-note", text: movie.cycle > 1 ? `Finished · watch-through ${movie.cycle}` : "Finished — every episode watched" }),
      h("button", { type: "button", class: "btn", onclick: () => tvChange(movie, startRewatch).catch(() => {}) }, "Start rewatch"));
  } else {
    head = h("p", { class: "upnext-note", text: movie.releaseDate ? `Premieres ${movie.releaseDate}` : "No episodes have aired yet" });
  }

  const seasons = seasonsOf(movie).map((s) => seasonRow(movie, s));
  return h("section", { class: "panel tv-panel" },
    h("span", { class: "micro panel-label", text: movie.cycle > 1 ? `Episodes · rewatch ${movie.cycle - 1}` : "Episodes" }),
    h("p", { class: "tv-count mono", text: `${watched}/${aired} aired episodes watched` }),
    head,
    seasons.length ? h("ol", { class: "season-list" }, seasons) : h("p", { class: "muted", text: "TMDB has no seasons for this show yet." }),
    topEpisodes(movie),
    aired > watched
      ? h("button", { type: "button", class: "btn btn-sm btn-ghost", onclick: () => tvChange(movie, (c) => setAllAired(c)).catch(() => {}) }, "Mark every aired episode watched")
      : null);
}

/** "Your top episodes": the 5 best-rated, once at least 3 episodes have a rating. */
function topEpisodes(movie) {
  const rated = ratedEpisodes(movie);
  if (rated.length < 3) return null;
  const avg = showEpisodeAvg(movie);
  return h("div", { class: "top-eps" },
    h("div", { class: "rel-head" },
      h("span", { class: "micro", text: "Your top episodes" }),
      h("span", { class: "micro", text: `${rated.length} rated · avg ${avg}` })),
    h("ol", { class: "top-eps-list" }, rated.slice(0, 5).map((x) => {
      const name = seasonCache.get(`${movie.tmdbId}:${x.season}`)?.find((i) => i.e === x.ep)?.name;
      return h("li", {},
        h("button", { type: "button", class: "top-ep", onclick: () => promptRate(movie.id, x.season, x.ep) },
          h("span", { class: "mono top-ep-label", text: epLabel(x.season, x.ep) }),
          h("span", { class: "top-ep-name", text: name || "" }),
          h("span", { class: "mono top-ep-score", text: String(x.rating) })));
    })));
}

function seasonRow(movie, s) {
  const key = `${movie.id}:${s.n}`;
  const open = openSeason === key;
  const aired = airedIn(movie, s.n);
  const watched = watchedIn(movie, s.n);
  const bar = h("span", { class: "ep-bar", "aria-hidden": "true" });
  for (let e = 1; e <= s.c; e++) {
    bar.append(h("span", { class: isWatched(movie, s.n, e) ? "on" : isAired(movie, s.n, e) ? "" : "future" }));
  }
  const li = h("li", { class: `season${open ? " is-open" : ""}` },
    h("button", { type: "button", class: "season-head", "aria-expanded": String(open), onclick: () => { openSeason = open ? null : key; renderDrawer(); } },
      h("span", { class: "season-name", text: `Season ${s.n}` }),
      h("span", { class: "season-count mono", text: aired < s.c ? `${watched}/${aired} · ${s.c - aired} upcoming` : `${watched}/${s.c}` }),
      seasonAvg(movie, s.n) !== null ? h("span", { class: "season-avg mono", title: "Average of your episode ratings", text: `avg ${seasonAvg(movie, s.n)}` }) : null,
      bar));
  if (open) li.append(seasonBody(movie, s, aired, watched));
  return li;
}

function seasonBody(movie, s, aired, watched) {
  const inLib = state.movies.has(movie.id);
  const notes = inLib ? epNotesNow(movie) : {};
  const cacheKey = `${movie.tmdbId}:${s.n}`;
  const eps = seasonCache.get(cacheKey);
  if (!eps && !seasonCache.has(`${cacheKey}:loading`)) {
    seasonCache.set(`${cacheKey}:loading`, true);
    fetchSeason(movie.tmdbId, s.n)
      .then((list) => { seasonCache.set(cacheKey, list); if (!state.editing) renderDrawer(); })
      .catch((err) => console.warn(err))
      .finally(() => seasonCache.delete(`${cacheKey}:loading`));
  }
  const rows = [];
  for (let e = 1; e <= s.c; e++) {
    const info = eps?.find((x) => x.e === e);
    const airedEp = isAired(movie, s.n, e);
    const id = `ep-${movie.id}-${s.n}-${e}`;
    const cb = h("input", { type: "checkbox", id, checked: isWatched(movie, s.n, e), disabled: !airedEp });
    cb.addEventListener("change", () => tvChange(movie, (c) => setEpisode(c, s.n, e, cb.checked, todayISO())).catch(() => {}));
    const rKey = `${movie.id}:${s.n}:${e}`;
    const r = epRating(movie, s.n, e);
    const picking = ratingEp === rKey;
    const watchedEp = isWatched(movie, s.n, e);
    const note = notes?.[`${s.n}-${e}`] || "";
    const noting = notingEp === rKey;
    rows.push(h("li", { class: "ep-item" },
      h("label", { class: `ep-row${airedEp ? "" : " is-future"}`, for: id }, cb,
        h("span", { class: "ep-num mono", text: `E${e}` }),
        h("span", { class: "ep-name", text: info?.name || (eps ? "" : "…") }),
        h("span", { class: "ep-date mono", text: !airedEp && info?.airDate ? info.airDate : "" })),
      watchedEp || r
        ? h("button", {
            type: "button", class: `ep-rate mono${r ? " is-rated" : ""}`, "aria-expanded": String(picking),
            "aria-label": r ? `E${e} rated ${r} of 10 — change` : `Rate E${e}`,
            onclick: () => { ratingEp = picking ? null : rKey; notingEp = null; renderDrawer(); },
          }, r ? String(r) : "Rate")
        : null,
      inLib && notes && (note || noting)
        ? h("button", {
            type: "button", class: `icon-btn ep-note-btn${note ? " has-note" : ""}`, "aria-expanded": String(noting),
            "aria-label": note ? `Edit note for E${e}` : `Add a note to E${e}`, title: note ? "Edit note" : "Add note",
            onclick: () => { notingEp = noting ? null : rKey; ratingEp = null; renderDrawer(); if (!noting) focusNoteEditor(); },
          }, icon("pencil"))
        : null,
      note && !noting ? h("p", { class: "ep-note", text: note }) : null,
      picking ? epPicker(movie, s.n, e, r, inLib && notes && !note ? () => { notingEp = rKey; ratingEp = null; renderDrawer(); focusNoteEditor(); } : null) : null,
      noting ? epNoteEditor(movie, s.n, e, note) : null));
  }
  return h("div", { class: "season-body" },
    h("div", { class: "season-actions" },
      aired > watched
        ? h("button", { type: "button", class: "btn btn-xs btn-hero", onclick: () => tvChange(movie, (c) => setSeason(c, s.n, true, null)).catch(() => {}) }, `Mark season ${s.n} watched`)
        : null,
      watched
        ? h("button", { type: "button", class: "btn btn-xs btn-ghost", onclick: () => tvChange(movie, (c) => setSeason(c, s.n, false)).catch(() => {}) }, "Clear season")
        : null),
    h("ol", { class: "ep-list" }, rows));
}

function focusNoteEditor() {
  requestAnimationFrame(() => {
    const ta = document.querySelector(".ep-note-editor textarea");
    if (!ta) return;
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(ta.value.length, ta.value.length);
    ta.scrollIntoView({ block: "center", behavior: "smooth" });
  });
}

function epNoteEditor(movie, season, ep, current) {
  const id = `epnote-${movie.id}-${season}-${ep}`;
  const key = `${movie.id}:${season}:${ep}`;
  const ta = h("textarea", { id, rows: 3, maxlength: EP_NOTE_MAX, placeholder: "What stood out in this episode…" });
  ta.value = noteDraft?.key === key ? noteDraft.text : current;
  ta.addEventListener("input", () => { noteDraft = { key, text: ta.value }; });
  const count = h("span", { class: "micro ep-note-count", text: `${ta.value.length}/${EP_NOTE_MAX}` });
  ta.addEventListener("input", () => { count.textContent = `${ta.value.length}/${EP_NOTE_MAX}`; });
  return h("form", { class: "ep-note-editor", onsubmit: (e) => { e.preventDefault(); saveEpNote(movie, season, ep, ta.value).catch(() => {}); } },
    h("label", { class: "sr-only", for: id, text: `Note for ${epLabel(season, ep)}` }),
    ta,
    h("div", { class: "ep-note-actions" },
      count,
      current ? h("button", { type: "button", class: "btn btn-xs btn-ghost", text: "Delete", onclick: () => saveEpNote(movie, season, ep, "").catch(() => {}) }) : null,
      h("button", { type: "button", class: "btn btn-xs btn-ghost", text: "Cancel", onclick: () => { notingEp = null; noteDraft = null; renderDrawer(); } }),
      h("button", { type: "submit", class: "btn btn-xs btn-hero", text: "Save" })));
}

/** 1–10 buttons for one episode, plus Clear when it's rated. */
function epPicker(movie, season, ep, current, addNote = null) {
  return h("div", { class: "ep-picker", role: "group", "aria-label": `Rate ${epLabel(season, ep)} from 1 to 10` },
    Array.from({ length: 10 }, (_, i) => i + 1).map((n) => h("button", {
      type: "button", class: `ep-pick mono${n === current ? " on" : ""}`, "aria-pressed": String(n === current),
      onclick: () => rateEpisode(movie, season, ep, n), text: String(n),
    })),
    current || addNote
      ? h("div", { class: "ep-picker-extra" },
          addNote ? h("button", { type: "button", class: "btn btn-xs btn-ghost", onclick: addNote }, icon("pencil"), "Add note") : null,
          current ? h("button", { type: "button", class: "btn btn-xs btn-ghost", onclick: () => rateEpisode(movie, season, ep, null), text: "Clear rating" }) : null)
      : null);
}

// ---------------------------------------------------------------- where to watch (drawer)

const providerCache = new Map(); // movie id → result | null | Promise

/** Calls `load` once the element scrolls near view inside the drawer (or right away). */
function whenVisible(el, load) {
  if (!("IntersectionObserver" in window)) { load(); return; }
  const io = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) { io.disconnect(); load(); }
  }, { root: $("#drawer"), rootMargin: "200px" });
  io.observe(el);
}

/**
 * Where to watch in your region: Stream / Rent / Buy logos from TMDB (JustWatch data).
 * Loaded on scroll, cached for the session, never saved to Firestore.
 */
function providersSection(movie) {
  if (movie.mediaType === "custom" || !movie.tmdbId || !tmdbReady) return null;
  const region = userRegion();
  if (!region) return null;
  const section = h("section", { class: "providers", "aria-label": "Where to watch" });
  const cached = providerCache.get(movie.id);
  if (cached !== undefined && !(cached instanceof Promise)) {
    fillProviders(section, cached, region);
    return section;
  }
  section.append(h("span", { class: "micro", text: "Where to watch…" }));
  whenVisible(section, () => {
    let p = providerCache.get(movie.id);
    if (!(p instanceof Promise)) {
      p = fetchProviders(movie, region)
        .then((data) => { providerCache.set(movie.id, data); recordAvailability(movie.id, region, data); return data; })
        .catch((err) => { providerCache.delete(movie.id); throw err; });
      providerCache.set(movie.id, p);
    }
    p.then((data) => { if (section.isConnected) fillProviders(section, data, region); })
      .catch(() => { if (section.isConnected) section.replaceChildren(h("p", { class: "muted", text: "Couldn't load where to watch." })); });
  });
  return section;
}

function regionLabel(code) {
  try { return new Intl.DisplayNames(undefined, { type: "region" }).of(code) || code; } catch { return code; }
}

function fillProviders(section, data, region) {
  const head = h("div", { class: "rel-head" },
    h("span", { class: "micro", text: `Where to watch in ${regionLabel(region)}` }),
    data?.link ? h("a", { class: "micro link", href: data.link, target: "_blank", rel: "noopener noreferrer", text: "All options ↗" }) : null);
  // Your services first in the Stream row, and highlighted.
  const mine = new Set(state.settings.services);
  const stream = data ? [...data.stream].sort((a, b) => mine.has(b.id) - mine.has(a.id)) : [];
  const groups = data ? [["Stream", stream], ["Rent", data.rent], ["Buy", data.buy]].filter(([, list]) => list.length) : [];
  const credit = h("p", { class: "provider-credit" }, "Availability by ",
    h("a", { href: "https://www.justwatch.com/", target: "_blank", rel: "noopener noreferrer", text: "JustWatch" }), " via TMDB.");
  if (!groups.length) {
    section.replaceChildren(head, h("p", { class: "muted", text: "Not available to stream, rent or buy here right now." }), credit);
    return;
  }
  section.replaceChildren(head,
    ...groups.map(([label, list]) => h("div", { class: "provider-group" },
      h("span", { class: "provider-label mono", text: label }),
      h("ul", { class: "provider-list" }, list.slice(0, 10).map((p) => h("li", {},
        h(data.link ? "a" : "span", {
          class: `provider${label === "Stream" && mine.has(p.id) ? " provider-mine" : ""}`, title: mine.has(p.id) && label === "Stream" ? `${p.name} — one of your services` : p.name,
          ...(data.link ? { href: data.link, target: "_blank", rel: "noopener noreferrer" } : {}),
        },
          p.logo ? h("img", { src: `https://image.tmdb.org/t/p/w92${p.logo}`, alt: "", loading: "lazy", referrerpolicy: "no-referrer" }) : h("span", { class: "provider-initial", text: p.name.slice(0, 1) }),
          h("span", { class: "provider-name", text: p.name }))))))),
    credit);
}

// ---------------------------------------------------------------- related titles (drawer)

const relatedCache = new Map(); // movie id → { collection, more } | Promise

/**
 * "Part of the … collection" and "More like this" rows. Loaded from TMDB only when the section
 * scrolls into view, cached for the session, and never saved to Firestore. The section fills
 * itself in place, so it never resets a form in the drawer.
 */
function relatedSection(movie) {
  if (movie.mediaType === "custom" || !movie.tmdbId || !tmdbReady) return null;
  const section = h("section", { class: "related", "aria-label": "Related titles" });
  const cached = relatedCache.get(movie.id);
  if (cached && !(cached instanceof Promise)) {
    fillRelated(section, movie, cached);
    return section;
  }
  section.append(h("p", { class: "muted micro", text: "More like this…" }));
  const load = () => {
    let p = relatedCache.get(movie.id);
    if (!p) {
      p = fetchRelated(movie).then((data) => { relatedCache.set(movie.id, data); return data; })
        .catch((err) => { relatedCache.delete(movie.id); throw err; });
      relatedCache.set(movie.id, p);
    }
    p.then((data) => { if (section.isConnected) fillRelated(section, movie, data); })
      .catch(() => { if (section.isConnected) section.replaceChildren(h("p", { class: "muted", text: "Couldn't load related titles." })); });
  };
  if ("IntersectionObserver" in window) {
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) { io.disconnect(); load(); }
    }, { root: $("#drawer"), rootMargin: "200px" });
    io.observe(section);
  } else {
    load();
  }
  return section;
}

function fillRelated(section, movie, { collection, more }) {
  const rows = [];
  if (collection) {
    const seen = collection.parts.filter((p) => isSeen(state.movies.get(p.id))).length;
    rows.push(relatedRow(`Part of ${collection.name}`, `${seen} of ${collection.parts.length} watched`, collection.parts, movie, section));
  }
  if (more.length) rows.push(relatedRow("More like this", null, more, movie, section));
  if (!rows.length) { section.replaceChildren(); return; }
  section.replaceChildren(...rows);
}

function isSeen(m) {
  return Boolean(m && (m.watchLog.length || episodesWatched(m)));
}

function relatedRow(title, sub, items, current, section) {
  return h("div", { class: "rel-row" },
    h("div", { class: "rel-head" },
      h("span", { class: "micro", text: title }),
      sub ? h("span", { class: "micro rel-sub", text: sub }) : null),
    h("ol", { class: "rel-strip" }, items.map((r) => relatedTile(r, current, section))));
}

function relatedTile(r, current, section) {
  const lib = state.movies.get(r.id);
  const seen = isSeen(lib);
  const isThis = r.id === current.id;
  const open = () => {
    if (isThis) return;
    openDrawer(lib ? { id: r.id } : { pending: fromResult(r) });
    $("#drawer").scrollTop = 0;
  };
  const add = async (e) => {
    e.stopPropagation();
    await saveMovie(fromResult(r, { inWatchlist: true }), { isNew: true });
    toast(`Added “${r.title}” to your watchlist`);
    fillRelated(section, current, relatedCache.get(current.id));
  };
  return h("li", { class: `rel-tile${seen ? " is-seen" : ""}${isThis ? " is-this" : ""}` },
    h("button", { type: "button", class: "rel-open", onclick: open, "aria-label": `${r.title}${r.year ? ` (${r.year})` : ""}${isThis ? ", this title" : seen ? ", watched" : lib ? ", in your library" : ""}`, disabled: isThis },
      posterSlot(r.posterPath ? `https://image.tmdb.org/t/p/w185${r.posterPath}` : null, { emoji: lib?.emoji }),
      r.mediaType === "tv" ? h("span", { class: "kind-badge", text: "TV" }) : null,
      seen ? h("span", { class: "rel-check", "aria-hidden": "true", text: "✓" }) : null,
      h("span", { class: "rel-title", text: r.title }),
      h("span", { class: "rel-year mono", text: isThis ? "This one" : seen ? "Seen" : lib ? "In library" : r.year || "TBA" })),
    !lib && !isThis
      ? h("button", { type: "button", class: "icon-btn rel-add", "aria-label": `Add ${r.title} to watchlist`, title: "Add to watchlist", onclick: (e) => add(e).catch(() => {}) }, icon("plus"))
      : null);
}

// ---------------------------------------------------------------- settings

// Countries offered in Settings → Region (TMDB's watch-provider regions); names come from the phone.
const REGIONS = ("AE AR AT AU BE BG BR CA CH CL CO CZ DE DK EC EE EG ES FI FR GB GR HK HR HU ID IE IL IN IS IT JP KR LT LV " +
  "MA MX MY NL NO NZ PE PH PK PL PT RO RS RU SA SE SG SI SK TH TR TW UA US UY VE VN ZA").split(" ");

function regionName(code) {
  try { return new Intl.DisplayNames(undefined, { type: "region" }).of(code) || code; } catch { return code; }
}

function applySettings(next) {
  state.settings = {
    region: next?.region || null,
    thaiOriginals: next?.thaiOriginals === true,
    services: Array.isArray(next?.services) ? next.services : [],
  };
  setRegionOverride(state.settings.region);
  setThaiOriginals(state.settings.thaiOriginals);
}

/** Saves settings (cloud when signed in, plus this device), then refreshes what depends on them. */
async function saveSettings(patch) {
  const prev = state.settings;
  const next = { ...prev, ...patch };
  applySettings(next);
  await localStorageAdapter.saveSettings(next);
  if (state.adapter.name === "firestore") {
    try {
      await state.adapter.saveSettings(next);
    } catch (err) {
      console.error(err);
      toast(err?.code === "permission-denied" ? "Saved on this device. Publish the updated Firestore rules to sync settings." : "Saved on this device only.", "error");
    }
  }
  const today = todayISO();
  if (prev.region !== next.region) {
    // Release dates and streaming options are per country.
    providerCache.clear();
    for (const m of state.movies.values()) {
      if (m.mediaType === "custom") continue;
      if (m.inWatchlist || m.mediaType === "tv" || (m.releaseDate && m.releaseDate >= addDays(today, -30))) { forceMeta.add(m.id); metaTried.delete(m.id); }
    }
  }
  if (prev.region !== next.region && $("#settings-dialog").open) renderSettings(); // service list is per country
  if (String(prev.services) !== String(next.services)) {
    state.discover.lastAuto = 0; // let Discover fetch the "On your services" row right away
    if (!next.services.length) state.svcOnly = false;
  }
  if (prev.thaiOriginals !== next.thaiOriginals) {
    for (const m of state.movies.values()) if (m.origLang === "th") { forceMeta.add(m.id); metaTried.delete(m.id); }
    relatedCache.clear();
  }
  render({ drawer: false });
  backfillMeta();
}

function openSettings() {
  prefetchExportNotes();
  renderSettings();
  const dlg = $("#settings-dialog");
  if (!dlg.open) dlg.showModal();
}

function renderSettings() {
  const auto = autoRegion();
  const select = h("select", { id: "set-region", "aria-describedby": "set-region-hint" },
    h("option", { value: "", text: `Automatic${auto ? ` — ${regionName(auto)}` : ""}` }),
    REGIONS.map((c) => ({ c, n: regionName(c) })).sort((a, b) => a.n.localeCompare(b.n))
      .map(({ c, n }) => h("option", { value: c, text: n })));
  select.value = state.settings.region || "";
  select.addEventListener("change", () => saveSettings({ region: select.value || null }).catch(() => {}));

  const thai = h("input", { type: "checkbox", id: "set-thai", checked: state.settings.thaiOriginals });
  thai.addEventListener("change", () => saveSettings({ thaiOriginals: thai.checked }).catch(() => {}));

  const theme = document.documentElement.dataset.theme;
  const swatches = h("div", { class: "themes", role: "radiogroup", "aria-label": "Theme" },
    [["marquee", "Marquee (dark)"], ["matinee", "Matinee"], ["arcade", "Arcade"], ["drivein", "Drive-in"]].map(([key, label]) =>
      h("label", { class: "theme-pick" },
        h("button", { type: "button", class: "swatch", role: "radio", "aria-checked": String(theme === key), "aria-label": `${label} theme`, dataset: { themePick: key } }),
        h("span", { text: label }))));

  const last = readPref(LAST_EXPORT_KEY);
  const days = last ? daysBetween(last, todayISO()) : null;
  const every = readPref(BACKUP_EVERY_KEY) || DEFAULT_INTERVAL;
  const backupEvery = h("select", { id: "set-backup", onchange: (e) => {
    writePref(BACKUP_EVERY_KEY, e.target.value);
    render({ drawer: false });
  } }, INTERVALS.map(([value, label]) => h("option", { value, selected: value === every, text: label })));
  const signedIn = Boolean(state.owner);
  const synced = state.adapter.name === "firestore";

  $("#settings-body").replaceChildren(
    h("div", { class: "drawer-head" },
      h("span", { class: "micro", text: "Late Show" }),
      h("button", { type: "button", class: "icon-btn", "aria-label": "Close settings", onclick: () => $("#settings-dialog").close() }, icon("x"))),
    h("h2", { id: "settings-title", class: "settings-title", text: "Settings" }),

    h("section", { class: "panel set-section" },
      h("span", { class: "micro panel-label", text: "Region" }),
      h("label", { class: "field-label", for: "set-region", text: "Country" }), select,
      h("p", { class: "hint", id: "set-region-hint", text: "Used for release dates, Coming soon, Where to watch and Discover." + (synced ? " Synced to your account." : "") })),

    servicesSection(),

    h("section", { class: "panel set-section" },
      h("span", { class: "micro panel-label", text: "Language" }),
      h("label", { class: "check-row", for: "set-thai" }, thai,
        h("span", {}, h("strong", { text: "Thai films & shows in Thai" }),
          h("span", { class: "hint", text: " — original Thai titles and Thai posters (when TMDB has one). Everything else stays in English." })))),

    h("section", { class: "panel set-section" },
      h("span", { class: "micro panel-label", text: "Appearance" }),
      swatches),

    h("section", { class: "panel set-section" },
      h("span", { class: "micro panel-label", text: "Data" }),
      h("div", { class: "row" },
        h("button", { type: "button", class: "btn", dataset: { action: "export" } }, icon("share"), "Export"),
        h("button", { type: "button", class: "btn", dataset: { action: "import" } }, icon("tray"), "Import")),
      h("p", { class: "hint", text: days === null ? "Not exported from this device yet — export now and then to keep a backup file." : days === 0 ? "Last exported today." : `Last exported ${days} day${days === 1 ? "" : "s"} ago.` }),
      h("label", { class: "field-label", for: "set-backup", text: "Remind me to export" }),
      backupEvery,
      h("p", { class: "hint", text: "Shown on the Watchlist, and only when something has changed. Set separately on each device." })),

    removedSection(),

    h("section", { class: "panel set-section" },
      h("span", { class: "micro panel-label", text: "Account" }),
      h("p", { text: signedIn ? `Signed in as ${state.owner.email} — your library syncs to the cloud.` : "Local mode — your library is saved in this browser only." }),
      ownerModeAvailable()
        ? h("button", { type: "button", class: `btn ${signedIn ? "btn-ghost" : "btn-hero"}`, onclick: () => { $("#settings-dialog").close(); onOwnerButton(); } }, signedIn ? "Sign out" : "Owner sign-in")
        : null),

    h("section", { class: "set-about" },
      h("p", { class: "hint" }, "Movie and TV data from ", h("a", { href: "https://www.themoviedb.org/", target: "_blank", rel: "noopener noreferrer", text: "TMDB" }),
        ". This product uses the TMDB API but is not endorsed or certified by TMDB. Streaming availability by ",
        h("a", { href: "https://www.justwatch.com/", target: "_blank", rel: "noopener noreferrer", text: "JustWatch" }), ".")));
}

// ---------------------------------------------------------------- backup reminder (this device)

function backupNeeded() {
  // Wait for the real library: the start-up snapshot can be a little out of date.
  if (state.booting || state.adapter.deferred) return null;
  const date = readPref(LAST_EXPORT_KEY);
  return backupDue({
    movies: [...state.movies.values()], lists: state.lists,
    last: date ? { date, print: readPref(EXPORT_PRINT_KEY) } : null,
    snoozedOn: readPref(BACKUP_SNOOZE_KEY),
    interval: readPref(BACKUP_EVERY_KEY) || DEFAULT_INTERVAL,
    notesChanged: readPref(NOTES_CHANGED_KEY) === "1",
    today: todayISO(),
  });
}

/** The reminder at the top of the Watchlist, or null when no backup is due. */
function backupCard() {
  const due = backupNeeded();
  if (!due) return null;
  // Read the notes ahead, so the tap can save the file at once (iOS drops downloads that start late).
  if (!exportNotes) prefetchExportNotes();
  const n = state.movies.size;
  const text = due.never ? `Your ${n} titles have never been exported from this device.`
    : `Your last export from this device was ${due.days} days ago${due.added ? `, and you've added ${due.added} title${due.added === 1 ? "" : "s"} since` : ""}.`;
  return h("section", { class: "panel backup-card", "aria-label": "Backup reminder" },
    h("span", { class: "micro panel-label", text: "Backup" }),
    h("p", { text }),
    h("div", { class: "backup-actions" },
      h("button", { type: "button", class: "btn btn-sm btn-ghost", text: "Later", onclick: () => {
        writePref(BACKUP_SNOOZE_KEY, todayISO());
        render({ drawer: false });
        toast("I'll remind you in a week");
      } }),
      h("button", { type: "button", class: "btn btn-sm btn-hero", dataset: { action: "export" } }, icon("share"), "Export backup")));
}

const POPULAR_SERVICES = 18;

function servicesSection() {
  const region = userRegion();
  const sec = h("section", { class: "panel set-section", "aria-labelledby": "set-svc-label" },
    h("span", { class: "micro panel-label", id: "set-svc-label", text: "My streaming services" }));
  if (!tmdbReady || !region) {
    sec.append(h("p", { class: "hint", text: !tmdbReady ? "Needs a TMDB token." : "Pick a country above first." }));
    return sec;
  }
  const catalog = catalogFor(region);
  if (!catalog) {
    sec.append(h("p", { class: "hint", text: "Loading services…" }));
    loadCatalog(region)
      .then(() => { if ($("#settings-dialog").open) renderSettings(); })
      .catch(() => { if (sec.isConnected) sec.querySelector(".hint").textContent = "Couldn't load services. Check your connection."; });
    return sec;
  }
  const mine = new Set(state.settings.services);
  const shown = state.showAllServices ? catalog : catalog.filter((p, i) => i < POPULAR_SERVICES || mine.has(p.id));
  const chips = h("div", { class: "svc-grid", role: "group", "aria-label": "Your streaming services" },
    shown.map((p) => {
      const b = h("button", { type: "button", class: "svc-pick", "aria-pressed": String(mine.has(p.id)), title: p.name },
        p.logo ? h("img", { src: `https://image.tmdb.org/t/p/w92${p.logo}`, alt: "", loading: "lazy", referrerpolicy: "no-referrer" })
          : h("span", { class: "svc-initial", text: p.name.slice(0, 1) }),
        h("span", { class: "svc-pick-name", text: p.name }));
      b.addEventListener("click", () => {
        const on = b.getAttribute("aria-pressed") !== "true";
        b.setAttribute("aria-pressed", String(on));
        const ids = state.settings.services.filter((x) => x !== p.id);
        if (on) ids.push(p.id);
        saveSettings({ services: ids }).catch(() => {});
        const count = sec.querySelector(".svc-count");
        if (count) count.textContent = countText(ids.length);
      });
      return b;
    }));
  const countText = (n) => n ? `${n} selected — marked on Watchlist cards, and an \u201cOn your services\u201d row in Discover.` : "Tap the ones you pay for (or watch free).";
  sec.append(...[
    chips,
    catalog.length > POPULAR_SERVICES
      ? h("button", { type: "button", class: "btn btn-sm btn-ghost", onclick: () => { state.showAllServices = !state.showAllServices; renderSettings(); } },
        state.showAllServices ? "Show popular only" : `Show all ${catalog.length}`)
      : null,
    h("p", { class: "hint svc-count", text: countText(mine.size) }),
    h("p", { class: "hint", text: `Services available in ${regionLabel(region)}. Availability by JustWatch via TMDB.` }),
  ].filter(Boolean));
  return sec;
}

// ---------------------------------------------------------------- discover

function discoverView() {
  const d = state.discover;
  if (!d.data) d.data = cachedSources();
  // Auto-refresh at most every 10 minutes, even if the cache can't be saved on this device.
  if (!d.loading && tmdbReady && !cacheIsFresh(state.movies, state.settings.services) && Date.now() - (d.lastAuto || 0) > 600000) {
    d.lastAuto = Date.now();
    refreshDiscover();
  }
  if (!tmdbReady) return emptyState("No signal", "Discover needs a TMDB token.");
  return renderDiscover(d.data, state.movies, new Set(state.prefs.hidden), state.sort.discover, {
    loading: d.loading,
    error: d.error,
    refresh: () => refreshDiscover(),
    open: (r) => openDrawer({ pending: fromResult(r) }),
    add: (r) => saveMovie(fromResult(r, { inWatchlist: true }), { isNew: true })
      .then((m) => toast(`Added “${r.title}” to your watchlist`, "info", { label: "Undo", run: () => {
        if (state.movies.get(m.id)?.watchLog.length || episodesWatched(state.movies.get(m.id) || m)) return; // already logged: keep it
        if (state.movies.has(m.id)) deleteMovie(m.id).catch(() => {});
      } })).catch(() => {}),
    hide: (r) => hideTitle(r).catch(() => {}),
    services: myServiceList(),
  });
}

async function refreshDiscover() {
  const d = state.discover;
  if (d.loading) return;
  d.loading = true;
  d.error = null;
  if (state.view === "discover" && !state.search.query) render({ drawer: false });
  try {
    d.data = await refreshSources(state.movies, state.settings.services);
  } catch (err) {
    console.error(err);
    d.error = "Couldn't reach TMDB. Try ↻ Refresh in a moment.";
  } finally {
    d.loading = false;
    if (state.view === "discover" && !state.search.query) render({ drawer: false });
  }
}

/** "Not interested": hide from Discover (synced) — also stops it being recommended again. */
async function hideTitle(r) {
  const prev = state.prefs;
  state.prefs = { hidden: [...prev.hidden.filter((x) => x !== r.id), r.id] };
  render({ drawer: false });
  try {
    await state.adapter.savePrefs(state.prefs);
    toast(`Won't suggest “${r.title}” again`, "info", { label: "Undo", run: () => {
      state.prefs = { hidden: state.prefs.hidden.filter((x) => x !== r.id) };
      render({ drawer: false });
      state.adapter.savePrefs(state.prefs).catch(() => toast("Couldn't save that.", "error"));
    } });
  } catch (err) {
    console.error(err);
    state.prefs = prev;
    render({ drawer: false });
    toast(err?.code === "permission-denied" ? "Not interested needs the updated Firestore rules — see DEPLOY.md." : "Couldn't save that.", "error");
  }
}

// ---------------------------------------------------------------- lists

async function saveList(list) {
  const l = normalizeList(list);
  if (!l) throw new Error("Invalid list");
  try {
    await state.adapter.saveList(l);
  } catch (err) {
    console.error(err);
    toast(err?.code === "permission-denied" ? "Lists need the updated Firestore rules — see DEPLOY.md." : "Couldn't save the list.", "error");
    throw err;
  }
  const i = state.lists.findIndex((x) => x.id === l.id);
  if (i >= 0) state.lists[i] = l; else state.lists.push(l);
  return l;
}

async function createList(fields) {
  return saveList({ id: newId("l"), items: [], createdDate: todayISO(), ...fields });
}

async function newListFlow() {
  const f = await listForm();
  if (!f) return null;
  const l = await createList(f);
  toast(`Created “${l.name}”`);
  return l;
}

async function editListFlow(id) {
  const cur = state.lists.find((l) => l.id === id);
  if (!cur) return;
  const f = await listForm(cur);
  if (!f) return;
  await saveList({ ...cur, ...f });
  render();
}

async function deleteListFlow(id) {
  const cur = state.lists.find((l) => l.id === id);
  if (!cur) return;
  const c = await choose({
    kicker: "Lists", title: `Delete “${cur.name}”?`,
    text: "Only the list is deleted — the titles stay in your library.",
    buttons: [{ label: "Cancel", value: "no" }, { label: "Delete list", value: "yes", kind: "danger" }],
  });
  if (c !== "yes") return;
  await state.adapter.removeList(id);
  state.lists = state.lists.filter((l) => l.id !== id);
  state.listId = null;
  render();
  toast("List deleted");
}

async function addToList(listId, ids) {
  const cur = state.lists.find((l) => l.id === listId);
  if (!cur) return;
  await saveList({ ...cur, items: [...cur.items, ...ids.filter((id) => !cur.items.includes(id))] });
}

async function removeFromList(listId, movieId) {
  const cur = state.lists.find((l) => l.id === listId);
  if (!cur) return;
  await saveList({ ...cur, items: cur.items.filter((x) => x !== movieId) });
  const m = state.movies.get(movieId);
  render();
  // A title that's now in no list, not queued and never watched would be invisible everywhere.
  if (m && !m.inWatchlist && !m.watchLog.length && !state.lists.some((l) => l.items.includes(movieId))) {
    const c = await choose({
      kicker: "Library", title: `Keep “${m.title}”?`,
      text: "It isn't on your watchlist, in any list, or watched.",
      buttons: [{ label: "Remove it", value: "remove", kind: "danger" }, { label: "Move to watchlist", value: "keep", kind: "hero" }],
    });
    if (c === "keep") await saveMovie({ ...m, inWatchlist: true });
    else if (c === "remove") {
      await deleteMovie(movieId);
      toast(`Removed “${m.title}”`, "info", { label: "Undo", run: () => restoreRemoved(movieId).catch(() => {}) });
    }
  }
}

async function moveInList(listId, movieId, dir) {
  const cur = state.lists.find((l) => l.id === listId);
  if (!cur) return;
  const items = [...cur.items];
  const i = items.indexOf(movieId);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= items.length) return;
  [items[i], items[j]] = [items[j], items[i]];
  await saveList({ ...cur, items });
  render();
  document.querySelector(`.card[data-id="${CSS.escape(movieId)}"] [data-action="${dir < 0 ? "list-up" : "list-down"}"]`)?.focus();
}

/** Drawer section: which lists this title is in, plus "Add to list". */
function listsSection(movie) {
  const mine = state.lists.filter((l) => l.items.includes(movie.id));
  return h("section", { class: "drawer-lists" },
    h("span", { class: "micro", text: "Lists" }),
    h("div", { class: "chip-row" },
      mine.map((l) => h("button", { type: "button", class: "list-chip", onclick: () => { $("#drawer").close(); state.view = "lists"; state.listId = l.id; render(); } },
        `${l.emoji || "📼"} ${l.name}`)),
      h("button", { type: "button", class: "btn btn-xs", onclick: () => pickLists(movie) }, icon("plus"), mine.length ? "Change" : "Add to list")));
}

async function pickLists(movie) {
  const memberOf = new Set(state.lists.filter((l) => l.items.includes(movie.id)).map((l) => l.id));
  const res = await listPicker(movie.title, state.lists, memberOf);
  if (!res) return;
  // A title picked from search isn't in the library yet: save it first (not on the watchlist).
  if (!state.movies.has(movie.id)) {
    await saveMovie({ ...movie, inWatchlist: false }, { isNew: true });
    state.drawer = { id: movie.id };
  }
  if (res.newList) {
    const l = await createList(res.newList);
    res.selected.add(l.id);
  }
  for (const l of state.lists) {
    const has = l.items.includes(movie.id);
    const want = res.selected.has(l.id);
    if (want && !has) await saveList({ ...l, items: [...l.items, movie.id] });
    if (!want && has) await saveList({ ...l, items: l.items.filter((x) => x !== movie.id) });
  }
  render();
  toast(res.selected.size ? `In ${res.selected.size} list${res.selected.size === 1 ? "" : "s"}` : "Removed from lists");
}

// ---------------------------------------------------------------- add it yourself

async function addCustom(prefill = "") {
  const f = await customForm(prefill);
  if (!f) return;
  const m = normalizeMovie({
    id: newId("m"), mediaType: "custom", title: f.title, releaseYear: f.year, emoji: f.emoji,
    inWatchlist: f.action === "watchlist", addedDate: todayISO(), watchLog: [],
  });
  if (f.action === "watched") {
    openDrawer({ pending: m }); // saved when the watch is logged
    return;
  }
  await saveMovie(m, { isNew: true });
  toast(`Added “${m.title}” to your watchlist`);
}

// ---------------------------------------------------------------- poster editor

function openPosterEditor(id) {
  const movie = state.movies.get(id);
  if (!movie) return;
  state.posterEditId = id;
  $("#poster-movie").textContent = movie.title;
  const input = $("#poster-url");
  input.value = movie.customPosterUrl || "";
  $("#poster-emoji").value = movie.emoji || "";
  const preview = $("#poster-preview");
  resetPreviewFallback(movie.emoji);
  $("#poster-reset").disabled = !movie.customPosterUrl;
  updatePosterPreview();
  $("#poster-dialog").showModal();
  input.focus();
}

/** The preview's backdrop: the emoji being typed, or the film icon. */
function resetPreviewFallback(emoji) {
  const preview = $("#poster-preview");
  preview.querySelector(".poster-fallback")?.remove();
  preview.append(emoji
    ? h("div", { class: "poster-fallback poster-emoji", "aria-hidden": "true" }, h("span", { text: emoji }))
    : h("div", { class: "poster-fallback", "aria-hidden": "true" }, icon("film")));
}

/** Returns { ok, url } for the current field value and updates preview + hint. */
function updatePosterPreview() {
  const movie = state.movies.get(state.posterEditId);
  const raw = $("#poster-url").value.trim();
  const hint = $("#poster-hint");
  const save = $("#poster-save");
  const preview = $("#poster-preview");
  let ok = true, url = null;

  if (!raw) {
    hint.textContent = movie.posterPath ? "Empty = use the default TMDB poster." : "Empty = show the emoji.";
    hint.className = "hint";
    setSlotImage(preview, movie.posterPath ? `https://image.tmdb.org/t/p/w500${movie.posterPath}` : null, "Default poster preview", false);
  } else {
    let parsed = null;
    try { parsed = new URL(raw); } catch {}
    if (!parsed) {
      ok = false;
      hint.textContent = "That isn't a valid URL.";
    } else if (parsed.protocol === "http:") {
      ok = false;
      hint.textContent = "⚠ Must be https:// — browsers silently block http images on secure pages (mixed content), so this poster would never show.";
    } else if (!httpsUrlOrNull(raw)) {
      ok = false;
      hint.textContent = "Only https:// image links are allowed.";
    }
    hint.className = ok ? "hint" : "hint hint-warn";
    if (ok) {
      url = httpsUrlOrNull(raw);
      hint.textContent = "Previewing. If the image can't load, the card shows a placeholder.";
      setSlotImage(preview, url, "Custom poster preview", false);
    } else {
      setSlotImage(preview, null);
    }
  }
  save.disabled = !ok;
  return { ok, url };
}

async function savePoster(e) {
  e.preventDefault();
  const { ok, url } = updatePosterPreview();
  if (!ok) return;
  const movie = state.movies.get(state.posterEditId);
  await saveMovie({ ...movie, customPosterUrl: url, emoji: cleanEmoji($("#poster-emoji").value) });
  $("#poster-dialog").close();
  toast(url ? "Poster updated" : movie.posterPath ? "Using default poster" : "Saved");
}

async function resetPoster() {
  const movie = state.movies.get(state.posterEditId);
  await saveMovie({ ...movie, customPosterUrl: null });
  $("#poster-dialog").close();
  toast("Poster reset to TMDB default");
}

// ---------------------------------------------------------------- import / export

let exportNotes = null; // Promise of every show's notes, started when Settings opens

/** Loads all episode notes ahead of an export, so the download starts right on the tap (iOS). */
function prefetchExportNotes() {
  exportNotes = (state.adapter.getAllEpNotes?.() || Promise.resolve({})).catch((err) => {
    console.warn(err);
    return null;
  });
}

async function exportLibrary() {
  // Episode notes are a separate read (one per show that has notes).
  if (!exportNotes) prefetchExportNotes();
  let epNotes = await exportNotes;
  exportNotes = null;
  const complete = Boolean(epNotes);
  if (!epNotes) {
    toast("Exporting without episode notes — they couldn't be loaded.", "error");
    epNotes = {};
  }
  const data = buildExport([...state.movies.values()], state.lists, epNotes);
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const a = h("a", { href: URL.createObjectURL(blob), download: `movie-tracker-${stamp}.json` });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  if (complete) { // a file without your notes doesn't count as a backup
    writePref(LAST_EXPORT_KEY, todayISO());
    writePref(EXPORT_PRINT_KEY, fingerprint(state.movies.values(), state.lists));
    writePref(NOTES_CHANGED_KEY, "");
    writePref(BACKUP_SNOOZE_KEY, "");
  } else {
    writePref(BACKUP_SNOOZE_KEY, todayISO()); // try again in a week rather than ask right away
  }
  render({ drawer: false });
  if ($("#settings-dialog").open) renderSettings();
  const noteCount = Object.values(data.epNotes || {}).reduce((n, x) => n + Object.keys(x).length, 0);
  toast(`Exported ${data.movies.length} titles${data.lists.length ? `, ${data.lists.length} lists` : ""}${noteCount ? `, ${noteCount} episode note${noteCount === 1 ? "" : "s"}` : ""}`);
}

async function importFile(file) {
  if (!file) return;
  if (file.size > 5 * 1024 * 1024) { toast("File too large (max 5 MB).", "error"); return; }
  let incoming, incomingLists, incomingNotes, skipped;
  try {
    ({ movies: incoming, lists: incomingLists, epNotes: incomingNotes, skipped } = parseImport(JSON.parse(await file.text())));
  } catch (err) {
    toast(err instanceof SyntaxError ? "That file isn't valid JSON." : err.message, "error");
    return;
  }
  if (!incoming.length) { toast("No valid movies found in that file.", "error"); return; }
  const mode = await choose({
    kicker: "Import",
    title: `Import ${incoming.length} movie${incoming.length === 1 ? "" : "s"}?`,
    text: `Merge combines them with your current ${state.movies.size} (watch histories are joined). Replace deletes your current library first.${skipped ? ` ${skipped} invalid entr${skipped === 1 ? "y was" : "ies were"} skipped.` : ""}`,
    buttons: [{ label: "Cancel", value: "cancel" }, { label: "Replace", value: "replace", kind: "danger" }, { label: "Merge", value: "merge", kind: "hero" }],
  });
  if (mode !== "merge" && mode !== "replace") return;
  await runImport(incoming, mode, incomingLists, incomingNotes);
}

async function runImport(incoming, mode, incomingLists = [], incomingNotes = {}) {
  if (state.busy) return;
  state.busy = true;
  document.body.classList.add("busy");
  try {
    const { added, merged } = await applyImport(state.adapter, [...state.movies.values()], incoming, mode, state.lists, incomingLists, incomingNotes);
    await useAdapter(state.adapter);
    toast(`Import done: ${added} added, ${merged} merged`);
  } catch (err) {
    console.error(err);
    toast("Import stopped partway — some movies may not have saved.", "error");
    await useAdapter(state.adapter).catch(() => {});
  } finally {
    state.busy = false;
    document.body.classList.remove("busy");
  }
}

// ---------------------------------------------------------------- search

let searchTimer = null;

function onSearchInput() {
  const q = $("#q").value.trim();
  $("#search-clear").hidden = !q;
  clearTimeout(searchTimer);
  if (!q) { exitSearch(); return; }
  // Your own titles show at once; TMDB waits for a pause in typing.
  state.search = { ...state.search, query: q, loading: true, error: null, allMine: false };
  render({ drawer: false });
  searchTimer = setTimeout(() => runSearch(q), 350);
}

async function runSearch(q) {
  state.search = { ...state.search, query: q, loading: true, error: null };
  render();
  try {
    const results = await searchMovies(q);
    if ($("#q").value.trim() !== q) return;
    state.search = { ...state.search, query: q, results, loading: false, error: null };
  } catch (err) {
    if (isAbort(err)) return;
    if ($("#q").value.trim() !== q) return;
    state.search = { ...state.search, query: q, results: [], loading: false, error: err.message };
  }
  render();
}

function exitSearch() {
  clearTimeout(searchTimer);
  $("#q").value = "";
  $("#search-clear").hidden = true;
  state.search = { query: "", results: [], loading: false, error: null, allMine: false };
  render();
}

// ---------------------------------------------------------------- theme / prefs

function applyTheme(name) {
  const theme = THEMES.includes(name) ? name : "marquee";
  document.documentElement.dataset.theme = theme;
  // Status bar / browser chrome follows the page background.
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", getComputedStyle(document.body || document.documentElement).getPropertyValue("--bg").trim() || "#000000");
  document.querySelectorAll("[data-theme-pick]").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.themePick === theme)));
  writePref(THEME_KEY, theme);
}

function readPref(k) { try { return localStorage.getItem(k); } catch { return null; } }
function writePref(k, v) { try { localStorage.setItem(k, v); } catch {} }

function showBanner(text) {
  const b = $("#banner");
  b.textContent = text;
  b.hidden = false;
}

// ---------------------------------------------------------------- events

function wireEvents() {
  $("#search-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const q = $("#q").value.trim();
    if (q) { clearTimeout(searchTimer); runSearch(q); }
  });
  $("#q").addEventListener("input", onSearchInput);
  $("#q").addEventListener("keydown", (e) => { if (e.key === "Escape") exitSearch(); });
  $("#search-clear").addEventListener("click", () => { exitSearch(); $("#q").focus(); });

  document.querySelectorAll(".rail-btn").forEach((b) => b.addEventListener("click", () => {
    state.view = b.dataset.view;
    state.listId = null;
    if (state.search.query) exitSearch(); else render();
    $("#main").focus({ preventScroll: true });
  }));

  $("#sort-control").addEventListener("click", (e) => {
    const b = e.target.closest("[data-sort]");
    if (!b) return;
    state.sort[state.view] = b.dataset.sort;
    render();
  });

  document.addEventListener("click", (e) => {
    const b = e.target.closest("[data-theme-pick]");
    if (b) applyTheme(b.dataset.themePick);
  });
  $("#settings-btn").addEventListener("click", openSettings);
  window.addEventListener("online", renderSync);
  watchTopbarScroll();
  watchHolds(quickLog);
  window.addEventListener("offline", renderSync);
  $("#owner-btn").addEventListener("click", onOwnerButton);
  $("#signin-form").addEventListener("submit", onSignInSubmit);
  $("#paste-form").addEventListener("submit", onPasteSubmit);

  // Delegated actions for cards, stats and rail buttons.
  document.addEventListener("click", async (e) => {
    const el = e.target.closest("[data-action]");
    if (!el) return;
    const id = el.dataset.id;
    try {
      switch (el.dataset.action) {
        case "open": openDrawer({ id }); break;
        case "edit-poster": openPosterEditor(id); break;
        case "add-watchlist": await addToWatchlist(id); break;
        case "ep-plus": await plusOne(id); break;
        case "log-new": {
          const r = resultById(id);
          if (r) openDrawer({ pending: fromResult(r) });
          break;
        }
        case "batch": openBatch(); break;
        case "custom-add": await addCustom($("#q").value.trim()); break;
        case "list-new": { const l = await newListFlow(); if (l) { state.listId = l.id; render(); } break; }
        case "list-open": state.listId = id; render(); window.scrollTo({ top: 0 }); break;
        case "list-back": state.listId = null; render(); break;
        case "list-edit": await editListFlow(id); break;
        case "list-delete": await deleteListFlow(id); break;
        case "list-up": await moveInList(state.listId, id, -1); break;
        case "list-down": await moveInList(state.listId, id, 1); break;
        case "list-remove": await removeFromList(state.listId, id); break;
        case "export": exportLibrary(); break;
        case "import": $("#import-file").click(); break;
      }
    } catch (err) {
      console.error(err);
    }
  });

  $("#import-file").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    await importFile(file);
  });

  let posterTimer = null;
  $("#poster-url").addEventListener("input", () => { clearTimeout(posterTimer); posterTimer = setTimeout(updatePosterPreview, 250); });
  $("#poster-emoji").addEventListener("input", () => resetPreviewFallback(cleanEmoji($("#poster-emoji").value)));
  $("#poster-form").addEventListener("submit", (e) => savePoster(e).catch(() => {}));
  $("#poster-reset").addEventListener("click", () => resetPoster().catch(() => {}));

  $("#drawer").addEventListener("close", () => { state.drawer = null; state.review = null; state.editing = null; });

  // Close dialogs on [data-close] buttons and on backdrop clicks.
  document.querySelectorAll("dialog").forEach((dlg) => {
    dlg.addEventListener("click", (e) => {
      if (e.target.closest("[data-close]") || e.target === dlg) dlg.close();
    });
  });
}
