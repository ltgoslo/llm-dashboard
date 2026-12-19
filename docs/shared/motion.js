// Motion shared by the dashboards' controls: the curves, the pop-up lists'
// way out of their buttons and back (the dropdowns, the examples picker),
// the swing of a hanging label (the size slider's), and the folding of
// <details> and sections. Everything runs on Web Animations, with
// keyframes worked out ahead, so the browser's compositor plays them on
// even while a chart redraws (a fold's height excepted); all of it stays
// put under prefers-reduced-motion.

const REDUCED = window.matchMedia("(prefers-reduced-motion: reduce)");
export const reducedMotion = () => REDUCED.matches;

/** The page's curve for things that arrive: a fast start, a long settle
 *  (the details drawer's, model-detail.js detailMotion). */
export const EASE_OUT = "cubic-bezier(0.32, 0.72, 0, 1)";

/** A CSS cubic-bezier timing function as a function of time (0–1). */
export function cubicBezier(x1, y1, x2, y2) {
  const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
  const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
  const sx = (t) => ((ax * t + bx) * t + cx) * t;
  const sy = (t) => ((ay * t + by) * t + cy) * t;
  const dx = (t) => (3 * ax * t + 2 * bx) * t + cx;
  return (x) => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    let t = x;
    for (let i = 0; i < 8; i++) {          // Newton, then bisection if it stalls
      const err = sx(t) - x;
      if (Math.abs(err) < 1e-6) return sy(t);
      const d = dx(t);
      if (Math.abs(d) < 1e-6) break;
      t -= err / d;
    }
    let lo = 0, hi = 1;
    t = x;
    for (let i = 0; i < 30; i++) {
      const v = sx(t);
      if (Math.abs(v - x) < 1e-6) break;
      if (v < x) lo = t; else hi = t;
      t = (lo + hi) / 2;
    }
    return sy(t);
  };
}

// ── Pop-up lists ──────────────────────────────────────────────────────
// A list opens out of its button: its sheet (a stand-in with the list's
// background, border and shadow) grows from behind the button, the
// button's size and corners, to the list's box and corners, and the
// rows show as the sheet reaches them. The part of the sheet still behind
// the button is cut away (the button stays on top, whatever the stacking
// of the page around it). Closing, the list fades into its button's side.

const OPEN_MS = 300;
const CLOSE_MS = 140;
const SHADOW_ROOM = 48;   // px of the sheet's shadow kept clear of its cut

const px = (v) => `${Math.round(v * 100) / 100}px`;

/** Grow `popup` (laid out in its final place, visible) out of `source`.
 *  Returns { cancel() } to stop it at once (popup in its final look), or
 *  null when there is nothing to animate. */
export function popOpen(source, popup) {
  if (reducedMotion()) return null;
  const s = source.getBoundingClientRect();
  const p = popup.getBoundingClientRect();
  if (!s.width || !p.width || !p.height) return null;
  const below = p.top >= s.top + s.height / 2;

  const cs = getComputedStyle(popup);
  const src = getComputedStyle(source);
  const shell = document.createElement("div");
  shell.className = "pop-shell";
  shell.setAttribute("aria-hidden", "true");
  // In the popup's containing block, right under it in the stacking order.
  const base = { left: parseFloat(cs.left) || 0, top: parseFloat(cs.top) || 0 };
  shell.style.position = cs.position;
  shell.style.zIndex = cs.zIndex;
  shell.style.left = px(base.left);
  shell.style.top = px(base.top);
  popup.before(shell);

  const toLocal = (r) => ({
    left: base.left + r.left - p.left, top: base.top + r.top - p.top, width: r.width, height: r.height,
  });
  const from = toLocal(s), to = toLocal(p);
  const r0 = parseFloat(src.borderTopLeftRadius) || 0;
  const r1 = parseFloat(cs.borderTopLeftRadius) || 0;
  // The cut: the sheet shows only beyond the button's far edge (below it,
  // or above it for a list that opens upwards), wherever the sheet is.
  const cut = (box) => (below
    ? `inset(${px(s.bottom - (p.top + box.top - to.top))} -${SHADOW_ROOM}px -${SHADOW_ROOM}px -${SHADOW_ROOM}px)`
    : `inset(-${SHADOW_ROOM}px -${SHADOW_ROOM}px ${px(p.top + box.top - to.top + box.height - s.top)} -${SHADOW_ROOM}px)`);
  const frame = (box, r) => ({
    left: px(box.left), top: px(box.top), width: px(box.width), height: px(box.height),
    borderRadius: px(r), clipPath: cut(box),
  });
  const timing = { duration: OPEN_MS, easing: EASE_OUT };
  const sheet = shell.animate([frame(from, r0), frame(to, r1)], { ...timing, fill: "forwards" });

  // The rows: seen through the sheet's box, fading in as it opens.
  const window_ = (box, r) => `inset(${px(box.top - to.top)} ${px(to.left + to.width - box.left - box.width)} ${px(to.top + to.height - box.top - box.height)} ${px(box.left - to.left)} round ${px(r)})`;
  popup.classList.add("pop-morphing");
  const rows = popup.animate(
    [{ clipPath: window_(from, r0) }, { clipPath: window_(to, r1) }],
    timing,
  );
  const fade = popup.animate([{ opacity: 0 }, { opacity: 1 }], { duration: OPEN_MS * 0.55, delay: OPEN_MS * 0.08, easing: "ease-out", fill: "backwards" });

  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    sheet.cancel(); rows.cancel(); fade.cancel();
    shell.remove();
    popup.classList.remove("pop-morphing");
  };
  rows.finished.then(finish, () => {});
  return { cancel: finish };
}

