// NorPrelude training-progress dashboard: OpenEuroLLM Prelude 9B annealed
// on Scandinavian data mixtures, evaluated on NorEval 1.2.
//
// Same page as the Prelude dashboard (docs/prelude/app.js) minus the signal
// measures and its main line: the merged Prelude checkpoints before the
// anneal are not drawn, each run is drawn from its own first checkpoint,
// with reference models as horizontal lines, like the NorOLMo ablations.
// Prelude's own 2T-token anneal is drawn as "Prelude 9B", Prelude Long
// (its long-context extension, which the 10T-token anneal starts from) as
// a star of its own; the x-axis squeezes the stretch only Prelude's anneal
// covers. Run names, colors and order come from data.json
// (`run_display_names`, `run_colors`, `run_order`, set in build_data.py).
// The Scandinavian anneals exist once per WSM (warmup-stable-merge)
// window; the "WSM window" selector picks which window's models are shown
// (`windows`, `run_windows` in data.json).

import { state } from "../shared/state.js";
import { isAggregateSelection } from "../shared/core.js";
import { makePlotlyConfig } from "../shared/chart.js";
import {
  buildTaskCheckboxes, bindModuleActionStopPropagation, attachControlTooltips, markAppReady,
  populateFormulationOptions, updateVariantControlVisibility,
  VARIANT_CONTROL_TOOLTIPS,
} from "../shared/ui.js";
import { renderProgressChart, updateProgressTitle } from "../shared/progress.js";
import {
  setsEqual, getBenchmarksForSelection, autoSetNormalization, setSingleTaskNormalization,
  populateTaskDropdown, onTaskCheckboxChange, bindTaskControls,
  restoreCheckedTasksFromSelection, syncTaskControlsFromState,
} from "../shared/selection.js";
import { UrlState } from "../shared/url-state.js";

// Fallbacks, overridden from data.json (`tokens_per_step`, `shots`).
let tokensPerStep = 2048 * 4096;   // 8,388,608 tokens per training iteration
let allShots = ["5"];

const DEFAULT_SELECTION = "__all_macro__";
// Defaults of this instance's selectors (the URL only records departures).
// This instance has no task-type selector: the aggregates always cover
// both the generative and the classification tasks.
const DEFAULTS = { classificationMetric: "acc", promptAgg: "max", formulation: "max", accNorm: "norm", normalization: "baseline" };
// The x-axis is measured from the iteration at which the anneals branch
// off the Prelude main line (`anneal_start_step` in data.json, 953,312 —
// between the last Prelude checkpoint and the first anneal checkpoint):
// tokens before it are negative. Set in init() from the data.
let originStep = 0;
// WSM window of the models shown (a key of data.json `windows`); set in
// init() to the data's default. Runs without a window (the baseline
// anneal) and the reference models show under every window.
let currentWindow = null;
// connectFrom value of the runs that start from the branch point.
const ORIGIN_KEY = "origin";
const RUN_COLORS = ["#dc2626", "#2563eb", "#f97316", "#9333ea", "#0d9488"];  // fallback when data.json names no color
const REFERENCE_COLOR = "#111827";                                     // fallback for reference models

const plotlyConfig = makePlotlyConfig("norprelude-chart", () => ({
  shot: state.currentShot + "-shot",
  wsm_window: currentWindow,
  task_selection: state.currentTaskSelection,
  classification_metric: state.classificationMetric,
  decoding: state.currentDecoding,
  prompts: state.currentPromptAgg,
  formulation: state.currentFormulation,
  loglikelihood_normalization: state.currentAccNorm,
  normalization: state.currentNormalization,
  ...(state.currentMetric && { metric: state.currentMetric }),
  error_bands: state.showCIBands ? "shown" : "hidden",
}));

let urlState;

// ─────────────────────────────────────────────────────────────
// Trajectory builders
// ─────────────────────────────────────────────────────────────

