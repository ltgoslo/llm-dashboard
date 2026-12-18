// Shared "training progress" line-chart logic.
//
// Norolmo uses this for a single trajectory (NorOLMo) plus ablation lines,
// and multisynt uses it for multiple base models per language. Both look the
// same from the renderer's perspective: a list of trajectories, each with a
// name, color, and {x: scoreObj} data map.
//
// Each dashboard supplies:
//   - getTrajectories(): [{name, color, dataSource, checkpoints()}, ...]
//       dataSource — the {xKey: {bench: {shot: {metric: scoreObj}}}} map
//       checkpoints() — sorted numeric x values for this trajectory
//       optional: reference (a model evaluated once: a dashed horizontal
//       line), markersOnly (a single model: markers without a line, its CI
//       as an error bar), emphasized (a final model: star markers, thicker),
//       legendGroup, zorder, context (see makeXScale), connectFrom (the
//       key of the trajectory it starts from, or of config.originPoint:
//       see pushConnectors)
//   - lockAxes: no zooming or panning of the chart
//   - originPoint: optional { key, x (tokens), from (a trajectory's key) }:
//       an invisible point where runs start (connectFrom: key), its score
//       extrapolated from the first two plotted points of `from`
//   - xToTokens(x): converts a checkpoint key to a token value for the x-axis
//                   (identity for multisynt where keys are already tokens-B;
//                    multiplies by TOKENS_PER_STEP for norolmo)
//   - xAxisLabel: "tokens (B)" or similar
//   - getXAxisTickFormat(x): formats a hover-title (optional)
//   - normAcrossTrajectories: reference set of the min-max / z-score
//     normalizations spans every trajectory's checkpoints (multisynt, where
//     the trajectories are different models) instead of each trajectory's own
//   - yRangeFit: the y-axis is fitted to exactly the plotted points (and
//     bands, when shown) of the displayed shot on every render — always
//     fully zoomed, no floor at 0 (multisynt). Without it the range is
//     computed up front by forEachRangeSlice: over every shot for stable
//     axes when switching shots, or tightly with yRangeSkipFirst.
//   - onSeries(series, baseline): optional, called after each render with
//     the plotted series — [{name, key, xs, ys}] per trajectory (tokens and
//     displayed scores) — and where a chance-level model would be plotted
//     (each task's chance level through the same rescaling, aggregated like
//     the scores over the tasks that have one; 0 when none has), for the
//     signal measures

import { state } from "./state.js";
import {
  getScore, getCombinedCI, scaleCIDistances, applyNorm,
  aggregateScores, isAggregateSelection, isMacroSelection, getAggregatedTasks,
  getEffectiveMetric, formatTitleWithShot, capitalize, taskTitleDescription,
  wantCI, normNeedsAllValues, scoreDecimals, isRawScaleMetric, isLowerIsBetter,
  taskRandomBaseline, hasRandomBaseline, taskBaseMetric,
} from "./core.js";
import {
  getPlotlyLayout, plotChart,
  makeBandTrace, computeYRange, computeYMax, computeFitRange, makeYAxis,
  X_TICK_FONT, AXIS_TITLE_FONT, GRID_COLOR, axisTitleSpec, measureYAxisMarginLeft, hexToRgba,
  tabularText, TABULAR_TICKS,
} from "./chart.js";
import {
  showTooltip, hideTooltip, num,
  populateMetricSelector, hideMetricSelector, setChartHeader,
  defaultTaskDisplayName,
} from "./ui.js";

// Floating legend cards inside the plot: solid white, bordered like the
// controls (--control-border, read in legendFor); style.css gives their
// background rect the controls' corner radius and drop shadow via `legend-card`.
// They sit in a corner of the plot (config.legendPosition, default
// bottom-right; "auto": the one covering the least of it, see placeLegendAuto).
// Plotly has no legend padding, but it lays its border width out as space:
// the entries start `borderwidth` px in, the card (rect.bg) only half that,
// so LEGEND_PAD px more padding on each side is a border 2 × LEGEND_PAD px
// wider; style.css draws it 1px wide all the same. The card's outer edge
// then sits LEGEND_PAD px inside the corner's anchor point, so legendCorner
// moves that point LEGEND_PAD px outwards: the card keeps its place.
const LEGEND_PAD = 6;
const LEGEND_CARD = { bgcolor: "#ffffff", borderwidth: 1 + 2 * LEGEND_PAD };
const LEGEND_CORNERS = {
  "bottom-right": { x: 0.985, y: 0.02, xanchor: "right", yanchor: "bottom" },
  "top-left": { x: 0.015, y: 0.98, xanchor: "left", yanchor: "top" },
  "top-right": { x: 0.985, y: 0.98, xanchor: "right", yanchor: "top" },
  "bottom-left": { x: 0.015, y: 0.02, xanchor: "left", yanchor: "bottom" },
};

/** A corner's legend position on a plot area of `size` px ({w, h}), its
 *  anchor point moved LEGEND_PAD px outwards (see LEGEND_PAD). */
function legendCorner(corner, size) {
  const c = LEGEND_CORNERS[corner];
  return {
    ...c,
    x: c.x + (c.xanchor === "right" ? 1 : -1) * LEGEND_PAD / size.w,
    y: c.y + (c.yanchor === "top" ? 1 : -1) * LEGEND_PAD / size.h,
  };
}

/** The controls' border colour from the stylesheet (--control-border). */
function controlBorderColor() {
  return getComputedStyle(document.documentElement).getPropertyValue("--control-border").trim()
    || "rgba(100, 116, 139, 0.4)";
}

// Line/marker sizing — base values used when building traces, hover values
// applied to the whole hovered run via setTraceEmphasis().
const LINE_WIDTH = 2.5, LINE_WIDTH_HOVER = 4.5;
const MARKER_SIZE = 6.5, MARKER_SIZE_HOVER = 9.5;
// Emphasized ("final model") runs: thicker at rest, thicker still on hover.
const LINE_WIDTH_FINAL = 4, LINE_WIDTH_FINAL_HOVER = 6;
const MARKER_SIZE_FINAL = 12.5, MARKER_SIZE_FINAL_HOVER = 15;

/** Base/hover line-width and marker-size for a trajectory, depending on
 *  whether it's flagged `emphasized` (a final-model run). Stored on each
 *  line trace as `_emph` so setTraceEmphasis can restore the right base. */
function emphasisFor(traj) {
  return traj && traj.emphasized
    ? { baseW: LINE_WIDTH_FINAL, baseS: MARKER_SIZE_FINAL,
        hoverW: LINE_WIDTH_FINAL_HOVER, hoverS: MARKER_SIZE_FINAL_HOVER, symbol: "star" }
    : { baseW: LINE_WIDTH, baseS: MARKER_SIZE,
        hoverW: LINE_WIDTH_HOVER, hoverS: MARKER_SIZE_HOVER, symbol: "circle" };
}

/** The line traces emphasized together with trace `curve`: every line of
 *  its legend group (runs sharing one legend entry, see legendGroupOf);
 *  bands, which share the group, excluded. */
function emphasisGroup(data, curve) {
  const tr = curve != null ? data[curve] : null;
  if (!tr) return [];
  if (tr.legendgroup == null) return [curve];
  const out = [];
  data.forEach((t, i) => { if (t.fill !== "toself" && !t._connector && t.legendgroup === tr.legendgroup) out.push(i); });
  return out;
}

/** Emphasize the hovered run: thicken its line and enlarge its markers
 *  (and those of the runs sharing its legend entry). Pass null to clear.
 *  One Plotly.restyle call swaps the previous and new emphasis together; a
 *  same-trace no-op guard keeps mousemoves along a line from re-restyling.
 *  Bands are hoverinfo:"skip", so curve numbers here always refer to line
 *  traces. */
function setTraceEmphasis(curve) {
  const chartEl = document.getElementById("chart");
  if (!chartEl || !chartEl.data) return;
  const prev = chartEl._emphasizedTrace ?? null;
  if (prev === curve) return;
  chartEl._emphasizedTrace = curve;
  const styles = new Map();   // trace index → [line width, marker size]
  for (const i of emphasisGroup(chartEl.data, prev)) {
    const e = chartEl.data[i]._emph;
    styles.set(i, [e ? e.baseW : LINE_WIDTH, e ? e.baseS : MARKER_SIZE]);
  }
  for (const i of emphasisGroup(chartEl.data, curve)) {
    const e = chartEl.data[i]._emph;
    styles.set(i, [e ? e.hoverW : LINE_WIDTH_HOVER, e ? e.hoverS : MARKER_SIZE_HOVER]);
  }
  if (styles.size) {
    const values = [...styles.values()];
    Plotly.restyle(chartEl, {
      "line.width": values.map((v) => v[0]), "marker.size": values.map((v) => v[1]),
    }, [...styles.keys()]);
  }
}

