// Sliding thumb of the segmented button groups (.shot-toggle: the shot,
// error-band and WSM-window toggles, the details' shots). The selected
// option rides on a proud white card (style.css .seg-thumb), which this
// module keeps on the active button: when another segment becomes
// .active, the card swiftly moves there with some give, its nearer edge
// leading and its farther edge starting late and catching up, so it
// stretches on the way and lands at its own width. While the group is
// hovered (or an inactive segment keyboard-focused, .segmented-hover) the
// card grows a little in place. With a mouse the card can also be dragged
// along the rail and dropped on another option (see "Dragging the card").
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
const PRESS_MS = 80;       // held down: pressed in quickly (style.css --control-press-scale)
const FRAME_MS = 1000 / 60;
const CAN_HOVER = window.matchMedia("(hover: hover)");
const DRAG_START_PX = 3;   // a press on the card moving this far sideways picks it up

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
  let scaled = 1;   // the card's scale it is on its way to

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

  /** Put the card on the active button: at once, or moving there if the
   *  active button changed (or `settle`: back from a drag, to the same). */
  const place = ({ settle = false } = {}) => {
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
    if (drag?.started) return;   // the card is the pointer's until it lets go
    // The card overhangs its button by the rail's step and border on each side.
    const step = parseFloat(getComputedStyle(group).getPropertyValue("--rail-step")) || 0;
    const L = active.offsetLeft;
    const R = active.offsetLeft + active.offsetWidth + 2 * (step + 1);
    if (tw.L && tw.L.to === L && tw.R.to === R) { lastActive = active; return; }
    const now = performance.now();
    const moving = (settle || (active !== lastActive && lastActive !== null)) && tw.L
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
  // hover border and shadow, style.css); held down it is pressed in, like a
  // held dropdown (.seg-pressed). (The class is only touched when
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
    const want = reducedMotion() ? 1
      : drag ? parseFloat(getComputedStyle(group).getPropertyValue("--control-press-scale")) || 1
      : group.classList.contains("segmented-hover") || (CAN_HOVER.matches && group.matches(":hover")) ? HOVER_SCALE
      : 1;
    if (want === scaled) return;
    scaled = want;
    const now = performance.now();
    tw.S = { from: val(tw.S, now), to: want, t0: now, dur: drag ? PRESS_MS : HOVER_MS, ease: HOVER_EASE };
    draw(now);
  };
  // The tinted button: the hovered one, else the keyboard-focused one. Only
  // focus the keyboard gave (:focus-visible): a press with the mouse focuses
  // its segment too (in Chrome), and after the card was dragged off it, that
  // segment is no longer the active one but must not look hovered.
  // Re-evaluated on every pointer / focus change and on every class change,
  // e.g. the click that makes the tinted button active.
  const focused = () => {
    const a = document.activeElement;
    return group.contains(a) && a.matches(":focus-visible") ? a.closest("button") : null;
  };
  const update = () => {
    showHover(group.querySelector("button:hover") || focused());
    grow();
  };
  group.addEventListener("mouseover", update);
  group.addEventListener("mouseleave", update);
  group.addEventListener("focusin", update);
  group.addEventListener("focusout", () => requestAnimationFrame(update));   // once focus has moved on

  // Holding the card down (any pointer) presses it in. Dragging it, with a
  // mouse: a press on the selected option that moves sideways picks it up. It follows the pointer along the rail,
  // taking on the width of the options it passes, and the label under its
  // middle darkens as the selected one's. Let go, the option under its
  // middle is clicked (the page's own handler selects it) and the card
  // moves into its place as after any click; on the same option, it moves
  // back. A press that doesn't move is a click, as before.
  let drag = null;
  let swallowClick = false;
  const slots = () => {
    const step = parseFloat(getComputedStyle(group).getPropertyValue("--rail-step")) || 0;
    return [...group.querySelectorAll("button")]
      .filter((b) => b.offsetWidth > 0)
      .map((b) => {
        const w = b.offsetWidth + 2 * (step + 1);
        return { b, c: b.offsetLeft + w / 2, w };
      })
      .sort((a, b) => a.c - b.c);
  };
  /** The card with its middle at `c` (px, the thumb box's), held within the
   *  first and last options' places. */
  const carry = (c) => {
    const s = drag.slots, n = s.length;
    c = Math.min(s[n - 1].c, Math.max(s[0].c, c));
    let i = 0;
    while (i < n - 2 && c > s[i + 1].c) i++;
    const t = (c - s[i].c) / (s[i + 1].c - s[i].c || 1);
    const w = s[i].w + (s[i + 1].w - s[i].w) * t;
    tw.L = still(c - w / 2);
    tw.R = still(c + w / 2);
    draw(performance.now());
    const over = (t < 0.5 ? s[i] : s[i + 1]).b;
    if (over !== drag.over) {
      drag.over.classList.remove("seg-over");
      over.classList.add("seg-over");
      drag.over = over;
    }
  };
  const onMove = (e) => {
    if (!drag || e.pointerId !== drag.id || !drag.canDrag) return;
    const dx = e.clientX - drag.x0;
    if (!drag.started) {
      if (Math.abs(dx) < DRAG_START_PX) return;
      drag.started = true;
      try { group.setPointerCapture(e.pointerId); } catch { /* (the pointer is gone) */ }
      group.classList.add("seg-dragging");
      document.documentElement.classList.add("seg-grabbing");
      drag.over.classList.add("seg-over");
      grow();
    }
    carry(drag.c0 + dx);
  };
  const onEnd = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag;
    drag = null;
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onEnd);
    window.removeEventListener("pointercancel", onEnd);
    group.classList.remove("seg-pressed");
    grow();
    if (!d.started) return;
    group.classList.remove("seg-dragging");
    document.documentElement.classList.remove("seg-grabbing");
    d.over.classList.remove("seg-over");
    // The release's own click (on the group, or on a button the drag ended
    // over) is not a choice: the drop is.
    swallowClick = true;
    setTimeout(() => { swallowClick = false; }, 0);
    if (e.type === "pointerup" && !d.over.classList.contains("active")) {
      // Focus goes with the choice (if the press had put it in the group).
      if (group.contains(document.activeElement)) d.over.focus({ preventScroll: true });
      d.over.click();
    }
    place({ settle: true });
    update();
  };
  group.addEventListener("pointerdown", (e) => {
    if (drag || e.button !== 0) return;
    const btn = e.target.closest?.("button");
    if (!btn || !group.contains(btn) || !btn.classList.contains("active") || !tw.L) return;
    const s = slots();
    const now = performance.now();
    drag = {
      id: e.pointerId, x0: e.clientX, c0: (val(tw.L, now) + val(tw.R, now)) / 2, slots: s, over: btn, started: false,
      canDrag: e.pointerType === "mouse" && s.length >= 2,
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
    group.classList.add("seg-pressed");
    grow();
  });
  group.addEventListener("click", (e) => {
    if (swallowClick && e.isTrusted) { e.stopImmediatePropagation(); e.preventDefault(); }
  }, true);

  new MutationObserver(() => {
    place();
    update();
  }).observe(group, {
    attributes: true, attributeFilter: ["class"], subtree: true, childList: true,
  });
  new ResizeObserver(() => place()).observe(group);
  place();
  // Motion only after the first placement, so the card appears in place
  // instead of sliding in from the left edge.
  requestAnimationFrame(() => requestAnimationFrame(() => group.classList.add("segmented-ready")));
}