function sortedSteps(data) {
  return Object.keys(data || {}).map(Number).sort((a, b) => a - b);
}

/** Each run (checkpoint dirs named `<run>_i<N>`) in data.json's
 *  `run_order` (Prelude's own first, then the anneals), each from its own
 *  first checkpoint, then the reference models. The merged Prelude
 *  checkpoints before the anneal (data.json `progress`, and per WSM window
 *  the run in `window_main_runs`) are not drawn (owner, 2026-12-09), and
 *  so the anneals do not fork off them. A run of a single checkpoint
 *  (Prelude Long) is a model rather than a trajectory: a star, without a
 *  line, of its own in the legend. A run listed in `run_parents` is
 *  joined to the run it starts from by a light-grey line (progress.js
 *  pushConnectors), any other to the branch point at 0 tokens (an
 *  invisible point, its score extrapolated from Prelude's anneal:
 *  chartConfig.originPoint). A reference model, evaluated once,
 *  becomes a trajectory flagged `reference` with a single
 *  pseudo-checkpoint, which progress.js draws as a horizontal line across
 *  the chart. */
function getTrajectories() {
  const D = state.DATA;
  const runs = D.runs || {};
  const runWindows = D.run_windows || {};
  const windowMains = new Set(Object.values(D.window_main_runs || {}));
  const shown = (run) => !windowMains.has(run)
    && (runWindows[run] == null || runWindows[run] === currentWindow);
  const context = new Set(D.context_runs || []);
  const parents = D.run_parents || {};
  const order = D.run_order || Object.keys(runs).sort();
  const trajectories = [];
  order.filter((run) => runs[run] && shown(run)).forEach((run, i) => {
    const data = runs[run];
    const steps = sortedSteps(data);
    if (!steps.length) return;
    const name = D.run_display_names?.[run] || run;
    trajectories.push({
      name,
      key: run,
      // Runs of the same name (the two 88% anneals, from 8T and from 10T
      // tokens) share one legend entry and are highlighted together.
      legendGroup: "run:" + name,
      // Prelude's own anneal does not set the x-axis scale: the stretch
      // only it covers is squeezed (progress.js makeXScale).
      context: context.has(run),
      ...(steps.length === 1 && { markersOnly: true, emphasized: true }),
      // Joined by a light-grey line to the run it starts from (Prelude's
      // anneal → Prelude Long → the 10T anneal), else to the branch point
      // (chartConfig.originPoint).
      connectFrom: parents[run] ?? ORIGIN_KEY,
      color: D.run_colors?.[run] || RUN_COLORS[i % RUN_COLORS.length],
      dataSource: data,
      checkpoints: () => steps,
    });
  });
  const references = D.references || {};
  Object.keys(references).sort().forEach((ref) => {
    trajectories.push({
      name: D.reference_display_names?.[ref] || ref,
      key: "reference:" + ref,
      color: D.reference_colors?.[ref] || REFERENCE_COLOR,
      dataSource: { reference: references[ref] },
      checkpoints: () => ["reference"],
      reference: true,
    });
  });
  return trajectories;
}

/** "+20.1B", "−201B", "0" — signed, relative to the start of the anneal. */
function formatTokens(tokens) {
  const abs = Math.abs(tokens);
  if (abs < 5e7) return "0";
  const sign = tokens < 0 ? "−" : "+";
  if (abs >= 1e12) return sign + (abs / 1e12).toFixed(2) + "T";
  if (abs >= 1e10) return sign + Math.round(abs / 1e9) + "B";
  return sign + (abs / 1e9).toFixed(1) + "B";
}

// ─────────────────────────────────────────────────────────────
// Chart config
// ─────────────────────────────────────────────────────────────