// Hovering a run's line between two checkpoints emphasizes the run too
// (Plotly's hover only picks the checkpoints). A checkpoint hover takes
// precedence, as it also shows that checkpoint's tooltip, and so does a
// hovered legend entry.

/** How close to a drawn line (px from its centre) the pointer must be. */
const SEGMENT_HIT_PX = 6;

function distanceToSegment(px, py, x0, y0, x1, y1) {
  const dx = x1 - x0, dy = y1 - y0;
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, ((px - x0) * dx + (py - y0) * dy) / len2)) : 0;
  return Math.hypot(px - (x0 + t * dx), py - (y0 + t * dy));
}

/** Index of the visible line trace drawn nearest the client point, if
 *  within SEGMENT_HIT_PX, or null. Of lines drawn over each other (a side
 *  run starting on the main line), the one on top: the higher zorder, then
 *  the later trace. */
function lineTraceAt(chartEl, clientX, clientY) {
  const xa = chartEl._fullLayout?.xaxis, ya = chartEl._fullLayout?.yaxis;
  const plot = chartEl.querySelector(".nsewdrag");
  if (!xa || !ya || !plot || !chartEl.data) return null;
  const r = plot.getBoundingClientRect();
  const px = clientX - r.left, py = clientY - r.top;
  if (px < 0 || py < 0 || px > r.width || py > r.height) return null;
  let best = null, bestDistance = Infinity, bestRank = -Infinity;
  chartEl.data.forEach((t, i) => {
    if (t.fill === "toself" || t._connector || t.visible === false || t.visible === "legendonly"
      || !String(t.mode).includes("lines")) return;
    let d = Infinity;
    for (let k = 0; k + 1 < t.x.length; k++) {
      if (t.y[k] == null || t.y[k + 1] == null) continue;
      d = Math.min(d, distanceToSegment(px, py, xa.l2p(t.x[k]), ya.l2p(t.y[k]), xa.l2p(t.x[k + 1]), ya.l2p(t.y[k + 1])));
    }
    if (d > SEGMENT_HIT_PX) return;
    // Within half a pixel counts as the same line: the one on top wins.
    const rank = (t.zorder || 0) * 1e6 + i;
    if (d < bestDistance - 0.5 || (d <= bestDistance + 0.5 && rank > bestRank)) {
      best = i; bestDistance = d; bestRank = rank;
    }
  });
  return best;
}

/** The emphasis the pointer asks for when it is on no checkpoint: the
 *  hovered legend entry's run, else the run whose line it is on. */
function restingEmphasis(chartEl) {
  return chartEl._legendEmphasis ?? chartEl._segmentHover ?? null;
}

/** Bound once per chart container, like attachLegendHoverEmphasis. */
function attachSegmentHover(chartEl) {
  if (chartEl._segmentHoverBound) return;
  chartEl._segmentHoverBound = true;
  chartEl.addEventListener("mousemove", (ev) => {
    const onLegend = ev.target.closest?.(".infolayer .legend");
    chartEl._segmentHover = onLegend ? null : lineTraceAt(chartEl, ev.clientX, ev.clientY);
    if (!chartEl._pointHover) setTraceEmphasis(restingEmphasis(chartEl));
  });
  chartEl.addEventListener("mouseleave", () => {
    chartEl._segmentHover = null;
    if (!chartEl._pointHover) setTraceEmphasis(restingEmphasis(chartEl));
  });
}

/** Map a legend entry's <g class="traces"> element to its trace index in
 *  chartEl.data. Primary: the d3-bound datum (legend items carry their full
 *  trace, whose .index is the position in gd.data). Fallback: match the
 *  legend label against line-trace names (bands carry no name). */
function legendItemTraceIndex(chartEl, item) {
  const d = item.__data__;
  const tr = d && d[0] && d[0].trace;
  if (tr && typeof tr.index === "number") return tr.index;
  const label = item.querySelector(".legendtext")?.textContent;
  if (!label) return null;
  const idx = (chartEl.data || []).findIndex((t) => t.name === label && t.fill !== "toself");
  return idx >= 0 ? idx : null;
}

/** Hovering a legend entry emphasizes its line just like hovering the line
 *  itself. Delegated on the chart container (bound once — the container
 *  div and its listeners survive Plotly re-renders), so it keeps working
 *  after every redraw. Tracks legend-driven emphasis separately so it
 *  never clears an emphasis set by plotly_hover on the lines. */
function attachLegendHoverEmphasis(chartEl) {
  if (chartEl._legendHoverBound) return;
  chartEl._legendHoverBound = true;
  chartEl.addEventListener("mouseover", (ev) => {
    const item = ev.target.closest(".infolayer .traces");
    if (item) {
      const idx = legendItemTraceIndex(chartEl, item);
      if (idx != null) {
        chartEl._legendEmphasis = idx;
        setTraceEmphasis(idx);
      }
    } else if (chartEl._legendEmphasis != null) {
      chartEl._legendEmphasis = null;
      setTraceEmphasis(null);
    }
  });
  chartEl.addEventListener("mouseleave", () => {
    if (chartEl._legendEmphasis != null) {
      chartEl._legendEmphasis = null;
      setTraceEmphasis(null);
    }
  });
}

const NARROW_PROGRESS = "(max-width: 640px)";
function isNarrowProgress() {
  return window.matchMedia(NARROW_PROGRESS).matches;
}

/** Render a progress chart for the current task selection.
 *  config = { getTrajectories, xToTokens, xAxisLabel, hoverXFormat, titlePrefix,
 *             plotlyConfig, legendPosition: "bottom-right"|"top-left"|"top-right"|"bottom-left"|"auto",
 *             onTooltipExtra: optional callback for additional tooltip enrichment } */
export function renderProgressChart(config) {
  // Re-renders rebuild all traces at base width/size; drop any stale
  // emphasis index so it can't restyle the wrong trace later.
  const chartEl = document.getElementById("chart");
  if (chartEl) {
    chartEl._emphasizedTrace = null;
    chartEl._legendEmphasis = null;
    chartEl._segmentHover = null;
    chartEl._pointHover = false;
    chartEl._lastProgressConfig = config;
    attachLegendHoverEmphasis(chartEl);
    attachSegmentHover(chartEl);
    if (!chartEl._narrowProgressBound) {
      chartEl._narrowProgressBound = true;
      window.matchMedia(NARROW_PROGRESS).addEventListener("change", () => {
        if (chartEl._lastProgressConfig) renderProgressChart(chartEl._lastProgressConfig);
      });
    }
  }
  const sel = state.currentTaskSelection;

  if (isAggregateSelection(sel)) {
    hideMetricSelector();
    renderAggregateProgress(config);
  } else if (state.metricsSetup[sel]) {
    populateMetricSelector([sel]);
    renderSingleProgress(config, sel);
  }
}

function legendFor(config, narrow, plotSize) {
  if (narrow) {
    return {
      orientation: "h", x: 0, y: -0.22, xanchor: "left", yanchor: "top",
      bgcolor: "rgba(0,0,0,0)", borderwidth: 0,
    };
  }
  const corner = config.legendPosition === "auto"
    ? document.getElementById("chart")?._legendCorner ?? "bottom-right"
    : config.legendPosition in LEGEND_CORNERS ? config.legendPosition : "bottom-right";
  return { ...legendCorner(corner, plotSize), ...LEGEND_CARD, bordercolor: controlBorderColor() };
}

// placeLegendAuto: what the legend card covers. Lines, markers, error bars
// and text count fully, CI bands (a lighter cover) at BAND_INK; a reference
// model's flat line and band not at all (they span the whole axis, so a
// corner card never hides what they show). Marks are widened by INK_PAD px
// and the card by CARD_PAD px, so a near miss counts too. Ties (within
// TIE_SHARE of the card's area) go to the corner listed first in
// LEGEND_CORNERS.
const BAND_INK = 0.35, INK_PAD = 2, CARD_PAD = 4, TIE_SHARE = 0.005;
let inkCanvas = null;

/** Draw what the plot shows (visible traces and annotations) on a canvas the
 *  size of the plot area, in its pixel coordinates; ink = alpha. */
