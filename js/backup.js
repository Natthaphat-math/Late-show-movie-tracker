// When to remind you to export a backup. Pure logic: app.js stores the values (on this device)
// and draws the card.

export const MIN_TITLES = 10;   // too little to lose below this
export const SNOOZE_DAYS = 7;
export const INTERVALS = [["30", "Every month"], ["90", "Every 3 months"], ["off", "Never"]];
export const DEFAULT_INTERVAL = "30";

export function daysBetween(from, to) {
  return Math.round((new Date(`${to}T12:00:00`) - new Date(`${from}T12:00:00`)) / 86400000);
}

/**
 * Short fingerprint of what you've entered yourself: titles, watches, episodes, ratings, posters
 * and lists. TMDB facts are left out: they refresh on their own and aren't worth a new backup.
 */
export function fingerprint(movies, lists = []) {
  const sorted = (o) => Object.entries(o || {}).sort(([a], [b]) => (a < b ? -1 : 1));
  const rows = [...movies].map((m) => JSON.stringify([m.id, m.inWatchlist, m.watchLog.map((e) => [e.date, e.rating, e.notes]),
    sorted(m.progress), sorted(m.epRatings), m.cycle, m.emoji, m.customPosterUrl])).sort();
  rows.push(...lists.map((l) => JSON.stringify([l.id, l.name, l.emoji, l.description, l.ranked, l.items])).sort());
  let a = 5381, b = 52711;
  for (const ch of rows.join("\n")) {
    const c = ch.codePointAt(0);
    a = (Math.imul(a, 33) ^ c) >>> 0;
    b = (Math.imul(b, 31) + c) >>> 0;
  }
  return a.toString(36) + b.toString(36);
}

/**
 * null when there's nothing to remind about, else { never, days, added }.
 *   last { date, print } of the last export (print is null for exports made before this existed)
 *   snoozedOn: the day "Later" was tapped · notesChanged: an episode note changed since the export
 */
export function backupDue({ movies, lists = [], last = null, snoozedOn = null, interval = DEFAULT_INTERVAL, notesChanged = false, today }) {
  if (interval === "off" || movies.length < MIN_TITLES) return null;
  if (snoozedOn && snoozedOn <= today && daysBetween(snoozedOn, today) < SNOOZE_DAYS) return null;
  if (!last?.date) return { never: true, days: null, added: movies.length };
  const days = daysBetween(last.date, today);
  if (days < Number(interval)) return null;
  if (last.print && !notesChanged && last.print === fingerprint(movies, lists)) return null;
  return { never: false, days, added: movies.filter((m) => m.addedDate > last.date).length };
}