/** Fade `popup` away into `source`'s side, then call `done` (which takes
 *  it off the page). Returns { cancel() }: `done` at once. */
export function popClose(source, popup, done) {
  const s = source.getBoundingClientRect();
  const p = popup.getBoundingClientRect();
  if (reducedMotion() || !p.width) { done(); return null; }
  const below = p.top >= s.top + s.height / 2;
  // Shrink towards the button: the list's edge by it, under its middle.
  const ox = Math.max(0, Math.min(p.width, s.left + s.width / 2 - p.left));
  popup.style.transformOrigin = `${px(ox)} ${below ? "0px" : "100%"}`;
  popup.classList.add("pop-closing");
  const anim = popup.animate([
    { opacity: 1, transform: "none" },
    { opacity: 0, transform: `translateY(${below ? -6 : 6}px) scale(0.96)` },
  ], { duration: CLOSE_MS, easing: "cubic-bezier(0.4, 0, 1, 1)", fill: "forwards" });
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    anim.cancel();
    popup.classList.remove("pop-closing");
    popup.style.transformOrigin = "";
    done();
  };
  anim.finished.then(end, () => {});
  return { cancel: end };
}

// ── A hanging label's swing ───────────────────────────────────────────
// The label hangs from a point (its transform-origin) that is moved
// sideways; it tilts back against the motion, as if it had weight, and
// swings on a little past upright when the motion stops. A damped spring
// for the angle, pushed by the point's velocity: each move of `dx` px
// adds `dx * push` deg/s to the angular velocity, so a steady drag holds
// the label at a tilt that grows with the speed, and a stop lets it swing
// back through upright and settle. Played as Web Animations of `rotate`,
// one per push, sampled from the spring's exact solution.

export function createSwing(el, {
  hz = 1.9,          // the swing's own frequency
  damping = 0.3,     // ratio to critical damping: under 1 swings past upright
  push = 3.2,        // deg/s of angular velocity per px moved
  maxDeg = 11,       // largest tilt, about
} = {}) {
  const w0 = 2 * Math.PI * hz;
  const wd = w0 * Math.sqrt(1 - damping * damping);
  const decay = damping * w0;
  const maxVel = maxDeg * w0;     // a velocity that swings out to about maxDeg
  let t0 = 0, A = 0, B = 0;       // θ(t) = e^(−decay·t)(A cos wd·t + B sin wd·t), t from t0
  let anim = null;
  const at = (t) => {
    const e = Math.exp(-decay * t), c = Math.cos(wd * t), s = Math.sin(wd * t);
    return {
      angle: e * (A * c + B * s),
      vel: e * ((-decay * A + wd * B) * c + (-decay * B - wd * A) * s),
    };
  };
  return {
    kick(dx) {
      if (reducedMotion() || !dx) return;
      const now = performance.now();
      const { angle, vel } = at((now - t0) / 1000);
      const v = maxVel * Math.tanh((vel + dx * push) / maxVel);   // soft cap
      t0 = now;
      A = angle;
      B = (v + decay * A) / wd;
      // Until the swing is under a twentieth of a degree.
      const amp = Math.hypot(A, B);
      const T = amp > 0.05 ? Math.min(2.5, Math.log(amp / 0.05) / decay) : 0;
      anim?.cancel();
      anim = null;
      if (!T) { el.style.rotate = ""; return; }
      const steps = Math.max(2, Math.ceil(T * 60));
      const frames = [];
      for (let i = 0; i <= steps; i++) {
        const t = (i / steps) * T;
        frames.push({ rotate: `${(Math.exp(-decay * t) * (A * Math.cos(wd * t) + B * Math.sin(wd * t))).toFixed(3)}deg` });
      }
      frames[frames.length - 1].rotate = "0deg";
      anim = el.animate(frames, { duration: T * 1000, easing: "linear" });
    },
    stop() {
      anim?.cancel();
      anim = null;
      A = B = 0;
    },
  };
}