function plotInk(chartEl) {
  const fl = chartEl._fullLayout, { w, h } = fl._size;
  inkCanvas ??= document.createElement("canvas");
  inkCanvas.width = Math.ceil(w);
  inkCanvas.height = Math.ceil(h);
  const ctx = inkCanvas.getContext("2d", { willReadFrequently: true });
  ctx.clearRect(0, 0, inkCanvas.width, inkCanvas.height);
  ctx.fillStyle = ctx.strokeStyle = "#000";
  ctx.lineJoin = ctx.lineCap = "round";
  const xa = fl.xaxis, ya = fl.yaxis;
  const px = (x, y) => (x == null || y == null || !Number.isFinite(+y) ? null : [xa.l2p(x), ya.l2p(y)]);
  // A path through the points; a gap (null) starts a new piece.
  const trace = (pts) => {
    ctx.beginPath();
    let open = false;
    for (const p of pts) {
      if (!p) { open = false; continue; }
      if (open) ctx.lineTo(p[0], p[1]); else ctx.moveTo(p[0], p[1]);
      open = true;
    }
  };
  const refGroups = new Set(chartEl.data.filter((t) => t._reference).map((t) => t.legendgroup));
  for (const t of chartEl.data) {
    if (t.visible === false || t.visible === "legendonly" || !t.x || !t.y) continue;
    if (t._reference || (t.legendgroup != null && refGroups.has(t.legendgroup))) continue;
    const pts = t.x.map((x, i) => px(x, t.y[i]));
    if (t.fill === "toself") {
      ctx.globalAlpha = BAND_INK;
      trace(pts);
      ctx.fill();
      continue;
    }
    ctx.globalAlpha = 1;
    const mode = t.mode ?? "lines+markers";
    if (mode.includes("lines")) {
      ctx.lineWidth = (t.line?.width ?? 2) + 2 * INK_PAD;
      trace(pts);
      ctx.stroke();
    }
    if (mode.includes("markers")) {
      const r = (t.marker?.size ?? 6) / 2 + INK_PAD;
      ctx.beginPath();
      for (const p of pts) if (p) { ctx.moveTo(p[0] + r, p[1]); ctx.arc(p[0], p[1], r, 0, 2 * Math.PI); }
      ctx.fill();
    }
    const err = t.error_y;
    if (err && err.visible !== false && Array.isArray(err.array)) {
      ctx.lineWidth = (err.thickness ?? 2) + 2 * INK_PAD;
      ctx.beginPath();
      pts.forEach((p, i) => {
        if (!p) return;
        const y = +t.y[i], hi = err.array[i] ?? 0, lo = (err.arrayminus ?? err.array)[i] ?? 0;
        ctx.moveTo(p[0], ya.l2p(y + hi));
        ctx.lineTo(p[0], ya.l2p(y - lo));
      });
      ctx.stroke();
    }
  }
  // Text on the plot (e.g. a squeezed zone's caption) counts fully.
  const svg = chartEl.querySelector(".main-svg")?.getBoundingClientRect();
  if (svg) {
    ctx.globalAlpha = 1;
    chartEl.querySelectorAll(".infolayer .annotation").forEach((a) => {
      const r = a.getBoundingClientRect();
      ctx.fillRect(r.left - svg.left - fl._size.l, r.top - svg.top - fl._size.t, r.width, r.height);
    });
  }
  return ctx;
}

/** config.legendPosition "auto": move the legend card to the corner where it
 *  covers the least of the plot (scored on a raster of it, see plotInk).
 *  Runs after each render and resize, not on legend clicks (the card stays
 *  under the pointer); the corner is kept on the chart element for the
 *  next render's layout, which then starts where it was. */
function placeLegendAuto(chartEl) {
  const fl = chartEl?._fullLayout;
  if (!fl?.showlegend || isNarrowProgress()) return;
  const card = chartEl.querySelector(".infolayer .legend .bg")?.getBoundingClientRect();
  if (!card?.width) return;
  const ctx = plotInk(chartEl);
  const W = ctx.canvas.width, H = ctx.canvas.height;
  const cover = (corner) => {
    const c = LEGEND_CORNERS[corner];
    const left = c.x * fl._size.w - (c.xanchor === "right" ? card.width : 0);
    const top = (1 - c.y) * fl._size.h - (c.yanchor === "bottom" ? card.height : 0);
    const x0 = Math.max(0, Math.floor(left - CARD_PAD)), y0 = Math.max(0, Math.floor(top - CARD_PAD));
    const x1 = Math.min(W, Math.ceil(left + card.width + CARD_PAD));
    const y1 = Math.min(H, Math.ceil(top + card.height + CARD_PAD));
    if (x1 <= x0 || y1 <= y0) return 0;
    const px = ctx.getImageData(x0, y0, x1 - x0, y1 - y0).data;
    let sum = 0;
    for (let i = 3; i < px.length; i += 4) sum += px[i];
    return sum / 255;
  };
  const tie = card.width * card.height * TIE_SHARE;
  let best = null, bestCover = Infinity;
  for (const corner of Object.keys(LEGEND_CORNERS)) {
    const c = cover(corner);
    if (c < bestCover - tie) { best = corner; bestCover = c; }
  }
  // Also after a resize in the same corner: the LEGEND_PAD offset is in px.
  const now = fl.legend;
  const want = legendCorner(best, fl._size);
  chartEl._legendCorner = best;
  if (now.xanchor === want.xanchor && now.yanchor === want.yanchor
      && Math.abs(now.x - want.x) * fl._size.w < 0.5 && Math.abs(now.y - want.y) * fl._size.h < 0.5) return;
  Plotly.relayout(chartEl, {
    "legend.x": want.x, "legend.y": want.y,
    "legend.xanchor": want.xanchor, "legend.yanchor": want.yanchor,
  });
}

/** After a render: place the legend (config.legendPosition "auto"), and
 *  again whenever Plotly resizes the chart to its container. */
function afterProgressDraw(config, drawn) {
  if (config.legendPosition !== "auto") return;
  const chartEl = document.getElementById("chart");
  Promise.resolve(drawn).then(() => placeLegendAuto(chartEl));
  if (chartEl?.on && !chartEl._legendAutoResizeBound) {
    chartEl._legendAutoResizeBound = true;
    chartEl.on("plotly_relayout", (ev) => {
      if (ev && ("autosize" in ev || "width" in ev || "height" in ev)
          && chartEl._lastProgressConfig?.legendPosition === "auto") placeLegendAuto(chartEl);
    });
  }
}

/** Layout fragment for Plotly's built-in legend. Dashboards using
 *  config.legendColumns (NorOLMo) render a responsive HTML legend above the
 *  chart instead (see renderProgressLegend), so Plotly's legend is hidden. */
function legendLayout(config, narrow, plotSize) {
  if (config.legendColumns) return {};
  return { legend: legendFor(config, narrow, plotSize) };
}

/** Render the responsive multi-column HTML legend above `#chart` for
 *  progress dashboards with `config.legendColumns` (NorOLMo). Clicking
 *  toggles a trajectory; double-clicking isolates it; hovering emphasizes
 *  its trace on the chart. */
