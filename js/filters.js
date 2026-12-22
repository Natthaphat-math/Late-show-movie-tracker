// Finding titles you already have: filters for the Watchlist and Watched grids, and the
// "In your library" matches shown above TMDB's search results.

import { h, icon } from "./ui.js";
import { openSheet, closeSheet } from "./sheets.js";
import { genreName } from "./stats.js";
import { showEpisodeAvg } from "./tv.js";

// ---------------------------------------------------------------- filters

export const noFilters = () => ({ type: null, genre: null, rating: null, decade: null, seen: null });

/** Your latest rating for a title; for a show with no season rating yet, its episode average. */
export function ratingOf(m) {
  for (let i = m.watchLog.length - 1; i >= 0; i--) if (m.watchLog[i].rating) return m.watchLog[i].rating;
  return (m.mediaType === "tv" && showEpisodeAvg(m)) || 0;
}

const decadeOf = (m) => (m.releaseYear ? Math.floor(m.releaseYear / 10) * 10 : null);

/** Every year a title was watched in; "none" when nothing about it is dated. */
function yearsSeen(m) {
  const years = new Set([m.lastWatched, ...m.watchLog.map((e) => e.date)].filter(Boolean).map((d) => d.slice(0, 4)));
  return years.size ? [...years] : ["none"];
}

const RATINGS = [["9", "9–10"], ["8", "8 and up"], ["7", "7 and up"], ["low", "Below 7"], ["none", "Not rated"]];
const TYPES = [["movie", "Films"], ["tv", "TV shows"]];

const TESTS = {
  type: (m, v) => (v === "tv") === (m.mediaType === "tv"),
  genre: (m, v) => Boolean(m.genres?.includes(v)),
  rating: (m, v) => {
    const r = ratingOf(m);
    if (v === "none") return !r;
    if (v === "low") return r > 0 && r < 7;
    return r >= Number(v);
  },
  decade: (m, v) => decadeOf(m) === v,
  seen: (m, v) => yearsSeen(m).includes(v),
};

export function matches(m, f, except = null) {
  return Object.keys(TESTS).every((k) => k === except || f[k] === null || TESTS[k](m, f[k]));
}

function labelFor(key, value) {
  switch (key) {
    case "type": return TYPES.find((x) => x[0] === value)?.[1];
    case "genre": return genreName(value);
    case "rating": return value === "none" ? "Not rated" : `Rated ${RATINGS.find((x) => x[0] === value)?.[1].toLowerCase()}`;
    case "decade": return `${value}s`;
    default: return value === "none" ? "No date" : `Watched in ${value}`;
  }
}

/** The filters in use: [{ key, label }]. */
export function activeFilters(f) {
  return Object.keys(TESTS).filter((k) => f[k] !== null).map((key) => ({ key, label: labelFor(key, f[key]) }));
}

/** Choices for one filter: [[value, label]], only values that occur in the list. */
function optionsFor(key, list) {
  const distinct = (get) => [...new Set(list.flatMap(get))].filter((v) => v !== null && v !== undefined);
  switch (key) {
    case "type": return TYPES;
    case "rating": return RATINGS;
    case "genre": {
      const n = (g) => list.filter((m) => m.genres?.includes(g)).length;
      return distinct((m) => m.genres || []).sort((a, b) => n(b) - n(a) || genreName(a).localeCompare(genreName(b))).map((g) => [g, genreName(g)]);
    }
    case "decade": return distinct((m) => [decadeOf(m)]).sort((a, b) => b - a).map((d) => [d, `${d}s`]);
    default: return distinct(yearsSeen).sort((a, b) => (a === "none") - (b === "none") || b.localeCompare(a)).map((y) => [y, y === "none" ? "No date" : y]);
  }
}

/**
 * The filter sheet. Every tap applies straight away; the counts show how many titles each
 * choice would leave with the other filters kept.
 * get() → current filters · set(next) → apply · list → the unfiltered titles of this view
 */