// ── Folding ───────────────────────────────────────────────────────────
// A <details> (the About panel, the chart's description, the task
// descriptions, the examples' reasoning and other responses) and a section
// (the Tasks and Models sections, on a phone) fold away and unfold to their
// height. The box's height is animated between the heights of its two
// states, each measured as laid out, not to `auto` (which only Chromium
// animates); its content stays laid out whole, cut off at the box's bottom
// as it moves.
// A <details> opens and closes as ever, `open`, toggle event and chevron
// at once: the class fold-closing keeps the content of one closing shown
// until the motion ends (style.css).

const FOLD_ROOM = 6;    // px past a box's top and sides still shown as it folds (focus rings)
const foldMs = (dist) => Math.min(450, 240 + dist * 0.1);
const folds = new WeakMap();   // box → its fold under way: { anim, onEnd, fade }
const HELD = ["boxSizing", "height", "overflow", "overflowClipMargin", "contain", "clipPath"];

/** Hold `box` at height `h` (px), cutting its content off at the bottom:
 *  a card (a box with padding) inside its padding, leaving its border,
 *  corners and shadow whole (Safari, without overflow-clip-margin, at the
 *  padding's edge); any other box exactly at its bottom edge, a clip-path
 *  leaving room above and beside it for its summary's focus ring, and
 *  layout containment keeping the content cut off out of the page's
 *  scrolling length, as the clip of a card does. */
function hold(box, h) {
  const cs = getComputedStyle(box);
  const card = parseFloat(cs.paddingBottom) + parseFloat(cs.borderBottomWidth) >= FOLD_ROOM;
  Object.assign(box.style, { boxSizing: "border-box", height: `${h}px` }, card
    ? { overflow: "clip", overflowClipMargin: `content-box ${FOLD_ROOM}px` }
    : { contain: "layout", clipPath: `inset(-${FOLD_ROOM}px -${FOLD_ROOM}px 0 -${FOLD_ROOM}px)` });
}
function release(box) {
  for (const p of HELD) box.style[p] = "";
}

/** Run `measure`, which may shorten the page for a moment, leaving every
 *  scroll position around `el` where it was: a page made shorter than its
 *  scroll position pulls it back at once (Firefox), and would stay so. */
function keepScroll(el, measure) {
  const kept = [];
  for (let e = el.parentElement; e; e = e.parentElement) {
    if (e.scrollTop || e.scrollLeft) kept.push([e, e.scrollTop, e.scrollLeft]);
  }
  const value = measure();
  for (const [e, top, left] of kept) {
    if (e.scrollTop !== top) e.scrollTop = top;
    if (e.scrollLeft !== left) e.scrollLeft = left;
  }
  return value;
}

/** The first box after `el` in the page's flow (null at the page's end). */
function nextInFlow(el) {
  for (let e = el; e && e !== document.body; e = e.parentElement) {
    for (let n = e.nextElementSibling; n; n = n.nextElementSibling) {
      const cs = getComputedStyle(n);
      if (!/^(none|contents)$/.test(cs.display) && cs.position !== "absolute" && cs.position !== "fixed") return n;
    }
  }
  return null;
}

/** The height to hold `box` at to leave the page below it where its own
 *  height leaves it: held, a box keeps its content's last margin inside
 *  it, which otherwise folds out through its bottom edge. */
function flowHeight(box) {
  const h = box.getBoundingClientRect().height;
  const next = nextInFlow(box);
  if (!next) return h;
  return keepScroll(box, () => {
    const y = next.getBoundingClientRect().top;
    hold(box, h);
    const shift = y - next.getBoundingClientRect().top;
    release(box);
    return h + shift;
  });
}

/** Where the content of held `box` ends, from its top: its last box's
 *  bottom edge and margin (both inside a held box). */
function contentEnd(box) {
  let last = box.lastElementChild;
  while (last && !last.getClientRects().length) last = last.previousElementSibling;
  if (!last) return 0;
  return last.getBoundingClientRect().bottom + parseFloat(getComputedStyle(last).marginBottom)
    - box.getBoundingClientRect().top;
}

/** Fold `box` from height `from` to `to`; `onEnd` runs when it gets there
 *  (not when another fold of it takes over). Unfolding (`follow`), it
 *  heads for its content's new end if that grows or shrinks on the way
 *  (a response that loads as it unfolds). Returns the fold. */