function renderProgressLegend(config, trajectories, bandCount, traces) {
  const chartEl = document.getElementById("chart");
  if (!chartEl) return;
  let root = document.getElementById("progress-legend");
  if (!config.legendColumns || trajectories.length <= 1) {
    if (root) root.hidden = true;
    return;
  }
  if (!root) {
    root = document.createElement("div");
    root.id = "progress-legend";
    root.className = "progress-legend";
    root.setAttribute("role", "region");
    root.setAttribute("aria-label", "Chart legend");
    chartEl.before(root);
  }
  root.hidden = false;
  if (!chartEl._legendHidden) chartEl._legendHidden = new Set();
  const hidden = chartEl._legendHidden;
  const keys = trajectories.map((t) => t.key || t.name);
  if (traces && hidden.size) {
    for (const t of traces) {
      if (hidden.has(t.legendgroup)) t.visible = "legendonly";
    }
  }

  const applyVisibility = () => {
    const data = chartEl.data || [];
    const vis = data.map((t) => (hidden.has(t.legendgroup) ? "legendonly" : true));
    if (data.length) Plotly.restyle(chartEl, { visible: vis });
    root.querySelectorAll(".pl-item").forEach((btn) => {
      const off = hidden.has(btn.dataset.key);
      btn.classList.toggle("is-hidden", off);
      btn.setAttribute("aria-pressed", String(!off));
    });
  };

  const cols = config.legendColumns.map((col, idx) => ({ title: col.title, idx, items: [] }));
  trajectories.forEach((traj, i) => {
    const colIdx = traj.legendColumn ?? 0;
    const col = cols[colIdx] || cols[0];
    col.items.push({ traj, lineIdx: bandCount + i });
  });

  const NS = "http://www.w3.org/2000/svg";
  root.replaceChildren(...cols.filter((c) => c.items.length).map((col) => {
    const sec = document.createElement("div");
    sec.className = "pl-col";
    const h = document.createElement("div");
    h.className = "pl-col-title";
    h.textContent = col.title;
    const list = document.createElement("div");
    list.className = "pl-list";
    for (const { traj, lineIdx } of col.items) {
      const key = traj.key || traj.name;
      const off = hidden.has(key);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "pl-item" + (traj.emphasized ? " pl-emphasized" : "") + (off ? " is-hidden" : "");
      btn.dataset.key = key;
      btn.setAttribute("aria-pressed", String(!off));
      btn.title = `${traj.name} — click to toggle, double-click to isolate`;

      const sw = document.createElement("span");
      sw.className = "pl-swatch";
      sw.setAttribute("aria-hidden", "true");
      const svg = document.createElementNS(NS, "svg");
      svg.setAttribute("viewBox", "0 0 20 12");
      svg.setAttribute("width", "20");
      svg.setAttribute("height", "12");
      const line = document.createElementNS(NS, "line");
      line.setAttribute("x1", "1"); line.setAttribute("y1", "6");
      line.setAttribute("x2", "19"); line.setAttribute("y2", "6");
      line.setAttribute("stroke", traj.color);
      line.setAttribute("stroke-width", traj.emphasized ? "3" : "2");
      line.setAttribute("stroke-linecap", "round");
      svg.append(line);
      if (traj.emphasized) {
        const star = document.createElementNS(NS, "polygon");
        star.setAttribute("points", "10,1.2 11.4,4.3 14.8,4.6 12.2,6.8 13,10.1 10,8.3 7,10.1 7.8,6.8 5.2,4.6 8.6,4.3");
        star.setAttribute("fill", traj.color);
        svg.append(star);
      } else {
        const dot = document.createElementNS(NS, "circle");
        dot.setAttribute("cx", "10"); dot.setAttribute("cy", "6"); dot.setAttribute("r", "3");
        dot.setAttribute("fill", traj.color);
        svg.append(dot);
      }
      sw.append(svg);

      const lbl = document.createElement("span");
      lbl.className = "pl-label";
      lbl.textContent = traj.name;
      btn.append(sw, lbl);

      const emphasize = () => { if (!hidden.has(key)) setTraceEmphasis(lineIdx); };
      const clearEmphasis = () => setTraceEmphasis(null);
      btn.addEventListener("mouseenter", emphasize);
      btn.addEventListener("mouseleave", clearEmphasis);
      btn.addEventListener("focus", emphasize);
      btn.addEventListener("blur", clearEmphasis);
      btn.addEventListener("click", () => {
        if (hidden.has(key)) hidden.delete(key); else hidden.add(key);
        setTraceEmphasis(null);
        applyVisibility();
      });
      btn.addEventListener("dblclick", (e) => {
        e.preventDefault();
        const onlyThis = keys.every((k) => k === key ? !hidden.has(k) : hidden.has(k));
        hidden.clear();
        if (!onlyThis) keys.forEach((k) => { if (k !== key) hidden.add(k); });
        setTraceEmphasis(null);
        applyVisibility();
      });
      list.append(btn);
    }
    sec.append(h, list);
    return sec;
  }));
}

/** With config.xRangeTight, pin the x-axis to the first/last checkpoint
 *  across all trajectories plus a small margin (3% of the plotted span on
 *  either side, config.xRangePad to change), replacing Plotly's larger
 *  autorange padding so the data spans almost the full plot width while the
 *  edge markers and the outermost tick label still fit. In plot units (the
 *  token count, unless the axis is squeezed: see makeXScale). Returns
 *  undefined when disabled or degenerate (single x value). */
function tightXRange(config, trajectories, scale) {
  if (!config.xRangeTight) return undefined;
  const xs = runCheckpointXs(config, trajectories);
  if (!xs.length) return undefined;
  if (config.originPoint) xs.push(config.originPoint.x);
  xs.sort((a, b) => a - b);
  const min = scale.toPlot(xs[0]), max = scale.toPlot(xs[xs.length - 1]);
  if (!(min < max)) return undefined;
  const pad = (max - min) * (config.xRangePad ?? 0.03);
  return [min - pad, max + pad];
}

// A squeezed x-axis (config.xSqueeze: the factor): the stretches of the axis that only
// context runs cover — trajectories flagged `context`, on norprelude
// Prelude's own 2T-token anneal between the Norwegian-centric anneals — are
// drawn at a smaller scale, so the other runs keep most of the plot's
// width. Squeezed is, of the widest gap between the other runs'
// checkpoints when it is wider than the rest of their span, and of a
// stretch the context runs add before or after them, the part a context
// run spans (from its first to its last checkpoint), if wider than that
// rest: so a step from a context run's last checkpoint to the next run's
// stays at full scale. Its start is rounded up to a round number of
// tokens. Each squeezed
// stretch is a tinted band labelled with its factor, with ticks at its own
// spacing. As the plotted x is then no longer the token count, the ticks are
// placed and labelled here, and the hover and the data export map x back.
// Without a squeeze, plot x = tokens.

const IDENTITY_X_SCALE = { toPlot: (t) => t, toTokens: (x) => x, zones: [], factor: 1 };

/** The mapping between tokens and plot x for the runs shown: identity, or
 *  squeezed by `factor` in `zones` — [{ lo, hi }] in tokens, { from, to }
 *  on the plot. */
function makeXScale(config, trajectories) {
  if (!config.xSqueeze) return IDENTITY_X_SCALE;
  const all = runCheckpointXs(config, trajectories);
  const focus = runCheckpointXs(config, trajectories.filter((t) => !t.context));
  const spans = trajectories.filter((t) => t.context && !t.reference)
    .map((t) => runCheckpointXs(config, [t])).filter((xs) => xs.length > 1)
    .map((xs) => [xs[0], xs[xs.length - 1]]);
  if (focus.length < 2 || !spans.length) return IDENTITY_X_SCALE;
  let gap = 0, at = -1;
  for (let i = 0; i + 1 < focus.length; i++) {
    if (focus[i + 1] - focus[i] > gap) { gap = focus[i + 1] - focus[i]; at = i; }
  }
  const span = focus[focus.length - 1] - focus[0];
  const inner = gap > span - gap ? [focus[at], focus[at + 1]] : null;
  const rest = span - (inner ? gap : 0);
  const clipped = [
    [all[0], focus[0]],
    ...(inner ? [inner] : []),
    [focus[focus.length - 1], all[all.length - 1]],
  ].flatMap(([lo, hi]) => spans.map(([a, b]) => [Math.max(lo, a), Math.min(hi, b)]))
    .filter(([lo, hi]) => hi > lo)
    .sort((p, q) => p[0] - q[0]);
  // Context runs' spans can overlap: merge.
  const intervals = [];
  for (const [lo, hi] of clipped) {
    const prev = intervals[intervals.length - 1];
    if (prev && lo <= prev[1]) prev[1] = Math.max(prev[1], hi);
    else intervals.push([lo, hi]);
  }
  for (let i = intervals.length - 1; i >= 0; i--) {
    // Its start, rounded up to a round number of tokens (the 1/2/5 × 10^n
    // at least a tenth of the span kept at full scale): it is ticked
    // (squeezedXAxis), so 250B rather than 237B. Its end stays on the
    // context run's last checkpoint.
    const unit = niceStep(rest / 10);
    const [lo, hi] = [Math.ceil(intervals[i][0] / unit) * unit, intervals[i][1]];
    if (hi - lo <= rest) intervals.splice(i, 1);
    else intervals[i] = [lo, hi];
  }
  const factor = config.xSqueeze;
  if (!intervals.length || !(factor > 1)) return IDENTITY_X_SCALE;
  const toPlot = (t) => {
    let x = t;
    for (const [lo, hi] of intervals) {
      if (t <= lo) break;
      x -= (Math.min(t, hi) - lo) * (1 - 1 / factor);
    }
    return x;
  };
  const zones = intervals.map(([lo, hi]) => ({ lo, hi, from: toPlot(lo), to: toPlot(hi) }));
  const toTokens = (x) => {
    let t = x;
    for (const z of zones) {
      if (x <= z.from) break;
      t += (Math.min(x, z.to) - z.from) * (factor - 1);
    }
    return t;
  };
  return { toPlot, toTokens, zones, factor };
}

/** Keep the plotted x-scale on the chart, for the hover's token count. */
function setXScale(scale) {
  const chartEl = document.getElementById("chart");
  if (chartEl) chartEl._xScale = scale;
}

/** Tick values every `step` tokens over [lo, hi] (tokens). */
function ticksBetween(lo, hi, step) {
  const ticks = [];
  for (let k = Math.ceil(lo / step); k * step <= hi; k++) ticks.push(k * step);
  return ticks;
}

