// Sliding thumb of the segmented button groups (.shot-toggle: the shot,
// error-band and WSM-window toggles, the details' shots). The selected
// option rides on a proud white card (style.css .seg-thumb), which this
// module keeps on the active button: when another segment becomes
// .active, the card swiftly moves there with some give, its nearer edge
// leading and its farther edge starting late and catching up, so it
// stretches on the way and lands at its own width. While the group is
// hovered (or an inactive segment keyboard-focused, .segmented-hover) the
// card grows a little in place.
//
// The card is pieces, so it can stretch without warping its corners: a
// cap at each end holding the rounded corners, a middle between them
// that stretches, and the card's shadow under all three. Each piece moves
// by `transform` only, as Web Animations with their keyframes worked out
// here (both edges' curves and the hover's growth), so the browser's
// compositor plays them even while the main thread redraws a chart.
//
// The buttons and the code toggling their .active class are untouched: a
// MutationObserver watches the class changes (and puts the card back if
// the group's buttons are rebuilt), a ResizeObserver re-measures when the
// group's size changes (web font arriving, viewport resize, the group
// becoming visible).

import { cubicBezier, reducedMotion } from "./motion.js";

const CAP = 12;            // px: a cap's width, room for a corner (style.css .seg-cap)
const OVERLAP = 1;         // px of the middle tucked under each cap
const LEAD = cubicBezier(0.3, 0.7, 0.3, 1);      // the edge nearer the new option: off at once
const TRAIL = cubicBezier(0.55, 0.15, 0.25, 1);  // the farther edge: a late start, then catches up
const TRAIL_LAG = 1.04;    // the farther edge lands a beat after the nearer one
const MAX_STRETCH = 0.6;   // the most the card stretches, in its own widths
// The farther edge's largest lag behind the nearer one, as a share of the
// way (with TRAIL; less with a blend of TRAIL into LEAD).
const GAP = Math.max(...Array.from({ length: 101 }, (_, i) => LEAD(i / 100) - TRAIL(i / 100 / TRAIL_LAG)));
const HOVER_EASE = cubicBezier(0.22, 0.9, 0.3, 1);   // (--control-ease)
const HOVER_SCALE = 1.04;
const HOVER_MS = 180;
const FRAME_MS = 1000 / 60;
const CAN_HOVER = window.matchMedia("(hover: hover)");

/** The move's length: quick for a neighbour, a little longer far away. */
const moveMs = (px) => Math.min(420, 250 + px * 0.55);

export function enhanceSegmentedControls({ root = document } = {}) {
  for (const group of root.querySelectorAll(".shot-toggle")) enhanceSegmentedControl(group);
}