const chartConfig = {
  getTrajectories,
  xToTokens: (step) => (step - originStep) * tokensPerStep,
  xAxisLabel: "tokens relative to the start of the anneal",
  allShots,            // replaced in init() once data.json is loaded
  // Always fully zoomed: the y-axis fits the plotted points (and bands) of
  // the displayed shot on every render.
  yRangeFit: true,
  xRangeTight: true,
  // The anneal from Prelude's final 10T-token checkpoint starts ~2T tokens
  // after the other anneals' last checkpoints; only Prelude's own anneal
  // covers that stretch, which is drawn 16× compressed (progress.js).
  xSqueeze: 16,
  // The runs start from the branch point (0 tokens): an invisible point
  // there, its score extrapolated from the start of Prelude's own anneal,
  // joined to each run's first point by a light-grey line.
  originPoint: { key: ORIGIN_KEY, x: 0, from: "prelude-base_stage2" },
  // No zooming or panning (owner, 2026-12-09): the squeezed axis's ticks
  // are placed for the whole range.
  lockAxes: true,
  plotlyConfig,
  hoverXFormat: (xTokens, traceName) => {
    const iteration = originStep + Math.round(xTokens / tokensPerStep);
    return `${traceName} — ${formatTokens(xTokens)} tokens (iteration ${iteration.toLocaleString()})`;
  },
  titlePrefix: "NorPrelude",
  // The legend goes to the corner where it covers the least of the plot
  // (bottom-right when that is as good; owner, 2026-12-09).
  legendPosition: "auto",
  // z-score / min-max reference the checkpoints of all runs together, so
  // the runs stay comparable.
  normAcrossTrajectories: true,
};

// ─────────────────────────────────────────────────────────────
// Variant controls (classification metric / formulation / loglikelihood
// normalization), error bands, shots
// ─────────────────────────────────────────────────────────────

/** Keep only the shot buttons for which data.json has results. */
function updateShotButtons() {
  const buttons = [...document.querySelectorAll(".shot-btn")];
  for (const b of buttons) b.style.display = allShots.includes(b.dataset.shot) ? "" : "none";
  if (!allShots.includes(state.currentShot)) state.currentShot = allShots[0];
  for (const b of buttons) b.classList.toggle("active", b.dataset.shot === state.currentShot);
}

/** Build the WSM-window buttons from data.json — a segmented group like
 *  Shots and Error bands (segmented.js re-measures its thumb as the
 *  buttons appear); the control hides with a single window. */
function populateWindowButtons() {
  const group = document.getElementById("wsm-window-toggle");
  const windows = state.DATA.windows || [];
  group.innerHTML = "";
  for (const w of windows) {
    const btn = document.createElement("button");
    btn.className = "wsm-btn";
    btn.dataset.window = w;
    btn.textContent = state.DATA.window_display_names?.[w] || w;
    btn.addEventListener("click", () => {
      if (currentWindow === w) return;
      currentWindow = w;
      syncWindowButtons();
      render();
    });
    group.appendChild(btn);
  }
  document.getElementById("wsm-window-control").style.display = windows.length > 1 ? "" : "none";
  syncWindowButtons();
}

/** Mark the shown window's button active; an unknown window (an old URL)
 *  falls back to the data's default. */
function syncWindowButtons() {
  const windows = state.DATA.windows || [];
  if (windows.length && !windows.includes(currentWindow)) {
    currentWindow = state.DATA.default_window ?? windows[0];
  }
  document.querySelectorAll(".wsm-btn").forEach((b) =>
    b.classList.toggle("active", b.dataset.window === currentWindow));
}

function bindVariantControls() {
  const bind = (id, apply) => {
    document.getElementById(id).addEventListener("change", (e) => {
      apply(e.target.value);
      render();
    });
  };
  bind("classification-metric-select", (v) => state.classificationMetric = v);
  bind("decoding-select", (v) => state.currentDecoding = v);
  bind("formulation-select", (v) => state.currentFormulation = v);
  bind("acc-norm-select", (v) => state.currentAccNorm = v);
  document.querySelectorAll(".ci-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelector(".ci-btn.active")?.classList.remove("active");
      btn.classList.add("active");
      state.showCIBands = btn.dataset.ci === "1";
      render();
    });
  });
}