/** The smallest 1/2/5 × 10^n at least `rough`. */
function niceStep(rough) {
  const base = 10 ** Math.floor(Math.log10(rough));
  return [1, 2, 5, 10].map((m) => m * base).find((s) => s >= rough * (1 - 1e-9));
}

/** "−50B", "0", "300B", "2.05T": a tick label in the style of Plotly's own
 *  ("B" exponent format), with as many decimals as the step needs. */
function formatTokenTick(t, step) {
  if (Math.abs(t) < step / 2) return "0";
  const abs = Math.abs(t);
  const [div, suffix] = abs >= 1e12 ? [1e12, "T"] : abs >= 1e9 ? [1e9, "B"]
    : abs >= 1e6 ? [1e6, "M"] : abs >= 1e3 ? [1e3, "k"] : [1, ""];
  const decimals = Math.max(0, Math.ceil(-Math.log10(step / div) - 1e-9));
  return (t < 0 ? "−" : "") + Number((abs / div).toFixed(decimals)) + suffix;
}

/** "8×", "12×": a squeeze factor, rounded. */
function formatFactor(f) {
  return (f < 10 ? Number(f.toFixed(1)) : Math.round(f)) + "×";
}

/** Layout of a squeezed x-axis: ticks at Plotly's own spacing (one per
 *  ≥80px, 1/2/5 × 10^n tokens) at full scale, in the squeezed zones as
 *  close as the minimum gap allows (the smallest 1/2/5 × 10^n at least
 *  that gap on the plot), and at the start of each zone (its first point,
 *  owner's request), a tick closer than 0.4 step or 48px to the one
 *  before it dropped (before a zone's start: that one); gridlines every
 *  full-scale step, also without a tick (owner's request: in a zone they
 *  are `factor` times as dense); and per zone a tinted band below the
 *  gridlines, captioned with its factor at the top ("16× compressed", or
 *  "16×" in a narrow band). */
function squeezedXAxis(scale, range, plotWidth) {
  const nt = Math.min(Math.max(plotWidth / 80, 4), 9) + 1;
  const step = niceStep((range[1] - range[0]) / nt);
  const minGap = Math.max(step * 0.4, 48 * (range[1] - range[0]) / plotWidth);
  const zoneStep = niceStep(minGap * scale.factor);
  // The axis in pieces, as tokens: full scale between the zones.
  const pieces = [];
  let cursor = scale.toTokens(range[0]);
  for (const z of scale.zones) {
    pieces.push([cursor, z.lo, step], [z.lo, z.hi, zoneStep]);
    cursor = z.hi;
  }
  pieces.push([cursor, scale.toTokens(range[1]), step]);
  const ticks = new Map();   // tokens → label
  for (const [lo, hi, s] of pieces) {
    for (const t of ticksBetween(lo, hi, s)) if (!ticks.has(t)) ticks.set(t, formatTokenTick(t, s));
  }
  const starts = new Set(scale.zones.map((z) => z.lo));
  for (const t of starts) ticks.set(t, formatTokenTick(t, step));
  const kept = [];
  const tooClose = (t) => kept.length && scale.toPlot(t) - scale.toPlot(kept[kept.length - 1]) < minGap;
  for (const t of [...ticks.keys()].sort((a, b) => a - b)) {
    if (starts.has(t)) {
      while (tooClose(t) && !starts.has(kept[kept.length - 1])) kept.pop();
    } else if (tooClose(t)) continue;
    kept.push(t);
  }
  // Gridlines at the full-scale step all along the axis, where no tick is:
  // in a zone `factor` times as dense, which shows the squeeze.
  const keptSet = new Set(kept);
  const minorGrid = ticksBetween(scale.toTokens(range[0]), scale.toTokens(range[1]), step)
    .filter((t) => !keptSet.has(t)).map(scale.toPlot);
  const tint = getComputedStyle(document.documentElement).getPropertyValue("--bg-subtle").trim() || "#f4f7fa";
  // "16× compressed", or "16×" where that does not fit the band (on phones;
  // its width estimated at 0.58em a character).
  const caption = (bandPx) => {
    const text = formatFactor(scale.factor) + " compressed";
    return text.length * AXIS_TITLE_FONT.size * 0.58 + 8 <= bandPx ? text : formatFactor(scale.factor);
  };
  return {
    xaxis: {
      tickmode: "array",
      tickvals: kept.map(scale.toPlot),
      ticktext: kept.map((t) => tabularText(ticks.get(t))),
      minor: { tickmode: "array", tickvals: minorGrid, showgrid: true, gridcolor: GRID_COLOR, ticks: "" },
    },
    shapes: scale.zones.map((z) => ({
      type: "rect", layer: "below", xref: "x", yref: "paper",
      x0: z.from, x1: z.to, y0: 0, y1: 1,
      fillcolor: tint, line: { width: 0 },
    })),
    annotations: scale.zones.map((z) => ({
      xref: "x", yref: "paper", x: (z.from + z.to) / 2, y: 1, yanchor: "top", yshift: -4,
      text: caption((z.to - z.from) * plotWidth / (range[1] - range[0])), showarrow: false,
      font: { ...AXIS_TITLE_FONT },
    })),
  };
}

/** Resolve titlePrefix (string or function-returning-string). Returns "X – " or "". */
function resolveTitlePrefix(config) {
  const prefix = typeof config.titlePrefix === "function"
    ? config.titlePrefix()
    : config.titlePrefix;
  return prefix || "";
}

/** Iterate the (shot, trajectory) combinations whose scores define the
 *  y-range. Default: every shot in config.allShots and every checkpoint, for
 *  stable axes when switching shots. With config.yRangeSkipFirst the range
 *  instead tracks only the displayed shot, and each trajectory's first
 *  checkpoint is excluded (still plotted — early-training outliers just
 *  shouldn't compress the rest of the chart; the plot-area clip handles the
 *  spill). `fn(traj, shot, checkpoints, rangeXs)` receives both the full
 *  checkpoint list (e.g. as a normalization basis) and the included subset. */
function forEachRangeSlice(config, trajectories, fn) {
  if (config.yRangeFit) return;   // fitted to the plotted values instead
  const rangeShots = config.yRangeSkipFirst ? [state.currentShot] : config.allShots;
  for (const shot of rangeShots) {
    for (const traj of trajectories) {
      const checkpoints = traj.checkpoints();
      const rangeXs = config.yRangeSkipFirst ? checkpoints.slice(1) : checkpoints;
      fn(traj, shot, checkpoints, rangeXs);
    }
  }
}

// Reference models — a trajectory flagged `reference`, with one result
// under a single pseudo-checkpoint (e.g. NorMistral 11B on norprelude) —
// are drawn as a dashed horizontal line across the chart, sampled at the
// checkpoint columns of the runs so they hover like a run; they are left
// out of the x-range and of the signal measures.

/** X positions (token units) of every checkpoint of the plotted runs. */
function runCheckpointXs(config, trajectories) {
  const xs = new Set();
  for (const traj of trajectories) {
    if (traj.reference) continue;
    for (const x of traj.checkpoints()) xs.add(config.xToTokens(x));
  }
  return [...xs].sort((a, b) => a - b);
}

/** A trajectory's legend group: its stable key, not its display name —
 *  names can repeat across trajectories, and Plotly merges same-group
 *  entries (killing the tracegroupgap between them and tying their legend
 *  toggles) — unless it names a `legendGroup` on purpose: trajectories
 *  sharing one share a legend entry (the first's), toggle together and are
 *  emphasized together (norprelude's two anneals on the same mixture). */
function legendGroupOf(traj) {
  return traj.legendGroup || traj.key || traj.name;
}

/** Plotly's "dash" pattern at line width `w`, in px. Plotly scales its
 *  named patterns with the line width, so a reference line thickened on
 *  hover would shift its dashes; in px they stay put. */
function fixedDash(w) {
  const d = 3 * Math.max(w, 3);
  return `${d}px,${d}px`;
}

/** Append one plotted run to the trace lists: its CI band (into `traces`,
 *  which paints below all lines) when `cis` is non-null, and its line trace
 *  (into `lineTraces`) — without a legend entry of its own when an earlier
 *  run of its legend group has one. A `markersOnly` run's band has no
 *  width: its CI is drawn as an error bar instead (the band stays, for
 *  the data export). */