export function enhanceSegmentedControl(group) {
  if (group.dataset.segmented) return;
  group.dataset.segmented = "true";
  if (!group.getAttribute("role")) group.setAttribute("role", "group");
  if (!group.getAttribute("aria-label") && !group.getAttribute("aria-labelledby")) {
    const lbl = group.closest(".control-group")?.querySelector(":scope > label");
    if (lbl) {
      if (!lbl.id) lbl.id = "seg-lbl-" + Math.random().toString(36).slice(2, 8);
      group.setAttribute("aria-labelledby", lbl.id);
    }
  }

  const piece = (cls) => {
    const s = document.createElement("span");
    s.className = cls;
    return s;
  };
  const thumb = piece("seg-thumb");
  thumb.setAttribute("aria-hidden", "true");
  const shadow = piece("seg-shadow"), mid = piece("seg-mid");
  const capL = piece("seg-cap seg-cap-l"), capR = piece("seg-cap seg-cap-r");
  const pieces = [shadow, mid, capL, capR];
  thumb.append(...pieces);

  // The card's left and right edges (px, in the thumb's box, whose left is
  // the card's at the first button) and its scale: each a tween in time.
  const still = (v) => ({ from: v, to: v, t0: 0, dur: 1, ease: (x) => x });
  const tw = { L: null, R: null, S: still(1) };
  const val = (t, now) => t.from + (t.to - t.from) * t.ease(Math.min(1, Math.max(0, (now - t.t0) / t.dur)));
  let anims = [];
  let lastActive = null;
  let hovered = false;

  /** The pieces' transforms for the card from `L` to `R`, scaled `s` about
   *  its middle; `Wc`, `Wm`: the shadow's and the middle's own widths. */
  const pose = (L, R, s, Wc, Wm) => {
    const c = (L + R) / 2;
    const l = c + s * (L - c), r = c + s * (R - c);
    const f = (v) => v.toFixed(3);
    return [
      `translate(${f(l)}px, 0) scale(${f((r - l) / Wc)}, ${f(s)})`,
      `translate(${f(l + s * (CAP - OVERLAP))}px, 0) scale(${f((r - l - 2 * s * (CAP - OVERLAP)) / Wm)}, ${f(s)})`,
      `translate(${f(l)}px, 0) scale(${f(s)})`,
      `translate(${f(r - s * CAP)}px, 0) scale(${f(s)})`,
    ];
  };

  /** Show the tweens: their end state as the pieces' style, and the way
   *  there (if any is left) as keyframe animations. */
  const draw = (now) => {
    if (!tw.L) return;
    for (const a of anims) a.cancel();
    anims = [];
    // The pieces' own widths: the card at rest at its target, unscaled.
    const Wc = Math.max(1, tw.R.to - tw.L.to);
    const Wm = Math.max(1, Wc - 2 * (CAP - OVERLAP));
    shadow.style.width = `${Wc}px`;
    mid.style.width = `${Wm}px`;
    const at = (t) => pose(val(tw.L, t), val(tw.R, t), val(tw.S, t), Wc, Wm);
    at(Infinity).forEach((tr, k) => { pieces[k].style.transform = tr; });
    const end = Math.max(...[tw.L, tw.R, tw.S].map((t) => t.t0 + t.dur));
    if (end <= now + 1) return;
    const steps = Math.max(2, Math.ceil((end - now) / FRAME_MS));
    const frames = pieces.map(() => []);
    for (let i = 0; i <= steps; i++) {
      at(now + ((end - now) * i) / steps).forEach((tr, k) => frames[k].push({ transform: tr }));
    }
    anims = pieces.map((p, k) => p.animate(frames[k], { duration: end - now, easing: "linear" }));
  };

  const place = () => {
    if (thumb.parentNode !== group) group.prepend(thumb);   // (buttons rebuilt)
    const buttons = group.querySelectorAll("button");
    let active = null;
    for (const b of buttons) {
      const isAct = b.classList.contains("active");
      if (isAct) active = b;
      const pressed = String(isAct);
      if (b.getAttribute("aria-pressed") !== pressed) b.setAttribute("aria-pressed", pressed);
    }
    thumb.hidden = !active;
    if (!active) { lastActive = null; return; }
    // The card overhangs its button by the rail's step and border on each side.
    const step = parseFloat(getComputedStyle(group).getPropertyValue("--rail-step")) || 0;
    const L = active.offsetLeft;
    const R = active.offsetLeft + active.offsetWidth + 2 * (step + 1);
    if (tw.L && tw.L.to === L && tw.R.to === R) { lastActive = active; return; }
    const now = performance.now();
    const moving = active !== lastActive && lastActive !== null && tw.L
      && group.classList.contains("segmented-ready") && group.offsetWidth > 0 && !reducedMotion();
    lastActive = active;
    if (!moving) {
      tw.L = still(L);
      tw.R = still(R);
    } else {
      const l0 = val(tw.L, now), r0 = val(tw.R, now);
      const rightward = L + R > l0 + r0;
      const way = Math.max(Math.abs(L - l0), Math.abs(R - r0));
      const ms = moveMs(way);
      // Leading edge off at once; trailing edge late, catching up a beat
      // after. Over a long way the trailing edge keeps closer (its curve
      // part LEAD's), so that the card stretches by at most MAX_STRETCH.
      const k = Math.min(1, (MAX_STRETCH * (R - L)) / (GAP * way || 1));
      const trailEase = (x) => (1 - k) * LEAD(x) + k * TRAIL(x);
      const lead = (from, to) => ({ from, to, t0: now, dur: ms, ease: LEAD });
      const trail = (from, to) => ({ from, to, t0: now, dur: ms * TRAIL_LAG, ease: trailEase });
      tw.L = rightward ? trail(l0, L) : lead(l0, L);
      tw.R = rightward ? lead(r0, R) : trail(r0, R);
    }
    draw(now);
  };

  // The card grows while the group is hovered, or an inactive segment
  // hovered or keyboard-focused (.segmented-hover, which also brings its
  // hover border and shadow, style.css). (The class is only touched when
  // it changes: even a no-op classList add/remove rewrites the attribute,
  // which the MutationObserver below would see and re-run this, without
  // end.)
  const showHover = (btn) => {
    const show = !!btn && !btn.classList.contains("active");
    if (show !== group.classList.contains("segmented-hover")) {
      group.classList.toggle("segmented-hover", show);
    }
  };
  const grow = () => {
    const want = !reducedMotion()
      && (group.classList.contains("segmented-hover") || (CAN_HOVER.matches && group.matches(":hover")));
    if (want === hovered) return;
    hovered = want;
    const now = performance.now();
    tw.S = { from: val(tw.S, now), to: want ? HOVER_SCALE : 1, t0: now, dur: HOVER_MS, ease: HOVER_EASE };
    draw(now);
  };
  // The tinted button: the hovered one, else the keyboard-focused one (a
  // mouse click focuses the segment it activates, where the tint is
  // hidden anyway). Re-evaluated on every pointer / focus change and on
  // every class change, e.g. the click that makes the tinted button active.
  const focused = () => (group.contains(document.activeElement) ? document.activeElement.closest("button") : null);
  const update = () => {
    showHover(group.querySelector("button:hover") || focused());
    grow();
  };
  group.addEventListener("mouseover", update);
  group.addEventListener("mouseleave", update);
  group.addEventListener("focusin", update);
  group.addEventListener("focusout", () => requestAnimationFrame(update));   // once focus has moved on

  new MutationObserver(() => {
    place();
    update();
  }).observe(group, {
    attributes: true, attributeFilter: ["class"], subtree: true, childList: true,
  });
  new ResizeObserver(place).observe(group);
  place();
  // Motion only after the first placement, so the card appears in place
  // instead of sliding in from the left edge.
  requestAnimationFrame(() => requestAnimationFrame(() => group.classList.add("segmented-ready")));
}