/** Push the variant selectors' state into their controls (after a URL
 *  restore). An unknown value falls back to the control's default and is
 *  written back to the state. */
function syncVariantControlsFromState() {
  const setSelect = (id, value, fallback) => {
    const select = document.getElementById(id);
    select.value = value;
    if (select.value !== value) select.value = fallback;
    return select.value;
  };
  syncWindowButtons();
  state.classificationMetric = setSelect("classification-metric-select", state.classificationMetric, DEFAULTS.classificationMetric);
  state.currentDecoding = setSelect("decoding-select", state.currentDecoding, "sampling");
  state.currentPromptAgg = setSelect("prompt-agg-select", state.currentPromptAgg, DEFAULTS.promptAgg);
  state.currentFormulation = setSelect("formulation-select", state.currentFormulation, DEFAULTS.formulation);
  state.currentAccNorm = setSelect("acc-norm-select", state.currentAccNorm, DEFAULTS.accNorm);
  state.currentNormalization = setSelect("norm-select", state.currentNormalization, DEFAULTS.normalization);
  document.querySelectorAll(".ci-btn").forEach((b) =>
    b.classList.toggle("active", b.dataset.ci === (state.showCIBands ? "1" : "0")));
}

// ─────────────────────────────────────────────────────────────
// Render entry point
// ─────────────────────────────────────────────────────────────

function render() {
  renderProgressChart(chartConfig);
  updateProgressTitle(chartConfig);
  // After the chart: the single-task metric selector is populated during
  // the render, and the title/description and loglikelihood-normalization
  // control follow it.
  updateVariantControlVisibility();
  urlState.save();
}

// ─────────────────────────────────────────────────────────────
// URL state
// ─────────────────────────────────────────────────────────────

// Values written by earlier versions of the dashboard, mapped onto the
// current selectors so old links keep working.
const LEGACY_PROMPT_AGG = { median: "max", min: "max", first: "max", stdev: "max" };
const LEGACY_LL_NORM = { acc: "none", acc_norm: "norm", acc_mutual_info: "mutual_info" };
// The former hard/soft "Metric type" selector (URL key `mmode`).
const LEGACY_METRIC_MODE = { hard: "acc", soft: "prob_correct" };

function setupUrlState() {
  urlState = new UrlState([
    { key: "shot", get: () => state.currentShot, set: (v) => state.currentShot = v, default: "5" },
    { key: "wsm", get: () => currentWindow ?? "", set: (v) => currentWindow = v, default: () => state.DATA.default_window ?? "" },
    {
      key: "task",
      get: () => state.currentTaskSelection,
      // Unknown values (also the former "aggregate by evaluation type"
      // entries, `__eval__…`) fall back to the default aggregate view
      // instead of an empty chart.
      set: (v) => {
        const known = v === "__custom__" || v === "__custom_macro__"
          || (!v.startsWith("__eval__") && getBenchmarksForSelection(v).length > 0);
        state.currentTaskSelection = known ? v : DEFAULT_SELECTION;
      },
      default: DEFAULT_SELECTION,
    },
    { key: "mmode", get: () => "", set: (v) => { if (LEGACY_METRIC_MODE[v]) state.classificationMetric = LEGACY_METRIC_MODE[v]; }, default: "" },
    { key: "cmetric", get: () => state.classificationMetric, set: (v) => state.classificationMetric = v, default: DEFAULTS.classificationMetric },
    { key: "dec", get: () => state.currentDecoding, set: (v) => state.currentDecoding = v, default: "sampling" },
    { key: "prompt", get: () => state.currentPromptAgg, set: (v) => state.currentPromptAgg = LEGACY_PROMPT_AGG[v] || v, default: DEFAULTS.promptAgg },
    { key: "form", get: () => state.currentFormulation, set: (v) => state.currentFormulation = v, default: DEFAULTS.formulation },
    { key: "anorm", get: () => state.currentAccNorm, set: (v) => state.currentAccNorm = LEGACY_LL_NORM[v] || v, default: DEFAULTS.accNorm },
    { key: "ci", get: () => state.showCIBands ? "1" : "0", set: (v) => state.showCIBands = v !== "0", default: "0" },
    {
      key: "metric",
      get: () => state.currentMetric || "",
      set: (v) => state.currentMetric = v,
      default: "",
    },
    {
      key: "norm",
      get: () => state.currentNormalization,
      set: (v) => state.currentNormalization = v === "percentile" ? "baseline" : v,
      default: DEFAULTS.normalization,
    },
    {
      key: "tasks",
      get: () => {
        if (state.checkedTasks.size === 0) return "none";
        const auto = new Set(getBenchmarksForSelection(state.currentTaskSelection));
        return setsEqual(state.checkedTasks, auto) ? "" : [...state.checkedTasks].sort().join(",");
      },
      set: (v) => {
        state.checkedTasks = (v && v !== "none")
          ? new Set(v.split(",").filter((t) => Object.hasOwn(state.metricsSetup, t)))
          : new Set();
      },
      default: "",
    },
  ]);
}