function pushRunTraces(traces, lineTraces, config, traj, { xs, ys, cis, name, color, lgroup, customdata }) {
  const emph = emphasisFor(traj);
  const hidden = document.getElementById("chart")?._legendHidden?.has(lgroup);
  const band = cis ? makeBandTrace(xs, ys, cis, color, lgroup) : null;
  if (band) {
    if (hidden) band.visible = "legendonly";
    traces.push(band);
  }
  const errorBars = traj.markersOnly && band && {
    type: "data", symmetric: false,
    array: cis.map((c) => c?.hiDist ?? 0), arrayminus: cis.map((c) => c?.loDist ?? 0),
    color: hexToRgba(color, 0.5), thickness: 2, width: 0,
  };
  lineTraces.push({
    x: xs, y: ys, mode: traj.reference ? "lines" : traj.markersOnly ? "markers" : "lines+markers", name,
    legendgroup: lgroup,
    ...(lineTraces.some((t) => t.legendgroup === lgroup) && { showlegend: false }),
    ...(hidden && { visible: "legendonly" }),
    ...(traj.zorder != null && { zorder: traj.zorder }),
    line: { color, width: emph.baseW, ...(traj.reference && { dash: fixedDash(emph.baseW) }) },
    marker: { size: emph.baseS, symbol: emph.symbol },
    ...(errorBars && { error_y: errorBars }),
    _emph: emph,
    _reference: !!traj.reference,
    _key: traj.key ?? traj.name,
    // Its band, for the data export (a legend group can hold several runs).
    ...(band && { _band: band }),
    customdata,
    hoverinfo: "none",
  });
}

/** Light grey of the lines joining a run to the run it starts from
 *  (opaque; drawn over the CI bands, so they don't tint it). */
const CONNECTOR_COLOR = "#d1d5db";

/** A light-grey line from the last plotted point of the run a trajectory
 *  starts from (`connectFrom`, that run's key) to the trajectory's first —
 *  or from config.originPoint (`connectFrom` its key): an invisible point
 *  at its token count, the score extrapolated linearly from the first two
 *  plotted points of its `from` run (the same score with one point); its
 *  score is added to `fitValues`, so the y-range fits it. Placed between
 *  the bands and the lines (over the bands, under the lines), without
 *  hover or legend entry, shown only while the runs at its ends are
 *  (syncConnectors). */
function pushConnectors(traces, trajectories, lineTraces, config, scale, fitValues) {
  const lineOf = new Map(lineTraces.map((t) => [t._key, t]));
  const points = (t) => t.x.map((x, k) => [x, t.y[k]]).filter(([, y]) => y != null);
  const origin = config.originPoint;
  let originXY = null;
  if (origin && lineOf.has(origin.from)) {
    const [p, q] = points(lineOf.get(origin.from));
    if (p) {
      const tp = scale.toTokens(p[0]);
      const slope = q ? (q[1] - p[1]) / (scale.toTokens(q[0]) - tp) : 0;
      originXY = [scale.toPlot(origin.x), p[1] + slope * (origin.x - tp)];
      fitValues.push(originXY[1]);
    }
  }
  for (const traj of trajectories) {
    const to = lineOf.get(traj.key ?? traj.name);
    if (traj.connectFrom == null || !to) continue;
    const fromOrigin = origin && traj.connectFrom === origin.key;
    const from = !fromOrigin && lineOf.get(traj.connectFrom);
    const a = fromOrigin ? originXY : from && points(from).at(-1);
    const b = points(to)[0];
    if (!a || !b) continue;
    traces.push({
      x: [a[0], b[0]], y: [a[1], b[1]], mode: "lines", showlegend: false, hoverinfo: "skip",
      line: { color: CONNECTOR_COLOR, width: LINE_WIDTH },
      _connector: fromOrigin ? [to.legendgroup] : [from.legendgroup, to.legendgroup],
    });
  }
}

/** Show a connector only while the runs at both its ends are shown: a
 *  legend click toggles a run's legend group, which a connector is not in.
 *  Bound once, on Plotly's restyle event (fired by legend clicks). */
function syncConnectors(chartEl) {
  const data = chartEl.data || [];
  const shownGroups = new Set(data
    .filter((t) => !t._connector && t.fill !== "toself" && t.visible !== false && t.visible !== "legendonly")
    .map((t) => t.legendgroup));
  const idx = [], visible = [];
  data.forEach((t, i) => {
    if (!t._connector) return;
    const v = t._connector.every((g) => shownGroups.has(g));
    if ((t.visible !== false) !== v) { idx.push(i); visible.push(v); }
  });
  if (idx.length) Plotly.restyle(chartEl, { visible }, idx);
}

function attachConnectorSync(chartEl) {
  if (!chartEl?.on || chartEl._connectorSyncBound) return;
  chartEl._connectorSyncBound = true;
  chartEl.on("plotly_restyle", () => syncConnectors(chartEl));
}

/** Shared layout for the progress charts. */
function progressLayout(config, trajectories, yRange, showlegend, scale) {
  const narrow = isNarrowProgress();
  const useHtmlLegend = !!config.legendColumns;
  const showPlotlyLegend = !useHtmlLegend && showlegend;
  const xRange = tightXRange(config, trajectories, scale);
  const chartEl = document.getElementById("chart");
  chartEl?.classList.toggle(
    "legend-card", !narrow && !useHtmlLegend && showPlotlyLegend);
  const marginB = narrow && showPlotlyLegend ? 90 : 50;
  const plotH = Math.max(120, (chartEl?.clientHeight || 500) - 8 - marginB);
  const margin = {
    l: measureYAxisMarginLeft(yRange, plotH),
    r: narrow ? 8 : 4,
    t: 8,
    b: marginB,
  };
  const plotW = (chartEl?.clientWidth || 800) - margin.l - margin.r;
  const squeezed = scale.zones.length && xRange
    ? squeezedXAxis(scale, xRange, plotW)
    : null;
  return getPlotlyLayout({
    margin,
    xaxis: {
      automargin: false,
      tickfont: { ...X_TICK_FONT }, ...TABULAR_TICKS,
      title: axisTitleSpec(config.xAxisLabel ? capitalize(config.xAxisLabel) : ""),
      ...(xRange && { range: xRange }),
      ...squeezed?.xaxis,
      ...(config.lockAxes && { fixedrange: true }),
    },
    yaxis: { ...makeYAxis(yRange), ...(config.lockAxes && { fixedrange: true }) },
    // config.lockAxes: no zooming or panning (box, scroll, double-click or
    // touch), as on the comparison charts.
    ...(config.lockAxes && { dragmode: false }),
    showlegend: !!showPlotlyLegend,
    ...legendLayout(config, narrow, { w: plotW, h: plotH }),
    ...(squeezed && { shapes: squeezed.shapes, annotations: squeezed.annotations }),
  });
}

/** Reference-set lookup for the min-max / z-score normalizations: the raw
 *  scores of one task (and shot) over the checkpoints of either this
 *  trajectory alone or, with config.normAcrossTrajectories, of all of them.
 *  Memoized per render. */
function makeRefScores(config, trajectories) {
  const cache = new Map();
  return (traj, bench, shot, metric) => {
    const scope = config.normAcrossTrajectories ? "*" : (traj.key || traj.name);
    const key = scope + "|" + bench + "|" + shot + "|" + (metric || "");
    if (cache.has(key)) return cache.get(key);
    const vals = [];
    // A side run starts with the main line's fork checkpoint (the very same
    // score block), which must not count twice in the reference set.
    const seen = new Set();
    for (const t of config.normAcrossTrajectories ? trajectories : [traj]) {
      for (const x of t.checkpoints()) {
        const block = t.dataSource[String(x)]?.[bench]?.[shot];
        if (block && typeof block === "object") {
          if (seen.has(block)) continue;
          seen.add(block);
        }
        const v = getScore(t.dataSource, String(x), bench, shot, metric);
        if (v !== undefined) vals.push(v);
      }
    }
    cache.set(key, vals);
    return vals;
  };
}

/** Collect the plotted extent of one run — its points, and the ends of its
 *  CI bands when drawn — for the fitted y-range. */
function collectFitValues(fitValues, ys, cis) {
  ys.forEach((y, i) => {
    if (y == null) return;
    fitValues.push(y);
    const ci = cis?.[i];
    if (ci) fitValues.push(y - (ci.loDist ?? 0), y + (ci.hiDist ?? 0));
  });
}

/** A tooltip's " (95% CI: lo – hi)" for `value`, as parts of its body (the
 *  bounds as values, num), or none. */
function formatCI(value, ci, fmt) {
  if (!ci) return [];
  const lo = value - (ci.loDist ?? 0);
  const hi = value + (ci.hiDist ?? 0);
  if (!(ci.loDist > 0 || ci.hiDist > 0)) return [];
  return [" (95% CI: ", num(Number(lo).toFixed(fmt)), " – ", num(Number(hi).toFixed(fmt)), ")"];
}

