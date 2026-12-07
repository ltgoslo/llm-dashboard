// Sliding thumb of the segmented button groups (.shot-toggle: the shot,
// error-band and WSM-window toggles). The group's stylesheet draws a white
// thumb (::before) positioned by --thumb-left / --thumb-width; this module
// keeps the thumb on the active button, so it slides when another segment
// becomes .active, and toggles .segmented-hover when an inactive segment is
// hovered or keyboard-focused. The buttons themselves and the code toggling
// their .active class are untouched: a MutationObserver watches the class
// changes, a ResizeObserver re-measures when the group's size changes (web
// font arriving, viewport resize, the group becoming visible).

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

  let lastLeft = null, lastWidth = null;
  const place = () => {
    const buttons = group.querySelectorAll("button");
    let active = null;
    for (const b of buttons) {
      const isAct = b.classList.contains("active");
      if (isAct) active = b;
      const pressed = String(isAct);
      if (b.getAttribute("aria-pressed") !== pressed) b.setAttribute("aria-pressed", pressed);
    }
    const left = active ? active.offsetLeft : 0;
    const width = active ? active.offsetWidth : 0;
    if (left !== lastLeft) { lastLeft = left; group.style.setProperty("--thumb-left", `${left}px`); }
    if (width !== lastWidth) { lastWidth = width; group.style.setProperty("--thumb-width", `${width}px`); }
  };

  // Highlight the proud card when an inactive segment is hovered or
  // keyboard-focused; cleared when the pointer leaves or focus moves on.
  // (The class is only touched when it changes: even a no-op classList
  // add/remove rewrites the attribute, which the MutationObserver below
  // would see and re-run this, without end.)
  const showHover = (btn) => {
    const show = !!btn && !btn.classList.contains("active");
    if (show !== group.classList.contains("segmented-hover")) {
      group.classList.toggle("segmented-hover", show);
    }
  };
  // The tinted button: the hovered one, else the keyboard-focused one (a
  // mouse click focuses the segment it activates, where the tint is
  // hidden anyway). Re-evaluated on every pointer / focus change and on
  // every class change, e.g. the click that makes the tinted button active.
  const focused = () => (group.contains(document.activeElement) ? document.activeElement.closest("button") : null);
  const update = () => showHover(group.querySelector("button:hover") || focused());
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
  // Transitions only after the first placement, so the thumb appears in
  // place instead of sliding in from the left edge.
  requestAnimationFrame(() => requestAnimationFrame(() => group.classList.add("segmented-ready")));
}