function startFold(box, from, to, onEnd, { follow = false } = {}) {
  hold(box, to);
  const fold = { anim: null, onEnd, fade: null, ro: null, to };
  const play = (a, b) => {
    fold.anim?.cancel();
    const anim = box.animate({ height: [`${a}px`, `${b}px`] }, {
      duration: foldMs(Math.abs(b - a)), easing: EASE_OUT,
    });
    fold.anim = anim;
    anim.finished.then(() => { if (folds.get(box) === fold && fold.anim === anim) stopFold(box, true); }, () => {});
  };
  folds.set(box, fold);
  play(from, to);
  if (follow) {
    const end0 = contentEnd(box);
    fold.ro = new ResizeObserver(() => {
      if (folds.get(box) !== fold) return;
      const next = to + contentEnd(box) - end0;
      if (Math.abs(next - fold.to) < 0.5) return;
      const now = box.getBoundingClientRect().height;
      fold.to = next;
      box.style.height = `${next}px`;
      play(now, next);
    });
    for (const child of box.children) fold.ro.observe(child);
  }
  return fold;
}

/** Stop `box`'s fold, if any: free its height, and run its end or not. */
function stopFold(box, end) {
  const fold = folds.get(box);
  if (!fold) return;
  folds.delete(box);
  fold.ro?.disconnect();
  fold.anim?.cancel();
  fold.fade?.cancel();
  release(box);
  if (end) fold.onEnd?.();
}

/** A click on a <details>'s summary, before the toggle it makes: fold it. */
function onSummaryClick(e) {
  if (e.defaultPrevented || e.button !== 0 || reducedMotion()) return;
  const summary = e.target.closest?.("summary");
  const details = summary?.parentElement;
  if (details?.localName !== "details" || details.querySelector(":scope > summary") !== summary) return;
  // A link or control in the summary takes the click itself.
  if (e.target.closest("a[href], button, input, select, textarea, label, summary") !== summary) return;
  const opening = !details.open;
  const from = folds.has(details) || opening
    ? details.getBoundingClientRect().height
    : flowHeight(details);
  stopFold(details, false);
  if (opening) {
    // Held at its height until the toggle, and whatever fills the content
    // on it (the examples' other responses), has run.
    hold(details, from);
    const fold = { anim: null, onEnd: null, fade: null };
    folds.set(details, fold);
    const start = () => {
      if (folds.get(details) !== fold) return;
      folds.delete(details);
      release(details);
      details.classList.remove("fold-closing");
      if (details.open) startFold(details, from, flowHeight(details), null, { follow: true });
    };
    details.addEventListener("toggle", start, { once: true });
    requestAnimationFrame(() => { if (!details.open) start(); });   // it did not open after all
  } else {
    details.classList.remove("fold-closing");
    const to = keepScroll(details, () => {
      details.classList.add("fold-measure");
      const h = details.getBoundingClientRect().height;
      details.classList.remove("fold-measure");
      return h;
    });
    details.classList.add("fold-closing");
    const fold = startFold(details, from, to, () => details.classList.remove("fold-closing"));
    requestAnimationFrame(() => { if (details.open && folds.get(details) === fold) stopFold(details, true); });
  }
}

let folding = false;
/** Fold the page's <details> as they open and close (where the browser
 *  has ::details-content, which keeps a closing one's content shown). */
export function enableFolding() {
  if (folding || !CSS.supports("selector(::details-content)")) return;
  folding = true;
  document.addEventListener("click", onSummaryClick);
}

/** Fold section `box` away (`open` false) or out. `setFolded(folded)` puts
 *  it in either state; folding away, it keeps its unfolded state, with the
 *  class fold-closing for its chevron, until the motion ends. `fade`: an
 *  element (the section's toolbar) to fade out and in along. */
export function foldSection(box, open, setFolded, { fade } = {}) {
  if (reducedMotion()) {
    stopFold(box, false);
    box.classList.remove("fold-closing");
    setFolded(!open);
    return;
  }
  const from = folds.has(box) || open ? box.getBoundingClientRect().height : flowHeight(box);
  stopFold(box, false);
  box.classList.remove("fold-closing");
  if (open) {
    setFolded(false);
    const fold = startFold(box, from, flowHeight(box), null, { follow: true });
    fold.fade = fade?.animate({ opacity: [0, 1] }, { duration: 220, easing: "ease-out" }) || null;
  } else {
    const to = keepScroll(box, () => {
      setFolded(true);
      const h = box.getBoundingClientRect().height;
      setFolded(false);
      return h;
    });
    box.classList.add("fold-closing");
    const fold = startFold(box, from, to, () => {
      box.classList.remove("fold-closing");
      setFolded(true);
    });
    fold.fade = fade?.animate({ opacity: [1, 0] }, { duration: 160, easing: "ease-in", fill: "forwards" }) || null;
  }
}