// Plotly re-runs its hover picking after every restyle and re-emits
// plotly_unhover + plotly_hover for the pointer's current position —
// synchronously from inside the restyle, or deferred by its hover throttle.
// The emphasis restyle enlarges the hovered run's markers, and Plotly's
// closest-point rule prefers the smaller of two markers the cursor is
// inside, so where two runs share a point (the fork of a side run) the
// replay hands the hover to the other run; reacting with another restyle
// hands it back, and so on — a stack overflow when synchronous, a flicker
// when deferred. Two rules keep the emphasis still: a hover landing on a
// point that coincides with one of the emphasised run's points keeps that
// run (and shows its point), and an unhover only clears the emphasis when
// no hover follows it in the same turn.

let unhoverTimer = null;

/** Index of the emphasised trace's point drawn under the hovered point
 *  `pt` — close enough for the cursor to be inside both markers — or -1. */
function coincidentPoint(chartEl, pt, emphasized) {
  const tr = chartEl.data[emphasized];
  if (!tr || !pt.xaxis || !pt.yaxis) return -1;
  const eA = tr._emph || emphasisFor(null);
  const eB = chartEl.data[pt.curveNumber]?._emph || emphasisFor(null);
  const reach = (eA.hoverS + eB.baseS) / 2 + 1;
  const px = pt.xaxis.d2p(pt.x), py = pt.yaxis.d2p(pt.y);
  for (let i = 0; i < tr.x.length; i++) {
    if (tr.y[i] == null) continue;
    if (Math.hypot(pt.xaxis.d2p(tr.x[i]) - px, pt.yaxis.d2p(tr.y[i]) - py) <= reach) return i;
  }
  return -1;
}

function onProgressUnhover() {
  clearTimeout(unhoverTimer);
  unhoverTimer = setTimeout(() => {
    unhoverTimer = null;
    const chartEl = document.getElementById("chart");
    if (chartEl) chartEl._pointHover = false;
    setTraceEmphasis(chartEl ? restingEmphasis(chartEl) : null);
    hideTooltip();
  }, 0);
}

function makeHoverHandler(config) {
  return function onHover(data) {
    if (!data.points || !data.points.length) return;
    let pt = data.points[0];
    if (pt.y == null) return;
    clearTimeout(unhoverTimer);
    unhoverTimer = null;
    const chartEl = document.getElementById("chart");
    const emphasized = chartEl?._emphasizedTrace ?? null;
    if (emphasized != null && emphasized !== pt.curveNumber) {
      const j = coincidentPoint(chartEl, pt, emphasized);
      if (j >= 0) {
        const tr = chartEl.data[emphasized];
        pt = { x: tr.x[j], y: tr.y[j], customdata: tr.customdata?.[j], data: tr, curveNumber: emphasized, pointNumber: j };
      }
    }
    if (chartEl) chartEl._pointHover = true;
    setTraceEmphasis(pt.curveNumber);
    const fmt = scoreDecimals();
    // The score and its interval's bounds in tabular figures (num).
    const score = num(Number(pt.y).toFixed(fmt));
    const cd = pt.customdata;
    const ci = (cd && typeof cd === "object" && cd.ci) ? cd.ci : null;
    const interval = formatCI(Number(pt.y), ci, fmt);

    let body;
    if (isAggregateSelection(state.currentTaskSelection)) {
      const unit = isMacroSelection() ? "categories" : "tasks";
      const countStr = cd && typeof cd === "object" ? cd.count : null;
      body = ["Average: ", score, ...interval, countStr != null ? " (" + countStr + " " + unit + ")" : ""];
    } else {
      body = ["Score: ", score, ...interval];
    }

    const xTokens = (chartEl?._xScale || IDENTITY_X_SCALE).toTokens(pt.x);
    const title = pt.data._reference
      ? pt.data.name
      : config.hoverXFormat
        ? config.hoverXFormat(xTokens, pt.data.name)
        : `${pt.data.name || ""} — ${xTokens}${config.xAxisLabel ? " " + config.xAxisLabel : ""}`;

    showTooltip(data.event, title, body, "", "");
  };
}

// ─────────────────────────────────────────────────────────────
// Renderers
// ─────────────────────────────────────────────────────────────

function renderAggregateProgress(config) {
  const trajectories = config.getTrajectories();
  const scale = makeXScale(config, trajectories);
  const macro = isMacroSelection();
  const useCI = wantCI();
  const needAll = normNeedsAllValues();
  const tasks = getAggregatedTasks();
  const refScores = makeRefScores(config, trajectories);

  /** Aggregate {score, count, ci} at one checkpoint of one trajectory. */
  function aggregateAt(traj, x, shot, withCI) {
    return aggregateScores(tasks, (bench) => {
      const raw = getScore(traj.dataSource, x, bench, shot);
      if (raw === undefined) return undefined;
      const metric = taskBaseMetric(bench);
      const allRaw = needAll ? refScores(traj, bench, shot) : null;
      const score = applyNorm(raw, bench, allRaw, metric);
      const ci = withCI
        ? scaleCIDistances(getCombinedCI(traj.dataSource, x, bench, shot), bench, metric, allRaw)
        : undefined;
      return { score, ci };
    }, macro);
  }

  /** Where a chance-level model would be plotted: each task's random
   *  baseline sent through the same normalization, aggregated like the
   *  scores over the tasks that have one (0 when none has) — the floor of
   *  the non-randomness measure, as multisynt-eval-conditions'
   *  random_baseline_from_per_task. A raw log-likelihood or the probability
   *  of the answer text has no chance level, so such a task is left out. */
  function chanceBaseline(traj, shot) {
    const r = aggregateScores(tasks, (bench) => {
      const metric = taskBaseMetric(bench);
      if (!hasRandomBaseline(metric)) return undefined;
      const allRaw = needAll ? refScores(traj, bench, shot) : null;
      return { score: applyNorm(taskRandomBaseline(bench, metric), bench, allRaw, metric) };
    }, macro);
    return r ? r.score : 0;
  }

  const allYValues = [];
  forEachRangeSlice(config, trajectories, (traj, shot, checkpoints, rangeXs) => {
    for (const x of rangeXs) {
      const result = aggregateAt(traj, x, shot, false);
      if (result) allYValues.push(result.score);
    }
  });
  // Build bands and lines in separate passes so every band paints below
  // every line — otherwise traj-N's band would occlude traj-(N-1)'s line.
  const traces = [];
  const lineTraces = [];
  const series = [];
  let baseline = null;
  const fitValues = [];
  const plottedTrajs = [];
  for (const traj of trajectories) {
    const xValues = traj.checkpoints();
    if (!xValues.length) continue;
    plottedTrajs.push(traj);
    const refXs = traj.reference ? runCheckpointXs(config, trajectories) : null;
    const aggResults = refXs
      ? Array(refXs.length).fill(aggregateAt(traj, xValues[0], state.currentShot, useCI))
      : xValues.map((x) => aggregateAt(traj, x, state.currentShot, useCI));
    const tokenXs = refXs || xValues.map(config.xToTokens);
    const xs = tokenXs.map(scale.toPlot);
    const ys = aggResults.map((r) => r ? r.score : null);
    const cis = useCI ? aggResults.map((r) => r ? r.ci : null) : null;
    collectFitValues(fitValues, ys, cis);
    pushRunTraces(traces, lineTraces, config, traj, {
      xs, ys, cis,
      name: traj.name,
      color: traj.color,
      lgroup: legendGroupOf(traj),
      customdata: aggResults.map((r) => r ? { count: r.count, ci: r.ci } : null),
    });
    if (config.onSeries && !traj.reference) {
      if (baseline == null) baseline = chanceBaseline(traj, state.currentShot);
      series.push({ name: traj.name, key: traj.key || traj.name, xs: tokenXs, ys });
    }
  }
  const connectors = [];
  pushConnectors(connectors, plottedTrajs, lineTraces, config, scale, fitValues);
  const bandCount = traces.length + connectors.length;   // the lines' offset
  traces.push(...connectors, ...lineTraces);

  const yRange = config.yRangeFit
    ? computeFitRange(fitValues)
    : computeYRange(allYValues, !!config.yRangeSkipFirst, config.yMaxHeadroom || 0);
  const layout = progressLayout(config, trajectories, yRange, trajectories.length > 1, scale);
  setXScale(scale);
  renderProgressLegend(config, plottedTrajs, bandCount, traces);
  const drawn = plotChart(traces, layout, config.plotlyConfig, makeHoverHandler(config), onProgressUnhover);
  attachConnectorSync(document.getElementById("chart"));
  afterProgressDraw(config, drawn);
  if (config.onSeries) config.onSeries(series, baseline ?? 0);
}