export function openFilters({ list, watched, get, set }) {
  const groups = [["type", "Type"], ["genre", "Genre"], ...(watched ? [["rating", "Your rating"], ["seen", "Watched in"]] : []), ["decade", "Released"]];
  const body = h("div", { class: "sheet-form" });
  const draw = (focus = null) => {
    const f = get();
    const total = list.filter((m) => matches(m, f)).length;
    const top = document.getElementById("sheet-dialog").scrollTop;
    body.replaceChildren(
      h("span", { class: "micro", text: watched ? "Watched" : "Watchlist" }),
      h("h2", { text: "Filters" }),
      ...groups.map(([key, title]) => {
        const rest = list.filter((m) => matches(m, f, key));
        const opts = optionsFor(key, list)
          .map(([value, label]) => ({ value, label, n: rest.filter((m) => TESTS[key](m, value)).length }))
          .filter((o) => o.n || f[key] === o.value);
        if (!opts.length) return "";
        return h("div", { class: "filter-group", role: "group", "aria-label": title },
          h("span", { class: "field-label", text: title }),
          h("div", { class: "filter-opts" }, opts.map((o) => {
            const on = f[key] === o.value;
            const id = `${key}:${o.value}`;
            return h("button", {
              type: "button", class: `filter-opt${on ? " on" : ""}`, "aria-pressed": String(on), dataset: { opt: id },
              onclick: () => { set({ ...f, [key]: on ? null : o.value }); draw(id); },
            }, o.label, h("span", { class: "mono filter-n", text: String(o.n) }));
          })));
      }),
      h("div", { class: "sheet-foot" },
        h("button", { type: "button", class: "btn btn-ghost", text: "Clear all", disabled: !activeFilters(f).length, onclick: () => { set(noFilters()); draw(); } }),
        h("button", { type: "button", class: "btn btn-hero", onclick: closeSheet }, `Show ${total} title${total === 1 ? "" : "s"}`)));
    document.getElementById("sheet-dialog").scrollTop = top;
    if (focus) body.querySelector(`[data-opt="${CSS.escape(focus)}"]`)?.focus({ preventScroll: true });
  };
  draw();
  openSheet([body]);
}

/** Row above a grid: Filters button, the filters in use (tap to remove), extra chips, layout switch. */
export function viewTools({ filters, shown, total, onOpen, onRemove, extra = null, compact, onLayout }) {
  const active = activeFilters(filters);
  return h("div", { class: "view-tools" },
    h("div", { class: "view-tools-chips" },
      h("button", { type: "button", class: "btn btn-sm btn-ghost tool-btn", "aria-haspopup": "dialog", onclick: onOpen }, icon("filter"), "Filters"),
      extra,
      active.map((a) => h("button", { type: "button", class: "filter-chip", "aria-label": `Remove filter: ${a.label}`, onclick: () => onRemove(a.key) }, a.label, icon("x"))),
      active.length ? h("span", { class: "micro", text: `${shown} of ${total}` }) : null),
    h("button", {
      type: "button", class: "icon-btn tool-layout", "aria-pressed": String(compact),
      "aria-label": "Compact grid", title: compact ? "Show larger cards" : "Show more posters", onclick: onLayout,
    }, icon(compact ? "cards" : "grid")));
}

// ---------------------------------------------------------------- library search

// Accents are ignored for Latin letters only: Thai vowels and tone marks are part of the word.
const fold = (s) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").normalize("NFC")
  .replace(/['’]/g, "").replace(/[\s\-–—:.,!?&/()]+/g, " ").trim();

/** Titles matching every word typed, best first: whole title, then its start, then a word's start. */
export function searchLibrary(movies, query) {
  const q = fold(query);
  if (!q) return [];
  const words = q.split(" ");
  const hits = [];
  for (const m of movies) {
    const t = fold(m.title);
    const hay = `${t} ${m.releaseYear || ""}`;
    if (!words.every((w) => hay.includes(w))) continue;
    const score = t === q ? 0 : t.startsWith(q) || t.replace(/^(the|a|an) /, "").startsWith(q) ? 1
      : words.every((w) => ` ${hay}`.includes(` ${w}`)) ? 2 : 3;
    // One letter inside a word matches nearly everything, so short queries need a word start.
    if (score === 3 && q.length < 3 && /^[\x20-\x7e]+$/.test(q)) continue;
    hits.push({ m, score });
  }
  return hits.sort((a, b) => a.score - b.score || a.m.title.localeCompare(b.m.title)).map((x) => x.m);
}
