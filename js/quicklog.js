// Quick log: hold any library card to log it without opening its page.
// Films get a date (today unless changed) and a rating; shows log their next episode.

import { h, icon, posterSlot } from "./ui.js";
import { openSheet, closeSheet } from "./sheets.js";
import { posterUrl, todayISO, isValidDate } from "./storage.js";
import { epLabel } from "./tv.js";

const HOLD_MS = 450;
const MOVE_PX = 10;

/** Calls onHold(id) after a press-and-hold on a `.card[data-id]`, and swallows the tap that follows. */
export function watchHolds(onHold) {
  let press = null;
  let swallow = false;
  const end = () => {
    if (!press) return;
    clearTimeout(press.timer);
    press.card.classList.remove("is-pressed");
    press = null;
  };
  document.addEventListener("pointerdown", (e) => {
    swallow = false;
    end();
    if (e.button !== 0 || !e.isPrimary) return;
    const card = e.target.closest?.(".card[data-id]");
    // Buttons on a card (next episode, reorder…) keep their own taps.
    if (!card || (e.target.closest("button") && !e.target.closest(".card-open"))) return;
    const id = card.dataset.id;
    press = { card, x: e.clientX, y: e.clientY, touch: e.pointerType !== "mouse", timer: setTimeout(() => {
      end();
      swallow = true;
      navigator.vibrate?.(12);
      onHold(id);
    }, HOLD_MS) };
    card.classList.add("is-pressed");
  });
  document.addEventListener("pointermove", (e) => {
    if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > MOVE_PX) end();
  }, { passive: true });
  document.addEventListener("pointerup", end);
  document.addEventListener("pointercancel", end);
  window.addEventListener("scroll", end, { passive: true });
  // Android and desktop touch screens open a menu on a long press; the hold replaces it.
  document.addEventListener("contextmenu", (e) => { if (press?.touch || swallow) e.preventDefault(); });
  // Lifting the finger can still count as a tap, which would close the sheet that just opened.
  document.addEventListener("click", (e) => {
    if (!swallow || e.detail === 0) return; // detail 0 = keyboard or script, never the lifted finger
    swallow = false;
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);
}

function daysAgo(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * next: { season, ep } for a show, else null.
 * onSave({ date, rating }) · onDetails()
 */
export function openQuickLog(movie, { next = null, onSave, onDetails }) {
  let when = "today";
  let rating = null;
  const picked = h("input", { type: "date", id: "ql-date", max: "2100-12-31", "aria-label": "Date watched" });
  picked.value = todayISO();
  const pickedRow = h("div", { hidden: true }, picked);
  const hint = h("p", { class: "hint hint-warn", role: "alert", hidden: true, text: "Pick a date, or choose “No date”." });

  const dateBtns = [["today", "Today"], ["yesterday", "Yesterday"], ["pick", "Other day"], ["none", "No date"]].map(([v, label]) =>
    h("button", { type: "button", class: "filter-opt", dataset: { when: v }, text: label, onclick: () => {
      when = v;
      paint();
      if (v === "pick") picked.focus();
    } }));
  const rateBtns = Array.from({ length: 10 }, (_, i) => i + 1).map((n) =>
    h("button", { type: "button", class: "ql-rate mono", text: String(n), "aria-label": `${n} out of 10`, onclick: () => { rating = rating === n ? null : n; paint(); } }));
  function paint() {
    for (const b of dateBtns) { const on = b.dataset.when === when; b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on)); }
    rateBtns.forEach((b, i) => { b.classList.toggle("on", rating !== null && i < rating); b.setAttribute("aria-pressed", String(rating === i + 1)); });
    pickedRow.hidden = when !== "pick";
    hint.hidden = true;
  }
  paint();

  const n = movie.watchLog.length;
  const form = h("form", { class: "sheet-form quick-log", onsubmit: (e) => {
    e.preventDefault();
    const date = when === "today" ? todayISO() : when === "yesterday" ? daysAgo(1) : when === "none" ? null : picked.value;
    if (when === "pick" && !isValidDate(date)) { hint.hidden = false; picked.focus(); return; }
    closeSheet();
    onSave({ date, rating });
  } },
    h("div", { class: "ql-head" },
      posterSlot(posterUrl(movie, "w185"), { emoji: movie.emoji, lazy: false }),
      h("div", {},
        h("span", { class: "micro", text: next ? "Log next episode" : n ? "Log a rewatch" : "Log a watch" }),
        h("h2", { text: movie.title }),
        next ? h("strong", { class: "mono ql-ep", text: epLabel(next.season, next.ep) })
          : n ? h("span", { class: "muted", text: `Watched ${n}× so far` }) : null)),
    next ? null : [h("span", { class: "field-label", text: "When" }), h("div", { class: "filter-opts", role: "group", "aria-label": "When" }, dateBtns), pickedRow, hint],
    h("span", { class: "field-label", text: next ? "Episode rating" : "Rating" }),
    h("div", { class: "ql-rates", role: "group", "aria-label": "Rating, 1 to 10" }, rateBtns),
    h("div", { class: "sheet-foot" },
      h("button", { type: "button", class: "btn btn-ghost", text: "Open page", onclick: () => { closeSheet(); onDetails(); } }),
      h("button", { type: "submit", class: "btn btn-hero" }, icon("eye"), next ? `Watched E${next.ep}` : "Mark watched")));
  openSheet([form], { focus: false });
}