function renderSingleProgress(config, benchmark) {
  if (!state.metricsSetup[benchmark]) return;
  const trajectories = config.getTrajectories();
  const scale = makeXScale(config, trajectories);
  const metric = getEffectiveMetric(benchmark);
  const useCI = wantCI();
  const needAll = normNeedsAllValues();
  const refScores = makeRefScores(config, trajectories);
  const refFor = (traj, shot) => (needAll ? refScores(traj, benchmark, shot, metric) : null);

  const allYVals = [];
  forEachRangeSlice(config, trajectories, (traj, shot, checkpoints, rangeXs) => {
    for (const x of rangeXs) {
      const raw = getScore(traj.dataSource, x, benchmark, shot, metric);
      if (raw != null) allYVals.push(applyNorm(raw, benchmark, refFor(traj, shot), metric));
    }
  });
  const tight = !!config.yRangeSkipFirst;
  const rawScale = isRawScaleMetric(metric);

  // Bands and lines in separate passes so every band paints below every line.
  const traces = [];
  const lineTraces = [];
  const series = [];
  let baseline = null;
  const fitValues = [];
  const plottedTrajs = [];
  for (const traj of trajectories) {
    let xValues = traj.checkpoints();
    if (!xValues.length) continue;
    plottedTrajs.push(traj);
    const refXs = traj.reference ? runCheckpointXs(config, trajectories) : null;
    if (refXs) xValues = refXs.map(() => xValues[0]);
    const allRaw = refFor(traj, state.currentShot);
    const tokenXs = refXs || xValues.map(config.xToTokens);
    const xs = tokenXs.map(scale.toPlot);
    const ys = xValues.map((x) => {
      const raw = getScore(traj.dataSource, x, benchmark, state.currentShot, metric);
      return raw == null ? null : applyNorm(raw, benchmark, allRaw, metric);
    });
    const cis = useCI ? xValues.map((x) => {
      const ci = getCombinedCI(traj.dataSource, x, benchmark, state.currentShot, metric);
      return scaleCIDistances(ci, benchmark, metric, allRaw);
    }) : null;
    collectFitValues(fitValues, ys, cis);
    pushRunTraces(traces, lineTraces, config, traj, {
      xs, ys, cis,
      name: traj.name,
      color: traj.color,
      lgroup: legendGroupOf(traj),
      customdata: (cis || ys.map(() => null)).map((c) => c ? { ci: c } : null),
    });
    if (config.onSeries && !traj.reference) {
      // A raw log-likelihood or the probability of the answer text has no
      // chance level: the floor is then 0, as in multisynt-eval-conditions.
      if (baseline == null) {
        baseline = hasRandomBaseline(metric)
          ? applyNorm(taskRandomBaseline(benchmark, metric), benchmark, allRaw, metric) : 0;
      }
      series.push({ name: traj.name, key: traj.key || traj.name, xs: tokenXs, ys });
    }
  }
  const connectors = [];
  pushConnectors(connectors, plottedTrajs, lineTraces, config, scale, fitValues);
  const bandCount = traces.length + connectors.length;   // the lines' offset
  traces.push(...connectors, ...lineTraces);

  const yRange = config.yRangeFit
    ? computeFitRange(fitValues)
    : (state.currentNormalization !== "none" || tight || rawScale)
      ? computeYRange(allYVals, tight, config.yMaxHeadroom || 0, rawScale)
      : [0, computeYMax(allYVals)];
  const layout = progressLayout(config, trajectories, yRange, trajectories.length > 1, scale);
  setXScale(scale);
  renderProgressLegend(config, plottedTrajs, bandCount, traces);
  const drawn = plotChart(traces, layout, config.plotlyConfig, makeHoverHandler(config), onProgressUnhover);
  attachConnectorSync(document.getElementById("chart"));
  afterProgressDraw(config, drawn);
  if (config.onSeries) {
    config.onSeries(series, baseline ?? 0, {
      lowerIsBetter: isLowerIsBetter(metric),
      hasBaseline: hasRandomBaseline(metric),
    });
  }
}

// ─────────────────────────────────────────────────────────────
// Chart title & hover description
// ─────────────────────────────────────────────────────────────

/** Natural-language chart title.
 *  config.titlePrefix may add a leading qualifier (e.g. language name for multisynt
 *  or "NorOLMo" for norolmo). Aggregate views start with "Category average" / "Task average". */
/** "classification " / "generative " qualifier of the multisynt task-type
 *  selector, for titles and descriptions ("" when everything is kept). */
function taskTypeWord() {
  return { classification: "classification ", generation: "generative " }[state.taskTypeFilter] || "";
}

function getChartTitleText(config) {
  const sel = state.currentTaskSelection;
  const shot = state.currentShot + "-shot";
  const prefix = resolveTitlePrefix(config);
  const lead = prefix ? prefix + " — " : "";
  const avg = isMacroSelection() ? "category average" : "task average";
  const type = taskTypeWord();
  const n = getAggregatedTasks().length;

  if (sel === "__all_macro__" || sel === "__all__") return lead + avg + " across all " + type + "tasks (" + shot + ")";
  if (sel === "__custom__" || sel === "__custom_macro__") return lead + avg + " across " + n + " selected " + type + "tasks (" + shot + ")";
  if (sel.startsWith("__cat__")) return lead + avg + " across " + sel.slice(7) + " " + type + "tasks (" + shot + ")";
  if (sel.startsWith("__eval__")) return lead + avg + " across " + sel.slice(8) + " tasks (" + shot + ")";
  if (sel === "__lang__nob") return lead + avg + " across Bokmål " + type + "tasks (" + shot + ")";
  if (sel === "__lang__nno") return lead + avg + " across Nynorsk " + type + "tasks (" + shot + ")";
  if (sel === "__lang__sme") return lead + avg + " across Northern Sámi " + type + "tasks (" + shot + ")";
  if (state.metricsSetup[sel]) return lead + formatTitleWithShot(defaultTaskDisplayName(sel), shot);
  return lead.replace(/ — $/, "");
}

/** Build the hover description for the chart title. */
function getChartTitleDescription(config) {
  const sel = state.currentTaskSelection;
  if (isAggregateSelection(sel)) {
    return { body: getProgressAggregateDescription(), footer: "" };
  }
  if (state.metricsSetup[sel]) {
    return taskTitleDescription(sel);
  }
  return { body: "", footer: "" };
}

/** Update the chart title and the inline description (shown when the user
 *  expands the <details> wrapping the title). */
export function updateProgressTitle(config) {
  setChartHeader(capitalize(getChartTitleText(config)), getChartTitleDescription(config));
}

function getProgressAggregateDescription() {
  const sel = state.currentTaskSelection;
  const aggregated = getAggregatedTasks();
  const count = aggregated.length || (state.checkedTasks.size > 0 ? state.checkedTasks.size : Object.keys(state.metricsSetup).length);
  const macro = isMacroSelection();
  const type = taskTypeWord();
  const cats = new Set();
  for (const b of aggregated) {
    const info = state.metricsSetup[b];
    if (info) cats.add(info.category);
  }
  const macroNote = macro ? " (" + cats.size + " categories, category average)" : " (task average)";
  let scope = "";
  if (sel === "__all_macro__" || sel === "__all__") scope = "all " + count + " " + type + "tasks" + macroNote;
  else if (sel === "__custom__" || sel === "__custom_macro__") scope = count + " selected " + type + "tasks" + macroNote;
  else if (sel.startsWith("__cat__")) scope = count + " " + type + "tasks in the \"" + sel.slice(7) + "\" category";
  else if (sel.startsWith("__eval__")) scope = "all " + count + " " + sel.slice(8) + " tasks";
  else if (sel === "__lang__nob") scope = count + " Bokmål " + type + "tasks";
  else if (sel === "__lang__nno") scope = count + " Nynorsk " + type + "tasks";
  else if (sel === "__lang__sme") scope = count + " Northern Sámi " + type + "tasks";

  const avgDesc = macro
    ? "Scores are first averaged within each task category, then averaged across categories. This gives equal weight to each category regardless of how many tasks it contains. "
    : "";
  const normDescs = {
    none: "Scores are shown on their native metric scales without rescaling, then averaged.",
    baseline: "Each task score is rescaled to a 0–100 scale where 0 = random baseline performance and 100 = perfect score, then averaged across tasks. This accounts for different chance levels across tasks (e.g. 25% for 4-choice QA vs. 50% for binary classification).",
    minmax: "Each task score is rescaled to 0–100 using the minimum and maximum scores observed for that task across all plotted checkpoints, then averaged.",
    zscore: "Each task score is converted to a z-score (standard deviations from the mean score of that task across all plotted checkpoints), then averaged.",
    percentile: "Each task score is converted to a percentile rank, then averaged.",
  };
  const normDesc = normDescs[state.currentNormalization] || "";
  return "Aggregate score across " + scope + ". " + avgDesc + normDesc;
}