// ─────────────────────────────────────────────────────────────
// Init
// ─────────────────────────────────────────────────────────────

async function init() {
  try {
    const response = await fetch("data.json");
    state.DATA = await response.json();
    state.metricsSetup = state.DATA.metrics_setup;
    state.checkedTasks = new Set(Object.keys(state.metricsSetup));
    tokensPerStep = state.DATA.tokens_per_step || tokensPerStep;
    originStep = state.DATA.anneal_start_step ?? Math.max(0, ...sortedSteps(state.DATA.progress));
    currentWindow = state.DATA.default_window ?? (state.DATA.windows || [])[0] ?? null;
    populateWindowButtons();
    setSingleTaskNormalization(DEFAULTS.normalization);
    if (state.DATA.shots?.length) allShots = state.DATA.shots.map(String);
    chartConfig.allShots = allShots;
    state.currentTaskSelection = DEFAULT_SELECTION;
    state.currentPromptAgg = DEFAULTS.promptAgg;
    state.currentFormulation = DEFAULTS.formulation;
    state.formulationCombine = true;
    state.currentAccNorm = DEFAULTS.accNorm;
    state.llNormScope = "all";
    state.classificationMetric = DEFAULTS.classificationMetric;
    state.taskTypeFilter = "all";
    state.currentDecoding = "sampling";
    state.showCIBands = false;

    setupUrlState();
    const hasURL = urlState.load();
    restoreCheckedTasksFromSelection(urlState);

    populateTaskDropdown({ evalTypes: false });
    populateFormulationOptions();
    updateShotButtons();
    bindTaskControls(render, { selectAll: DEFAULT_SELECTION });
    bindVariantControls();
    buildTaskCheckboxes({
      filterSourceFn: () => state.checkedTasks,
      onChange: () => onTaskCheckboxChange(render),
    });
    bindModuleActionStopPropagation();
    attachControlTooltips(VARIANT_CONTROL_TOOLTIPS);

    // Apply the page's default normalization ("baseline" for both aggregate
    // and single-task views, via setSingleTaskNormalization above) when the
    // URL does not specify `norm`.
    if (!urlState.has("norm")) autoSetNormalization();

    syncVariantControlsFromState();
    if (hasURL) {
      syncTaskControlsFromState();
      updateShotButtons();
    }

    render();
    markAppReady();
  } catch (err) {
    console.error("init failed:", err);
    const el = document.getElementById("chart");
    if (el) {
      const pre = document.createElement("pre");
      pre.style.cssText = "color:red;padding:1rem;white-space:pre-wrap;";
      pre.textContent = err?.stack || String(err);
      el.replaceChildren(pre);
    }
    markAppReady();
  }
}

document.addEventListener("DOMContentLoaded", init);
