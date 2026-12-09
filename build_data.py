#!/usr/bin/env python3
"""Build the seven data.json files served by the dashboards.

Reads benchmark/model configs from YAML files at the repo root and result
JSONs from data/<dashboard>/{results,progress}/, and writes one consolidated
data.json into each docs/<dashboard>/.

Outputs:
    docs/noreval/data.json        — base-model NorEval comparison (metadata;
        each model's results in docs/noreval/models/<model>.json, loaded
        on demand by the page — see write_comparison_data)
    docs/noreval-gen/data.json    — instruction-tuned NorEval comparison
    docs/noreval{,-gen}/details/  — what the model details show beyond the
        chart's data (write_task_details): each task's prompts and every
        model's score with each of them (tasks/<task>.json), and on noreval
        every model's best-prompt scores (best.json)
    docs/instruct/data.json       — NorEval Instruct: generative NorEval for
        instruction-tuned models, graded by an LLM judge (from data/instruct/,
        which import_instruct_results.py writes), and its details/
        (write_instruct_details): each task's grades, scores per formulation
        and prompt, and examples (tasks/<task>.json), and each model's
        responses to the examples with their judgments
        (responses/<model>/<task>.json)
    docs/norolmo/data.json        — NorOLMo progression + ablations
    docs/multisynt/data.json      — multilingual progression
    docs/prelude/data.json        — OpenEuroLLM Prelude progression (NorEval 1.2)
    docs/norprelude/data.json     — NorPrelude: Prelude annealed on Scandinavian mixtures (NorEval 1.2)

NorEval-side code (noreval, noreval-gen, norolmo) shares its metric
extraction (`noreval_extract`, `noreval_process_model_dir`), and every
dashboard reduces prompt variants with `aggregate_prompt_variants`.
MultiSynt is in its own block because its directory layout and aggregator quirks are non-trivially
different (per-partition scores via p0/p1/p2 dirs, MultiBLiMP custom
aggregation, multiple shot dirs combined into one model, etc.).
The Prelude dashboard reads NorEval-1.2 results — flat
`<task>[_<formulation>]_p<N>` result keys — and reuses the MultiSynt
formulation-aware extraction/reduction helpers on a NorOLMo-shaped
(single trajectory, per-step) data.json.
"""

import ast
import glob
import hashlib
import json
import math
import os
import re
import statistics
import string
from collections import Counter
from pathlib import Path

import yaml
from scipy.stats import beta as _beta_dist, norm as _norm_dist

BASE_DIR = Path(__file__).parent

# Input paths
METRICS_SETUP_YAML = BASE_DIR / "metrics_setup.yaml"
MODELS_SETUP_YAML = BASE_DIR / "models_setup.yaml"
NOREVAL_GEN_MODELS_YAML = BASE_DIR / "models_instruct_setup.yaml"
MULTISYNT_TASKS_YAML = BASE_DIR / "multisynt_tasks.yaml"
MULTISYNT_MODELS_YAML = BASE_DIR / "multisynt_models.yaml"
NOREVAL12_SETUP_YAML = BASE_DIR / "noreval12_setup.yaml"
INSTRUCT_TASKS_YAML = BASE_DIR / "instruct_tasks.yaml"
INSTRUCT_MODELS_YAML = BASE_DIR / "instruct_models.yaml"

NOREVAL_RESULTS = BASE_DIR / "data" / "noreval" / "results"
NOREVAL_GEN_RESULTS = BASE_DIR / "data" / "noreval-gen" / "results"
NOROLMO_PROGRESS = BASE_DIR / "data" / "norolmo" / "progress"
MULTISYNT_RESULTS = BASE_DIR / "data" / "multisynt" / "results"
PRELUDE_PROGRESS = BASE_DIR / "data" / "prelude" / "progress"
NORPRELUDE_PROGRESS = BASE_DIR / "data" / "norprelude" / "progress"
INSTRUCT_DATA = BASE_DIR / "data" / "instruct"   # import_instruct_results.py writes it

# Output paths
NOREVAL_OUT = BASE_DIR / "docs" / "noreval" / "data.json"
NOREVAL_GEN_OUT = BASE_DIR / "docs" / "noreval-gen" / "data.json"
NOROLMO_OUT = BASE_DIR / "docs" / "norolmo" / "data.json"
MULTISYNT_OUT = BASE_DIR / "docs" / "multisynt" / "data.json"
PRELUDE_OUT = BASE_DIR / "docs" / "prelude" / "data.json"
NORPRELUDE_OUT = BASE_DIR / "docs" / "norprelude" / "data.json"
INSTRUCT_OUT = BASE_DIR / "docs" / "instruct" / "data.json"

SHOT_SETTINGS = ["0", "1", "5"]
SHOT_DIRS = {"0": "0-shot", "1": "1-shot", "5": "5-shot"}

# Metrics excluded globally from the metric selector.
# `bypass` is the lm-eval placeholder used when a task ran without
# computing a metric — the real value is patched in later.
# `loglikelihood_correct_mutual_info` (NorEval 1.2) is the PMI of the correct
# answer: a log-likelihood ratio on an unbounded scale with no chance level,
# not comparable to any other metric (PMI-normalized accuracy and conditional
# probability stay available via their `_mutual_info` variants).
EXCLUDED_METRICS = {"bleu_diff", "rouge1_diff", "rouge2_diff", "rougeL_diff", "bypass",
                    "loglikelihood_correct_mutual_info"}

# NorEval 1.2 reports the mean log-likelihood of the correct answer
# (`loglikelihood_correct`, plus its character-length and PMI variants). The
# dashboards show the plain and the character-length variants exponentiated —
# the (geometric-mean) probability of the correct answer text, resp. per
# character: `likelihood_correct`, `likelihood_correct_norm` — with the
# standard error carried over by the delta method (se' = e^v · se). The PMI
# variant is excluded (see EXCLUDED_METRICS). Not to be confused with
# `prob_correct`, the probability of the correct answer conditional on the
# choice set (the answer likelihoods normalized over the choices).
LOGLIKELIHOOD_METRIC_RENAMES = {
    "loglikelihood_correct": ("likelihood_correct", True),
    "loglikelihood_correct_norm": ("likelihood_correct_norm", True),
}

# Tasks flagged `empty_prompt: true` in their YAML (NCB, NoCoLA, MultiBLiMP:
# two candidate sentences, no prompt) have no PMI at 0-shot — the answer
# log-likelihood given the (empty) prompt equals its unconditional one, so
# every item ties and lm-eval's argmax lands on index 0, which is always
# the correct sentence: "accuracy" 1.0. Those degenerate 0-shot values are
# replaced by the task's random baseline (0.5), with a Wilson SE for a
# chance-level score, in every pipeline reading NorEval-1.2 results.
PMI_DEGENERATE_METRICS = ("acc_mutual_info",)


def force_degenerate_pmi(metrics, config, shot):
    """Return `metrics` ({name: (value, se, n)}) with the 0-shot PMI
    accuracies of an `empty_prompt` task forced to its random baseline.
    Subtask metrics (`acc_mutual_info: <phenomenon>`) are forced too."""
    if str(shot) != "0" or not config.get("empty_prompt") or not metrics:
        return metrics
    baseline = config["random_baseline"]
    scale = config.get("metric_scale", "unit")
    out = dict(metrics)
    for name, (value, se, n) in metrics.items():
        if name.split(": ", 1)[0] in PMI_DEGENERATE_METRICS:
            out[name] = (baseline, wilson_se(baseline, n, scale) or se, n)
    return out


def other_random_baselines(config, discovered, task):
    """The task's `random_baselines` ({metric: chance score}) for the
    metrics besides the main one that the dashboards can show — the
    "Classification metric" selector of the training-progress dashboards
    (accuracy / answer probability / conditional answer probability)
    where the main metric's baseline doesn't transfer: NoReC's macro-F1
    vs. 1/2 for its accuracy and the conditional probability of the
    correct answer, EsCoLA's MCC vs. accuracy. Returned as a dict to
    splice into the task's metrics-setup entry (empty when none);
    metrics missing from the results are dropped with a warning."""
    baselines = config.get("random_baselines") or {}
    out = {}
    for metric, value in baselines.items():
        if metric in discovered:
            out[metric] = value
        else:
            print(f"  WARNING: random baseline of '{metric}' declared for "
                  f"'{task}' but the metric is not in its results, ignoring")
    return {"random_baselines": out} if out else {}


# Per-benchmark metric exclusions. ask_gec's `exact_match` is the lm-eval
# placeholder; the real metric is ERRANT F0.5 (`errant`/`errant_f05`).
EXCLUDED_METRICS_PER_BENCHMARK = {
    "ask_gec": {"exact_match"},
    "noreval_multiblimp": {"acc_norm"},
}

# Further exclusions for the NorEval 1.1 dashboards only (noreval_extract).
# BERTScore isn't one of NorEval 1.1's summarization metrics; Prelude's 0-shot
# norsumm_nob run reports it anyway, and keeping it would add a metric only
# one model has. (NorEval 1.2's norsumm tasks do report it, see multisynt.)
NOREVAL11_EXCLUDED_METRICS_PER_BENCHMARK = {
    "norsumm_nob": {"bertscore_f1_avg", "bertscore_f1_max"},
    "norsumm_nno": {"bertscore_f1_avg", "bertscore_f1_max"},
}

# A MultiSynt language may carry a sibling `<Lang>_greedy` results tree with
# greedy-decoding runs of its generative tasks (old-layout dirs named by the
# task's `greedy_path`). They are attached to the sampling-decoding entries as
# `by_decoding.greedy` sub-aggregates — the dashboards' "Decoding" selector —
# and never form a language tab of their own.
MULTISYNT_DECODING_SUFFIX = "_greedy"
# Metric names that some result files use for a metric the task setup knows
# under another name; they are renamed on extraction. ERRANT F0.5 appears as
# `errant` in MultiSynt's greedy (pre-NorEval-1.2) files and in some NorEval
# 1.1 ask_gec runs (Prelude), as `errant_f05` everywhere else.
METRIC_ALIASES = {"errant": "errant_f05"}
# NorEval 1.1's ask_gec is scored with ERRANT outside the harness, and a
# prompt whose ERRANT scoring failed has no ERRANT entry at all. Such a prompt
# counts as 0 (owner's decision, as in the NorEval scores export), so every
# model's prompt aggregates (mean / median / min, not only max) are taken
# over the same prompts. Applied in noreval_extract (NorEval 1.1 dashboards).
ZERO_IF_MISSING_METRICS = {"ask_gec": "errant_f05"}

# NorOLMo training: 8M tokens per step (8192 × 1024).
NOROLMO_TOKENS_PER_STEP = 8192 * 1024

# OpenEuroLLM Prelude training: 2048 sequences × 4096 tokens per iteration.
PRELUDE_TOKENS_PER_STEP = 2048 * 4096

# Display names for Prelude side runs (checkpoint dirs `<run>_iter_<N>`).
PRELUDE_RUN_NAME_MAP = {
    "anneal300b": "300B-token anneal",
}

# NorPrelude: Prelude checkpoints annealed on Scandinavian data mixtures,
# evaluated on NorEval 1.2. Checkpoint dirs are `<run>_i<iteration>`; the
# `prelude_*` run is the main line (the last Prelude checkpoints before the
# anneal; WSM-merged models, which the dashboard does not draw: owner,
# 2026-12-09) and every other run is a run of its own. The iteration
# counter continues Prelude's, so tokens use Prelude's batch.
# The Prelude main line and the Scandinavian anneals are WSM models
# (warmup-stable-merge: the checkpoints within a trailing window of W
# billion training tokens merged into the evaluated model), one run per
# window: `<family>_wsm<W>_<rest>`, e.g. `norA_wsm20_minus-sqrt` is the
# `norA_minus-sqrt` family under a 20B-token window. The dashboard's "WSM
# window" selector switches between the windows (default below); runs
# without a window (Prelude's own anneal and Prelude Long) show under
# every window. Names, colors and the run order below are keyed by family.
NORPRELUDE_WINDOW_RE = re.compile(r"^(?P<prefix>.+?)_wsm(?P<window>\d+)(?P<suffix>.*)$")
NORPRELUDE_DEFAULT_WINDOW = "100"
NORPRELUDE_WINDOW_DISPLAY_NAME = "{}B tokens"
NORPRELUDE_MAIN_FAMILY = "prelude_minus-sqrt"
NORPRELUDE_MAIN_DISPLAY_NAME = "Prelude 9B"
# The iteration at which the anneal runs branch off the Prelude main line
# (owner, 2026-10-08): the dashboard's x-axis counts tokens from it, so the
# last Prelude checkpoint before it (952800) sits slightly below zero and
# the first anneal checkpoints (955200) above.
NORPRELUDE_ANNEAL_START_STEP = 953312
# Runs, in the dashboard's order (and so its legend's): first Prelude's
# own, then the anneals; the share of Scandinavian data in the annealing
# mixture names them.
# `prelude-base_stage2` is Prelude's own ~2T-token anneal (its cooldown,
# dirs `prelude-base_stage2-step_<N>`, from the same branch point):
# "Prelude 9B", in the main line's grey. Prelude Long is the long-context
# model made from its last checkpoint (4,767 more iterations; see
# NORPRELUDE_CHECKPOINT_ALIASES), a run of its own: a single model, kept
# apart from Prelude's anneal and the anneal started from it.
# `scand88` is the 88% mixture annealed from Prelude Long (10T tokens,
# iteration 1,196,860; its checkpoints are named by the total iteration)
# and shares the name and colour of the other 88% anneal (norA): runs of
# the same name share a legend entry on the dashboard.
NORPRELUDE_RUN_NAME_MAP = {
    "prelude-base_stage2": NORPRELUDE_MAIN_DISPLAY_NAME,
    "prelude-base_long-context": "Prelude 9B Long",
    "norA_minus-sqrt": "88% Scandinavian",
    "norB_minus-sqrt": "50% Scandinavian",
    "scand88_minus-sqrt": "88% Scandinavian",
}
NORPRELUDE_RUN_COLOR_MAP = {
    "prelude-base_stage2": "#6b7280",        # grey, as the main line
    "prelude-base_long-context": "#374151",  # dark grey
    "norA_minus-sqrt": "#dc2626",   # red
    "norB_minus-sqrt": "#2563eb",   # blue
    "scand88_minus-sqrt": "#dc2626",   # red, as norA
}
# Checkpoint dirs named otherwise: (run, iteration). Prelude Long, the
# model the 10T anneal starts from (1,192,093, the last iteration of
# Prelude's anneal, + 4,767 context-extension iterations).
NORPRELUDE_CHECKPOINT_ALIASES = {
    "prelude-base_main_long-context": ("prelude-base_long-context", 1196860),
}
# The run a run starts from (family → run id): the dashboard joins the
# two with a light-grey line, from the parent's last checkpoint to the
# run's first (Prelude's anneal → Prelude Long → the 10T anneal).
NORPRELUDE_RUN_PARENTS = {
    "prelude-base_long-context": "prelude-base_stage2",
    "scand88_minus-sqrt": "prelude-base_long-context",
}
# Runs shown for context that do not set the x-axis scale, the anneal that
# is not Norwegian-centric (Prelude's own): the stretch only it covers
# (from the 8T anneals' end to Prelude Long) is squeezed on the dashboard.
NORPRELUDE_CONTEXT_RUNS = {"prelude-base_stage2"}
# Runs left out of the dashboard (owner, 2026-12-09): the baseline m1d1
# anneal (the data stays in data/norprelude/progress).
NORPRELUDE_EXCLUDED_RUNS = {"annealM1D1"}
# Reference models, evaluated once (checkpoint dir without an `_i<N>`
# suffix): drawn as a horizontal line across the chart.
NORPRELUDE_REFERENCE_NAME_MAP = {
    "normistral-11b-long": "NorMistral 11B",
}
NORPRELUDE_REFERENCE_COLOR_MAP = {
    "normistral-11b-long": "#111827",      # near-black, dashed
}

# NorOLMo ablation display names.
ABLATION_NAME_MAP = {
    "stage2-ablation-no-len-ext-stage1-data": "pretraining data, 1→0 decay",
    "stage2-no-len-ext-stage1-data-half-decay": "pretraining data, 1→½ decay",
    "stage2-no-len-ext-stage2-data-half-decay": "midtraining data, 1→½ decay",
    "stage2-newmix": "updated data mixture, 1→½ decay",
    "stage3-newmix": "updated data mixture, ½→0 decay",
    "stage3-no-rope-scaling": "midtraining data, 1→0 decay",
    "stage3-rope-scaling": "midtraining data, RoPE scaling, 1→0 decay",
    "stage3-mainline": "midtraining data, RoPE scaling, ½→0 decay",
}

# ─────────────────────────────────────────────────────────────
# Shared helpers (used by all dashboards)
# ─────────────────────────────────────────────────────────────


def load_yaml(path):
    with open(path) as f:
        return yaml.safe_load(f)


def find_latest_results_json(directory):
    """Find the newest results_*.json or results.json under `directory`."""
    simple = os.path.join(directory, "results.json")
    if os.path.isfile(simple):
        return simple
    pattern = os.path.join(directory, "**", "results_*.json")
    files = glob.glob(pattern, recursive=True)
    if not files:
        return None
    files.sort(key=lambda f: os.path.basename(f))
    return files[-1]


# Wilson score interval (z=1.96 ⇒ 95%). We store half-width / Z as a
# 1σ-equivalent SE so the existing quadrature combination (sampling ⊕ prompt)
# and cross-benchmark propagation in the frontend stay unchanged; the
# frontend multiplies by Z once at display time to produce the CI half-width.
WILSON_Z = 1.959963984540054
WILSON_Z2 = WILSON_Z * WILSON_Z

# Metric names treated as Bernoulli proportions for Wilson / Clopper–Pearson CIs.
# Wilson is computed from (p, n) directly, overriding any harness-supplied
# bootstrap SE (which is essentially Wald and breaks down near p=0 / p=1).
PROPORTION_METRIC_NAMES = {
    "acc", "acc_norm", "acc_mutual_info",
    "em_first", "em", "exact", "exact_match", "is_included",
    "bleu_acc", "rouge1_acc", "rouge2_acc", "rougeL_acc",
}

# Exponentiated mean log-likelihood metrics: per-prompt CIs are computed in
# log-space and exponentiated so probability bounds never dip below 0 or > 1.
LOG_PROB_METRIC_NAMES = {"likelihood_correct", "likelihood_correct_norm"}

# Per-metric native scale (mirrors docs/shared/core.js METRIC_SCALES).
# Needed because a task with metric_scale="percent" (e.g. nortruthfulqa_gen or
# norsumm) can also report [0, 1] metrics like bleu_acc or bertscore_f1_max.
METRIC_SCALES = {
    "acc": "unit", "acc_norm": "unit", "acc_mutual_info": "unit",
    "prob_correct": "unit", "prob_correct_norm": "unit", "prob_correct_mutual_info": "unit",
    "likelihood_correct": "unit", "likelihood_correct_norm": "unit",
    "f1": "unit", "f1_norm": "unit", "f1_mutual_info": "unit",
    "em": "unit", "em_first": "unit", "exact": "unit", "exact_match": "unit",
    "fscore": "unit", "is_included": "unit",
    "bleu_acc": "unit", "rouge1_acc": "unit", "rouge2_acc": "unit", "rougeL_acc": "unit",
    "rouge1": "unit",
    "bertscore_f1_max": "unit", "bertscore_f1_avg": "unit",
    "errant": "unit", "errant_f05": "unit",
    "mcc": "unit",
    "bleu": "percent", "bleu_max": "percent", "bleu_avg": "percent",
    "chrf": "percent", "ter": "percent",
    "rougeL_max": "percent", "rougeL_avg": "percent",
    "rouge1_max": "percent", "rouge2_max": "percent",
    "norm_loglikelihood_corr": "raw",
    "judge": "raw",
}


def metric_scale_for(metric_name, fallback_scale="unit"):
    """Native display scale ('unit', 'percent', or 'raw') for `metric_name`."""
    base = metric_name.split(": ", 1)[0]
    return METRIC_SCALES.get(base, fallback_scale)


def metric_bounds(metric_name, fallback_scale="unit"):
    """Valid (lo, hi) domain bounds for `metric_name` (None = unbounded)."""
    base = metric_name.split(": ", 1)[0]
    if base == "mcc":
        return -1.0, 1.0
    if base == "norm_loglikelihood_corr":
        return None, 0.0
    if base == "ter":
        return 0.0, None
    if base == "judge":
        return 0.0, 5.0
    scale = metric_scale_for(metric_name, fallback_scale)
    if scale == "percent":
        return 0.0, 100.0
    if scale == "unit":
        return 0.0, 1.0
    return None, None


def clamp_ci(lo, hi, bounds):
    """Clamp a (lo, hi) CI pair into valid domain `bounds`."""
    if lo is None or hi is None:
        return lo, hi
    b_lo, b_hi = bounds
    if b_lo is not None:
        lo = max(b_lo, lo)
        hi = max(b_lo, hi)
    if b_hi is not None:
        lo = min(b_hi, lo)
        hi = min(b_hi, hi)
    return lo, hi


def wilson_se(value, n_samples, metric_scale):
    """Wilson 95% CI half-width / Z, as a 1σ-equivalent SE for a [0,1] proportion.

    Defined and finite at p=0 and p=1 (Wald collapses there). Returns None
    when n is unknown or ≤ 1. The output is in the same display scale as
    `value` (i.e. percent stays percent)."""
    if not (n_samples and n_samples > 1):
        return None
    if metric_scale == "percent":
        p = max(0.0, min(1.0, value / 100.0))
        scale = 100.0
    else:
        p = max(0.0, min(1.0, value))
        scale = 1.0
    half_over_z = (
        math.sqrt(p * (1 - p) / n_samples + WILSON_Z2 / (4 * n_samples * n_samples))
        / (1 + WILSON_Z2 / n_samples)
    )
    return half_over_z * scale


def resolve_se(metric_name, value, harness_se, n_samples, metric_scale):
    """Choose an SE for a (metric, value, n) triple.

    Proportion-like metrics → Wilson, regardless of what the harness supplied.
    Other metrics → trust the harness bootstrap SE when present.
    Otherwise → Wilson approximation as a fallback for bounded non-raw metrics
    (sloppy for non-proportions like F1 / ERRANT-F0.5, but the only thing we
    can produce without per-item data; see the dashboard 'About' section)."""
    base = metric_name.split(": ", 1)[0]  # strip subtask suffix if any
    eff_scale = metric_scale_for(metric_name, metric_scale)
    if base in PROPORTION_METRIC_NAMES:
        wse = wilson_se(value, n_samples, eff_scale)
        if wse is not None:
            return wse
    if isinstance(harness_se, (int, float)) and math.isfinite(harness_se):
        return harness_se
    if eff_scale == "raw" or base.startswith("loglikelihood_"):
        return None
    return wilson_se(value, n_samples, eff_scale)


# ─────────────────────────────────────────────────────────────
# Confidence intervals for prompt aggregations
# ─────────────────────────────────────────────────────────────
#
# Estimand: θ_k = aggregation_{i ≤ k} μ(p_i) — the chosen statistic over the
# true performances of the k specific prompts we evaluated. We do NOT try to
# extrapolate to a population of "all reasonable prompts" (untestable from
# k = 5 without parametric assumptions).
#
# For `max` we use Bonferroni-corrected one-sided bounds:
#     L = max_i ℓ_i(α/(2k)),    U = max_i u_i(α/2)
# Per-prompt bounds ℓ_i, u_i use Clopper–Pearson exact binomial for proportion-
# like metrics, exponentiated log-space bounds for `likelihood_correct*`, and
# the normal approximation with the harness/Wilson SE otherwise (clamped to the
# metric's domain). By union bound, P(L > θ_k) ≤ α/2, and the i*-argument gives
# P(U < θ_k) ≤ α/2 with no correction on the upper side. CIs are intentionally
# asymmetric — wider below the point estimate than above.
#
# For `min` the structure is mirrored (Bonferroni on upper, plain on lower).
# For `mean` we use the standard Welch combination of sampling and between-
# prompt variance — that's the right CI for the mean estimand. For `median`
# / `first` we use the sampling CI of the selected prompt directly; there is
# no Bonferroni correction because no selection from k is happening.
#
# The independence-across-prompts assumption is conservative: prompts share
# items, so per-prompt estimates are positively correlated, which would make
# the true joint distribution tighter than the Bonferroni bound assumes.

ALPHA = 0.05  # 95% CI
Z_HI = _norm_dist.ppf(1 - ALPHA / 2)


def _clopper_pearson(c, n, alpha_lo, alpha_hi):
    """Exact binomial CI for a Bernoulli proportion. c successes out of n."""
    lo = 0.0 if c == 0 else float(_beta_dist.ppf(alpha_lo, c, n - c + 1))
    hi = 1.0 if c == n else float(_beta_dist.ppf(1 - alpha_hi, c + 1, n - c))
    return lo, hi


def _per_prompt_ci(value, se, n, scale, is_proportion, alpha_lo, alpha_hi,
                   is_log_prob=False, bounds=(None, None)):
    """Per-prompt (lo, hi) for one prompt's μ̂.

    Uses Clopper–Pearson when (proportion-like + n known), exponentiated
    log-space bounds for `likelihood_correct*`, and otherwise the normal
    approximation with whatever sampling SE we have (clamped to `bounds`).
    Returns values on the original display scale (so percent stays percent)."""
    if is_proportion and n and n >= 1:
        ceil_ = 100.0 if scale == "percent" else 1.0
        p = max(0.0, min(1.0, value / ceil_))
        c = round(p * n)
        lo_unit, hi_unit = _clopper_pearson(c, n, alpha_lo, alpha_hi)
        return lo_unit * ceil_, hi_unit * ceil_
    z_lo = _norm_dist.ppf(1 - alpha_lo)
    z_hi = _norm_dist.ppf(1 - alpha_hi)
    se_use = se if (isinstance(se, (int, float)) and math.isfinite(se)) else 0.0
    if is_log_prob:
        if value <= 0.0 or se_use <= 0.0:
            return clamp_ci(value, value, bounds)
        # Delta-method SE stored in `se` is value * se_log; recover se_log and
        # exponentiate the log-space CI [log(v) - z_lo·se_log, log(v) + z_hi·se_log].
        se_log = se_use / value
        lo = value * math.exp(-min(700.0, z_lo * se_log))
        hi = value * math.exp(min(700.0, z_hi * se_log))
        return clamp_ci(lo, hi, bounds)
    return clamp_ci(value - z_lo * se_use, value + z_hi * se_use, bounds)


def bonferroni_max_ci(triples, scale, is_proportion, is_log_prob=False, bounds=(None, None)):
    """95% CI for max_{i≤k} μ_i via Bonferroni on the lower bound only.

    triples: list of (value, se, n). Returns (lo, hi)."""
    k = len(triples)
    if k == 0:
        return None, None
    alpha_lo = ALPHA / (2 * k)  # union bound across k prompts
    alpha_hi = ALPHA / 2         # no correction needed on upper
    los, his = [], []
    for v, se, n in triples:
        lo, hi = _per_prompt_ci(
            v, se, n, scale, is_proportion, alpha_lo, alpha_hi,
            is_log_prob=is_log_prob, bounds=bounds,
        )
        los.append(lo); his.append(hi)
    return max(los), max(his)


def bonferroni_min_ci(triples, scale, is_proportion, is_log_prob=False, bounds=(None, None)):
    """95% CI for min_{i≤k} μ_i — mirror of max."""
    k = len(triples)
    if k == 0:
        return None, None
    alpha_lo = ALPHA / 2
    alpha_hi = ALPHA / (2 * k)
    los, his = [], []
    for v, se, n in triples:
        lo, hi = _per_prompt_ci(
            v, se, n, scale, is_proportion, alpha_lo, alpha_hi,
            is_log_prob=is_log_prob, bounds=bounds,
        )
        los.append(lo); his.append(hi)
    return min(los), min(his)


def sampling_ci(value, se, n, scale, is_proportion, is_log_prob=False, bounds=(None, None)):
    """Plain 95% CI for one prompt's μ̂ (median / first / single-prompt cases).

    No Bonferroni — we're not selecting from k."""
    return _per_prompt_ci(
        value, se, n, scale, is_proportion, ALPHA / 2, ALPHA / 2,
        is_log_prob=is_log_prob, bounds=bounds,
    )


def welch_mean_ci(triples, scale, is_proportion, bounds=(None, None)):
    """95% CI for the mean over the k prompts, via the Welch–Satterthwaite
    combination of sampling SE and between-prompt SE, clamped to `bounds`."""
    k = len(triples)
    if k == 0:
        return None, None
    values = [v for v, _, _ in triples]
    ses = [se if isinstance(se, (int, float)) else 0.0 for _, se, _ in triples]
    mean_v = sum(values) / k
    # SE of the mean from per-prompt sampling
    se_sampling_sq = sum(s * s for s in ses) / (k * k)
    if k >= 2:
        sd_prompts = math.sqrt(sum((v - mean_v) ** 2 for v in values) / (k - 1))
        se_prompt = sd_prompts / math.sqrt(k)
    else:
        se_prompt = 0.0
    Vs = se_sampling_sq
    Vp = se_prompt * se_prompt
    df_p = max(k - 1, 1)
    denom = (Vp * Vp / df_p) if Vp > 0 else 0.0
    df_eff = (Vs + Vp) ** 2 / denom if denom > 0 else float("inf")
    # Hill 1970 4-term inverse-t for 0.975 quantile
    if df_eff >= 30:
        t = Z_HI
    else:
        d = max(df_eff, 2.0)
        z = Z_HI
        z3, z5, z7, z9 = z ** 3, z ** 5, z ** 7, z ** 9
        g1 = (z3 + z) / 4
        g2 = (5 * z5 + 16 * z3 + 3 * z) / 96
        g3 = (3 * z7 + 19 * z5 + 17 * z3 - 15 * z) / 384
        g4 = (79 * z9 + 776 * z7 + 1482 * z5 - 1920 * z3 - 945 * z) / 92160
        t = z + g1 / d + g2 / d ** 2 + g3 / d ** 3 + g4 / d ** 4
    half = t * math.sqrt(Vs + Vp)
    return clamp_ci(mean_v - half, mean_v + half, bounds)


def single_prompt_index(task_name):
    """Stable pseudo-random prompt pick for a task: the dashboards' "single
    prompt" aggregation shows one prompt chosen at random per task, and that
    pick must stay the same across checkpoints and models (otherwise the
    trajectory would be noise). Taken modulo the prompt count by the
    caller, so the same task draws the same ordinal in every variant list."""
    return int(hashlib.md5(task_name.encode("utf-8")).hexdigest()[:8], 16)


def aggregate_prompt_variants(metric_values, metric_scale="unit", single_pick=None):
    """Reduce per-prompt (value, stderr, n) triples to a prompt-aggregation dict.

    Returns {metric_name: entry} where each entry has:
      max / mean / median / min / first        ← point estimates
      <agg>_ci_lo / <agg>_ci_hi                ← 95% asymmetric CIs
      max_prompt_idx, n_prompts, prompt_sd, prompt_mad
    With `single_pick` (an integer, see single_prompt_index) the entry also
    carries `single` — the score of prompt `single_pick mod n_prompts` —
    plus its sampling CI and `single_prompt_idx`.
    """
    if not metric_values:
        return None
    out = {}
    for metric_name, triples in metric_values.items():
        # Normalize triples: accept legacy (v, se) too, default n = None.
        norm = []
        for t in triples:
            if len(t) == 3:
                norm.append((t[0], t[1], t[2]))
            else:
                norm.append((t[0], t[1], None))
        triples = norm

        base = metric_name.split(": ", 1)[0]
        is_proportion = base in PROPORTION_METRIC_NAMES
        is_log_prob = base in LOG_PROB_METRIC_NAMES
        eff_scale = metric_scale_for(metric_name, metric_scale)
        bounds = metric_bounds(metric_name, metric_scale)
        values = [v for v, _, _ in triples]

        entry = {
            "max": round(max(values), 6),
            "mean": round(statistics.mean(values), 6),
            "median": round(statistics.median(values), 6),
            "min": round(min(values), 6),
            "first": round(values[0], 6),
        }
        max_idx = values.index(max(values))
        entry["max_prompt_idx"] = max_idx

        # Confidence intervals — see helpers above for the methodology.
        lo, hi = bonferroni_max_ci(
            triples, eff_scale, is_proportion, is_log_prob=is_log_prob, bounds=bounds
        )
        entry["max_ci_lo"], entry["max_ci_hi"] = round(lo, 6), round(hi, 6)
        lo, hi = bonferroni_min_ci(
            triples, eff_scale, is_proportion, is_log_prob=is_log_prob, bounds=bounds
        )
        entry["min_ci_lo"], entry["min_ci_hi"] = round(lo, 6), round(hi, 6)
        lo, hi = welch_mean_ci(triples, eff_scale, is_proportion, bounds=bounds)
        entry["mean_ci_lo"], entry["mean_ci_hi"] = round(lo, 6), round(hi, 6)

        # Median: sampling CI of the prompt that achieved it, no Bonferroni.
        # With an even number of prompts the median is the midpoint of the
        # two middle prompts, and so is each bound: the midpoint of their
        # sampling bounds (exact if the two estimates were perfectly
        # correlated, conservative otherwise — prompts share their test
        # items). A single prompt's CI could exclude that midpoint.
        med = statistics.median(values)
        if len(values) % 2:
            middle = [min(range(len(values)), key=lambda i: abs(values[i] - med))]
        else:
            order = sorted(range(len(values)), key=lambda i: values[i])
            middle = order[len(values) // 2 - 1: len(values) // 2 + 1]
        ci_bounds = [
            sampling_ci(
                *triples[i], eff_scale, is_proportion,
                is_log_prob=is_log_prob, bounds=bounds,
            )
            for i in middle
        ]
        lo = sum(b[0] for b in ci_bounds) / len(ci_bounds)
        hi = sum(b[1] for b in ci_bounds) / len(ci_bounds)
        entry["median_ci_lo"], entry["median_ci_hi"] = round(lo, 6), round(hi, 6)
        # First: sampling CI of the first prompt, no Bonferroni.
        v_f, se_f, n_f = triples[0]
        lo, hi = sampling_ci(
            v_f, se_f, n_f, eff_scale, is_proportion,
            is_log_prob=is_log_prob, bounds=bounds,
        )
        entry["first_ci_lo"], entry["first_ci_hi"] = round(lo, 6), round(hi, 6)
        if single_pick is not None:
            idx = single_pick % len(values)
            v_s, se_s, n_s = triples[idx]
            lo, hi = sampling_ci(
                v_s, se_s, n_s, eff_scale, is_proportion,
                is_log_prob=is_log_prob, bounds=bounds,
            )
            entry["single"] = round(v_s, 6)
            entry["single_ci_lo"], entry["single_ci_hi"] = round(lo, 6), round(hi, 6)
            entry["single_prompt_idx"] = idx

        entry["n_prompts"] = len(values)
        if len(values) >= 2:
            entry["prompt_sd"] = round(statistics.stdev(values), 6)
            med_val = statistics.median(values)
            entry["prompt_mad"] = round(
                statistics.median([abs(v - med_val) for v in values]), 6
            )
        else:
            entry["prompt_sd"] = 0.0
            entry["prompt_mad"] = 0.0
        out[metric_name] = entry
    return out


# ─────────────────────────────────────────────────────────────
# NorEval-side (noreval, noreval-gen, norolmo) extraction
# ─────────────────────────────────────────────────────────────


def get_n_samples(n_samples_dict, task_key):
    ns_entry = n_samples_dict.get(task_key, {})
    return ns_entry.get("effective") or ns_entry.get("original")


def collect_prompt_metrics(task_results, n_samples, exclusions, metric_scale,
                           metric_values, rename=None):
    """Append a (value, se, n) triple to `metric_values` for every
    `<metric>,none` entry in one task's results. `rename` optionally maps the
    metric name (used to build "metric: subtask" virtual names); aliased
    names (METRIC_ALIASES) are mapped first."""
    for key, val in task_results.items():
        if not key.endswith(",none") or "_stderr,none" in key:
            continue
        raw_name = key[: -len(",none")]
        if raw_name in exclusions:
            continue
        metric_name = METRIC_ALIASES.get(raw_name, raw_name)
        if isinstance(val, (int, float)):
            harness_se = task_results.get(f"{raw_name}_stderr,none")
            se = resolve_se(metric_name, val, harness_se, n_samples, metric_scale)
            name = rename(metric_name) if rename else metric_name
            metric_values.setdefault(name, []).append((val, se, n_samples))


def reports_metric(task_results, metric):
    """Whether one task's results carry a value for `metric` (under any
    METRIC_ALIASES name)."""
    for key in task_results:
        if key.endswith(",none") and "_stderr,none" not in key:
            raw_name = key[: -len(",none")]
            if METRIC_ALIASES.get(raw_name, raw_name) == metric:
                return True
    return False


# ── Per-prompt detail for the model details' task view ──────────────────
# (write_task_details). A prompt's text as the page shows it: a template
# whose slots, the dataset's fields, are written {{expression}}.


def _format_slots(s):
    """A str.format() template's {name} fields as {{name}} slots ({{ and }}
    escapes become plain braces)."""
    out = []
    for literal, field, _spec, _conv in string.Formatter().parse(s):
        out.append(literal)
        if field is not None:
            out.append("{{" + (field or "?") + "}}")
    return "".join(out)


def _literal_template(node):
    """A string expression (an f-string, a plain string, or a plain string
    .format()-ed) as a display template, or None."""
    if isinstance(node, ast.JoinedStr):
        parts = []
        for v in node.values:
            if isinstance(v, ast.Constant) and isinstance(v.value, str):
                parts.append(v.value)
            elif isinstance(v, ast.FormattedValue):
                parts.append("{{" + ast.unparse(v.value) + "}}")
        return "".join(parts)
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return _format_slots(node.value)
    if (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
            and node.func.attr == "format"):
        return _literal_template(node.func.value)
    return None


def function_prompt_template(src):
    """The prompt a doc_to_text function (its source, as the harness logs
    it) builds: the string it assigns to `prompt`, or else returns, with its
    variables as slots. None when there is no such string."""
    try:
        tree = ast.parse(src)
    except SyntaxError:
        return None
    fn = next((n for n in ast.walk(tree) if isinstance(n, ast.FunctionDef)), None)
    if fn is None:
        return None
    for node in ast.walk(fn):
        if isinstance(node, ast.Assign) and any(
                isinstance(t, ast.Name) and t.id == "prompt" for t in node.targets):
            text = _literal_template(node.value)
            if text is not None:
                return text
    for node in ast.walk(fn):
        if isinstance(node, ast.Return) and node.value is not None:
            text = _literal_template(node.value)
            if text is not None:
                return text
    return None


def display_template(value):
    """A config's doc_to_text / doc_to_choice / doc_to_target as the page
    shows it: a Jinja template as it is, a dataset field as its slot, a
    function's prompt string (function_prompt_template), a list of literal
    choices as a list; anything else (an index) None."""
    if isinstance(value, list):
        return [str(v) for v in value]
    if not isinstance(value, str):
        return None
    if value.lstrip().startswith("def "):
        return function_prompt_template(value)
    if re.fullmatch(r"[A-Za-z_]\w*", value):
        return "{{" + value + "}}"
    return value


def prompt_display_config(cfg):
    """One prompt's config as the task view shows it: its text (with the
    task's instruction, if any, before it), the answer options a multiple-
    choice prompt scores, the reference a generated answer is scored
    against."""
    out = {"text": display_template(cfg.get("doc_to_text")) or ""}
    if cfg.get("description"):
        out["instruction"] = str(cfg["description"])
    if cfg.get("output_type") == "multiple_choice":
        choices = display_template(cfg.get("doc_to_choice"))
        if choices:
            out["choices"] = choices
    elif cfg.get("output_type") == "generate_until":
        target = display_template(cfg.get("doc_to_target"))
        if target:
            out["target"] = target
    return out


def task_about(cfg):
    """A task's setup, from one of its prompts' configs: the dataset (its
    Hugging Face path, subset, split), the output type and, for generated
    answers, the decoding."""
    about = {
        "dataset": cfg.get("dataset_path") or "",
        "subset": cfg.get("dataset_name") or "",
        "split": cfg.get("test_split") or cfg.get("validation_split") or "",
        "output": cfg.get("output_type") or "",
    }
    if about["output"] == "generate_until":
        gen = cfg.get("generation_kwargs") or {}
        about["max_tokens"] = gen.get("max_new_tokens") or gen.get("max_gen_toks")
        about["until"] = [str(u) for u in (gen.get("until") or [])]
        about["sampling"] = bool(gen.get("do_sample"))
    return about


def collect_prompt_details(data, benchmark_name, subtasks, config, bench_exclusions,
                           metric_scale, out):
    """Fill `out` with one results file's per-prompt detail: the main
    metric's value and plain 95% CI with each prompt ("prompts": {index:
    (value, lo, hi)}; prompt <benchmark>_p<N> is index N, a lone
    <benchmark> entry index 0) and in each subtask ("parts": {code: (value,
    lo, hi)}), each prompt's display config ("configs"), the task's setup
    ("about") and its number of examples ("examples"). The values are the
    ones the aggregate reduces (noreval_extract)."""
    main = config["main_metric"]
    is_proportion = main.split(": ", 1)[0] in PROPORTION_METRIC_NAMES
    zero_fill = ZERO_IF_MISSING_METRICS.get(benchmark_name)
    results = data.get("results", {})
    n_samples_dict = data.get("n-samples", {})
    configs = data.get("configs", {})

    def point(task_results, n):
        values = {}
        collect_prompt_metrics(task_results, n, bench_exclusions, metric_scale, values)
        triples = values.get(main)
        if triples:
            v, se, n = triples[0]
        elif zero_fill == main and not reports_metric(task_results, zero_fill):
            v, se = 0.0, resolve_se(zero_fill, 0.0, None, n, metric_scale)
        else:
            return None
        lo, hi = sampling_ci(v, se, n, metric_scale, is_proportion)
        return (round(v, 6), round(lo, 6), round(hi, 6))

    prompts, cfgs, examples = {}, {}, None
    for task_key, task_results in results.items():
        if task_key == benchmark_name:
            idx = 0
        else:
            m = re.fullmatch(re.escape(benchmark_name) + r"_p(\d+)", task_key)
            if not m:
                continue
            idx = int(m.group(1))
        n = get_n_samples(n_samples_dict, task_key)
        p = point(task_results, n)
        if p is not None:
            prompts[idx] = p
        if task_key in configs:
            cfgs[idx] = prompt_display_config(configs[task_key])
        if examples is None and n:
            examples = n
    parts = {}
    for code in (subtasks or {}):
        key = f"{benchmark_name}_{code}"
        if key in results:
            n = get_n_samples(n_samples_dict, key)
            p = point(results[key], n)
            if p is not None:
                parts[code] = p
            if key in configs and not cfgs:
                cfgs[0] = prompt_display_config(configs[key])
    if examples is None and subtasks:
        ns = [get_n_samples(n_samples_dict, f"{benchmark_name}_{c}") for c in subtasks]
        examples = sum(n for n in ns if n) or None
    first = next((configs[k] for k in configs if k.startswith(benchmark_name)), None)
    out.update(prompts=prompts, parts=parts, configs=cfgs,
               about=task_about(first) if first else {}, examples=examples)


def noreval_extract(results_json_path, benchmark_name, subtasks, metrics_setup_entry,
                    prompt_details=None):
    """Read a NorEval result JSON and aggregate metrics across prompt variants.

    For each `(benchmark_name|benchmark_name_p<N>)` entry under "results", and
    optionally each subtask entry (`benchmark_name_<subtask>`), extract every
    `<metric>,none` value. Aggregate across prompt variants with
    aggregate_prompt_variants(). A prompt that lacks its benchmark's
    ZERO_IF_MISSING_METRICS metric (ask_gec's ERRANT) counts as 0 for it.
    With `prompt_details` (a dict), also fills it with the file's
    per-prompt detail (collect_prompt_details).

    Returns {metric_name: {…}} or None.
    """
    try:
        with open(results_json_path) as f:
            data = json.load(f)
    except json.JSONDecodeError:
        print(f"  WARNING: corrupt JSON, skipping: {results_json_path}")
        return None

    results = data.get("results", {})
    n_samples_dict = data.get("n-samples", {})
    bench_exclusions = (
        EXCLUDED_METRICS
        | EXCLUDED_METRICS_PER_BENCHMARK.get(benchmark_name, set())
        | NOREVAL11_EXCLUDED_METRICS_PER_BENCHMARK.get(benchmark_name, set())
    )
    metric_scale = (
        metrics_setup_entry.get("metric_scale", "unit")
        if metrics_setup_entry else "unit"
    )

    zero_fill = ZERO_IF_MISSING_METRICS.get(benchmark_name)
    metric_values = {}  # metric_name -> [(value, stderr_or_None, n), ...]
    prompt_re = re.compile(rf"^{re.escape(benchmark_name)}_p\d+$")
    for task_key, task_results in results.items():
        if task_key == benchmark_name or prompt_re.match(task_key):
            n_samples = get_n_samples(n_samples_dict, task_key)
            collect_prompt_metrics(
                task_results, n_samples,
                bench_exclusions, metric_scale, metric_values,
            )
            if zero_fill and not reports_metric(task_results, zero_fill):
                se = resolve_se(zero_fill, 0.0, None, n_samples, metric_scale)
                metric_values.setdefault(zero_fill, []).append((0.0, se, n_samples))

    for subtask_code, subtask_info in (subtasks or {}).items():
        subtask_key = f"{benchmark_name}_{subtask_code}"
        task_results = results.get(subtask_key)
        if not task_results:
            continue
        pretty_name = subtask_info["pretty_name"]
        collect_prompt_metrics(
            task_results, get_n_samples(n_samples_dict, subtask_key),
            bench_exclusions, metric_scale, metric_values,
            rename=lambda m, p=pretty_name: f"{m}: {p}",
        )

    if prompt_details is not None and metrics_setup_entry:
        collect_prompt_details(data, benchmark_name, subtasks, metrics_setup_entry,
                               bench_exclusions, metric_scale, prompt_details)

    return aggregate_prompt_variants(metric_values, metric_scale)


def noreval_process_model_dir(model_path, metrics_setup, details=None):
    """Walk one model directory and collect per-benchmark per-shot scores.

    Returns (scores, discovered_metrics) where:
      scores = {benchmark: {shot: {metric: {…}}}}
      discovered_metrics = {benchmark: set_of_metric_names}
    With `details` (a dict), also fills details[benchmark][shot] with the
    per-prompt detail of each results file (collect_prompt_details).
    """
    scores = {}
    discovered = {}
    for benchmark, config in metrics_setup.items():
        subtasks = config.get("subtasks")
        bench_scores = {}
        for shot_key, shot_dir_name in SHOT_DIRS.items():
            shot_path = os.path.join(model_path, benchmark, shot_dir_name)
            if not os.path.isdir(shot_path):
                continue
            results_file = find_latest_results_json(shot_path)
            if results_file is None:
                continue
            prompt_details = {} if details is not None else None
            agg = noreval_extract(results_file, benchmark, subtasks, config, prompt_details)
            if agg is not None:
                bench_scores[shot_key] = agg
                discovered.setdefault(benchmark, set()).update(agg.keys())
                if prompt_details:
                    details.setdefault(benchmark, {})[shot_key] = prompt_details
        if bench_scores:
            scores[benchmark] = bench_scores
    return scores, discovered


def build_noreval_metrics_info(metrics_setup, discovered_metrics):
    """Build the metrics_setup section for a noreval-side data.json."""
    info = {}
    for benchmark, config in metrics_setup.items():
        max_perf = 100.0 if config.get("metric_scale") == "percent" else 1.0
        main_metric = config["main_metric"]
        disc = discovered_metrics.get(benchmark, set())
        base_metrics = {m for m in disc if ": " not in m}
        subtask_metrics = sorted(m for m in disc if ": " in m)
        base_others = sorted(base_metrics - {main_metric})
        available = (
            ([main_metric] if main_metric in disc else [])
            + base_others
            + subtask_metrics
        )
        if not available:
            available = sorted(disc)
        entry = {
            "pretty_name": config["pretty_name"],
            "description": config.get("description", ""),
            "main_metric": main_metric,
            "random_baseline": config["random_baseline"],
            "max_performance": max_perf,
            "category": config.get("category", "Uncategorized"),
            "evaluation_type": config.get("evaluation_type", ""),
            "metric_scale": config.get("metric_scale", "unit"),
            "url": config.get("url", ""),
            "available_metrics": available,
        }
        entry.update(other_random_baselines(config, disc, benchmark))
        if config.get("subtasks"):
            entry["subtasks"] = {
                code: {
                    "pretty_name": st["pretty_name"],
                    "description": st.get("description", ""),
                }
                for code, st in config["subtasks"].items()
            }
        info[benchmark] = entry
    return info


def load_models_yaml(path):
    """Load a NorEval models YAML into the model-metadata section of data.json.

    Returns a dict whose keys are exactly the model_* / default_models fields
    the comparison dashboards read, so callers can splat it into the output.
    """
    meta = {
        "model_display_names": {},
        "model_categories": {},
        "model_organizations": {},
        "model_parameters": {},
        "model_colors": {},
        "model_fully_open": {},
        "model_info": {},
        "default_models": [],
    }
    if not path.exists():
        return meta
    for model_dir, cfg in load_yaml(path).items():
        meta["model_display_names"][model_dir] = cfg.get("display_name", model_dir)
        meta["model_categories"][model_dir] = cfg.get("category", "multilingual")
        meta["model_organizations"][model_dir] = cfg.get("organization", "")
        meta["model_parameters"][model_dir] = cfg.get("parameters", 0)
        meta["model_fully_open"][model_dir] = bool(cfg.get("fully_open", False))
        if cfg.get("default"):
            meta["default_models"].append(model_dir)
        if cfg.get("color"):
            meta["model_colors"][model_dir] = cfg["color"]
        info = {
            "description": cfg.get("description", ""),
            "huggingface_url": cfg.get("huggingface_url", ""),
            "license": cfg.get("license", ""),
        }
        if any(info.values()):
            meta["model_info"][model_dir] = info
    return meta


def build_noreval_lang_lists(metrics_setup):
    """Compute the language-membership lists used by the language filter."""
    nno = sorted(b for b in metrics_setup if "_nno" in b)
    sme = sorted(
        [b for b in metrics_setup if "_sme" in b]
        + (["noreval_multiblimp"] if "noreval_multiblimp" in metrics_setup else [])
    )
    nob_nno = sorted(b for b in metrics_setup if b in {
        "norsumm_nob_nno_translation", "norsumm_nno_nob_translation"
    })
    shared = ["slide"] if "slide" in metrics_setup else []
    return nno, sme, nob_nno, shared


# ─────────────────────────────────────────────────────────────
# NorEval comparison dashboards (base + instruct)
# ─────────────────────────────────────────────────────────────


def build_comparison_data(results_dir, models_yaml, metrics_setup, details=None):
    """Build a complete data.json for a comparison dashboard. With `details`
    (a dict), also fills details[model][benchmark][shot] with the per-prompt
    detail the model details' task view shows (write_task_details)."""
    models = {}
    discovered = {}
    if results_dir.is_dir():
        for model_dir in sorted(os.listdir(results_dir)):
            model_path = results_dir / model_dir
            if not model_path.is_dir():
                continue
            print(f"  Model: {model_dir}")
            model_details = {} if details is not None else None
            scores, disc = noreval_process_model_dir(str(model_path), metrics_setup, model_details)
            models[model_dir] = scores
            if model_details is not None:
                details[model_dir] = model_details
            for b, mset in disc.items():
                discovered.setdefault(b, set()).update(mset)

    nno, sme, nob_nno, shared = build_noreval_lang_lists(metrics_setup)

    return {
        "metrics_setup": build_noreval_metrics_info(metrics_setup, discovered),
        "nno_benchmarks": nno,
        "sme_benchmarks": sme,
        "nob_nno_translation_benchmarks": nob_nno,
        "shared_language_benchmarks": shared,
        **load_models_yaml(models_yaml),
        "models": models,
    }


# ─────────────────────────────────────────────────────────────
# NorOLMo progression dashboard
# ─────────────────────────────────────────────────────────────


def build_norolmo_data(metrics_setup):
    """Walk data/norolmo/progress/ and build the norolmo data.json."""
    progress = {}
    ablations = {}
    discovered = {}

    if NOROLMO_PROGRESS.is_dir():
        for ckpt_dir in sorted(os.listdir(NOROLMO_PROGRESS)):
            ckpt_path = NOROLMO_PROGRESS / ckpt_dir
            if not ckpt_path.is_dir() or not ckpt_dir.startswith("NorOLMo-"):
                continue
            step_str = ckpt_dir.rsplit("-", 1)[-1]
            if not step_str.isdigit():
                continue
            step = int(step_str)
            if ckpt_dir.startswith("NorOLMo-step-"):
                # Main-line checkpoint: NorOLMo-step-{N}
                print(f"  Checkpoint: step {step}")
                target = progress
            else:
                # Ablation checkpoint: NorOLMo-<ablation_name>-step-{N}
                suffix = ckpt_dir[len("NorOLMo-"):]
                step_idx = suffix.rfind("-step-")
                if step_idx <= 0:
                    continue
                ablation_name = suffix[:step_idx]
                print(f"  Ablation {ablation_name}: step {step}")
                target = ablations.setdefault(ablation_name, {})
            scores, disc = noreval_process_model_dir(str(ckpt_path), metrics_setup)
            target[step] = scores
            for b, mset in disc.items():
                discovered.setdefault(b, set()).update(mset)

    ablation_display_names = {
        n: ABLATION_NAME_MAP.get(n, n.replace("-", " ").title())
        for n in ablations
    }

    nno, sme, nob_nno, shared = build_noreval_lang_lists(metrics_setup)

    return {
        "metrics_setup": build_noreval_metrics_info(metrics_setup, discovered),
        "nno_benchmarks": nno,
        "sme_benchmarks": sme,
        "nob_nno_translation_benchmarks": nob_nno,
        "shared_language_benchmarks": shared,
        "progress": progress,
        "ablations": ablations,
        "ablation_display_names": ablation_display_names,
    }


# ─────────────────────────────────────────────────────────────
# MultiSynt extraction
# ─────────────────────────────────────────────────────────────


def extract_task_metrics(task_results, n_samples, bench_exclusions, metric_scale):
    """{metric: (value, se, n)} for one lm-eval task entry.

    Accepts any `<metric>,<suffix>` key (`,none`, `,sampling`, …), skipping
    the alias, stderr entries, excluded and non-finite metrics. The SE comes
    from resolve_se() (Wilson for proportions, else the harness bootstrap).
    """
    metrics = {}
    for key, val in task_results.items():
        if key == "alias" or "," not in key or "_stderr," in key:
            continue
        metric_name, metric_suffix = key.rsplit(",", 1)
        if metric_name in bench_exclusions:
            continue
        if isinstance(val, (int, float)) and math.isfinite(val):
            harness_se = task_results.get(f"{metric_name}_stderr,{metric_suffix}")
            if not (isinstance(harness_se, (int, float)) and math.isfinite(harness_se)):
                harness_se = None
            se = resolve_se(metric_name, val, harness_se, n_samples, metric_scale)
            if metric_name in LOGLIKELIHOOD_METRIC_RENAMES:
                metric_name, exponentiate = LOGLIKELIHOOD_METRIC_RENAMES[metric_name]
                if exponentiate:
                    prob = math.exp(val)
                    val, se = prob, (prob * se if se is not None else None)
            metrics[metric_name] = (val, se, n_samples)
    return metrics


def multisynt_extract(results_json_path, benchmark_name, task_config_entry, match_name=None):
    """Read one MultiSynt partition's results JSON.

    MultiSynt scores use suffixes other than `,none` (e.g. `,remove_whitespace`),
    so we accept any `,<suffix>` form. Only the benchmark's own (or per-
    partition `_p<N>`) entries are read — subtask entries like
    `global_mmlu_french_business_p0` are skipped, since lm-eval also reports
    the group aggregate under `results`. `match_name` overrides the name used
    to match result keys (e.g. `norbelebele_cf` for a formulation variant of
    `norbelebele`); `benchmark_name` still keys the metric exclusions.
    Returns {metric: (value, se, n)} or None.
    """
    if match_name is None:
        match_name = benchmark_name
    try:
        with open(results_json_path) as f:
            data = json.load(f)
    except (json.JSONDecodeError, OSError):
        print(f"  WARNING: corrupt or unreadable JSON, skipping: {results_json_path}")
        return None
    results = data.get("results", {})
    n_samples_dict = data.get("n-samples", {})
    metric_scale = (
        task_config_entry.get("metric_scale", "unit") if task_config_entry else "unit"
    )
    bench_exclusions = EXCLUDED_METRICS | EXCLUDED_METRICS_PER_BENCHMARK.get(
        benchmark_name, set()
    )

    metrics = {}
    prompt_re = re.compile(rf"^{re.escape(match_name)}_p\d+$")
    for task_key, task_results in results.items():
        if not (task_key == match_name or prompt_re.match(task_key)):
            continue
        metrics.update(extract_task_metrics(
            task_results, get_n_samples(n_samples_dict, task_key),
            bench_exclusions, metric_scale,
        ))

    return metrics if metrics else None


# Metric families micro-averaged by `aggregator: multiblimp` tasks (each is a
# Bernoulli proportion, so sample-weighted averaging and Wilson CIs apply).
MULTIBLIMP_AGG_METRICS = ("acc", "acc_norm", "acc_mutual_info")


def micro_average_multiblimp(entries, bench_exclusions):
    """Micro-average per-phenomenon multiblimp results.

    `entries` holds (task_results, n_samples) pairs, one per phenomenon.
    Each accuracy-family metric is averaged weighted by sample count (as
    noreval_multiblimp is reported in noreval-stats) and gets a Wilson SE.
    Returns {metric: (micro, se, total_n)} or None.
    """
    totals = {}
    for task_results, n in entries:
        if not task_results or not n:
            continue
        for metric in MULTIBLIMP_AGG_METRICS:
            if metric in bench_exclusions:
                continue
            val = task_results.get(f"{metric},none")
            if val is None:
                continue
            totals.setdefault(metric, [0.0, 0])
            totals[metric][0] += val * n
            totals[metric][1] += n

    out = {}
    for metric, (weighted, total_n) in totals.items():
        micro = weighted / total_n
        se = wilson_se(micro, total_n, "unit") or 0.0
        out[metric] = (micro, se, total_n)
    return out or None


def multisynt_process_multiblimp(sub_entries, bench_exclusions):
    """Aggregate multiblimp per-phenomenon result dirs into micro-averaged scores.

    `sub_entries` holds (subdir_path, results_key) pairs, one per phenomenon,
    each keyed by the lm-eval task name inside its results JSON.
    """
    entries = []
    for sub_path, key in sub_entries:
        results_file = find_latest_results_json(sub_path)
        if results_file is None:
            continue
        try:
            with open(results_file) as f:
                data = json.load(f)
        except (json.JSONDecodeError, OSError):
            print(f"  WARNING: corrupt or unreadable JSON, skipping: {results_file}")
            continue
        entries.append((
            data.get("results", {}).get(key),
            data.get("n-samples", {}).get(key, {}).get("effective")
            or data.get("n-samples", {}).get(key, {}).get("original"),
        ))
    return micro_average_multiblimp(entries, bench_exclusions)


# Prompt-formulation subdirs (Norwegian v2 layout): each holds its own p<N>
# partitions, all pooled as prompt variants of the parent task.
MULTISYNT_FORMULATIONS = ("cf", "mcf", "hybrid")

# Matches a formulation tag embedded in a variant dir name (Finnish layout,
# e.g. `arc_challenge_fi_cf_fbv2`).
MULTISYNT_FORMULATION_RE = re.compile(
    r"(?:^|_)(" + "|".join(MULTISYNT_FORMULATIONS) + r")(?:_|$)"
)

# Suffix of a flat variant dir name (NorEval-1.2 layout), where formulation
# and prompt partition are embedded in the name itself rather than nested as
# subdirs: `norbelebele_nob_cf_p0`, or `ask_gec_nob_p3` (no formulation).
MULTISYNT_FLAT_SUFFIX = r"(?:_(%s))?_p\d+" % "|".join(MULTISYNT_FORMULATIONS)
MULTISYNT_FLAT_SUFFIX_RE = re.compile(MULTISYNT_FLAT_SUFFIX + r"$")


def multisynt_flat_variant_dirs(ckpt_path, src_dir, src_form):
    """Variant dirs for a task whose nested source dir is absent (flat layout).

    Looks next to where the source dir would be — and, for nested `path`
    configs, in the checkpoint dir itself — for `<base>[_<form>]_p<N>` dirs.
    Each one is a single prompt variant; its dir name doubles as the results
    key inside its JSON.
    """
    base = os.path.basename(src_dir)
    pattern = re.compile(re.escape(base) + MULTISYNT_FLAT_SUFFIX)
    for parent in dict.fromkeys((os.path.dirname(src_dir), ckpt_path)):
        if not os.path.isdir(parent):
            continue
        found = []
        for entry in sorted(os.listdir(parent)):
            m = pattern.fullmatch(entry)
            if m and os.path.isdir(os.path.join(parent, entry)):
                found.append((os.path.join(parent, entry), entry, m.group(1) or src_form))
        if found:
            return found
    return []


def multisynt_partition_dirs(path):
    """Sorted p<N> partition subdirs of `path` (empty if un-partitioned)."""
    return sorted(
        os.path.join(path, d)
        for d in os.listdir(path)
        if os.path.isdir(os.path.join(path, d)) and d.startswith("p") and d[1:].isdigit()
    )


def reduce_prompt_variants(partition_results, scale, single_pick=None):
    """Reduce (form_label, {metric: (val, se, n)}) pairs — one per prompt
    variant — to {metric: prompt-aggregation dict}. With ≥2 formulation
    labels, each formulation is additionally aggregated on its own under the
    entry's `by_form` so the dashboards' formulation selector can show it in
    isolation. `single_pick` (see single_prompt_index) adds the `single`
    aggregate to the pooled and the per-formulation entries alike."""
    def collect(results):
        metric_values = {}
        for pmetrics in results:
            for metric_name, tup in pmetrics.items():
                metric_values.setdefault(metric_name, []).append(tup)
        return metric_values

    agg = aggregate_prompt_variants(
        collect([m for _, m in partition_results]), scale, single_pick
    )
    if agg is None:
        return None

    labels = {form for form, _ in partition_results if form}
    if len(labels) >= 2:
        for form in (f for f in MULTISYNT_FORMULATIONS if f in labels):
            sub = aggregate_prompt_variants(
                collect([m for f, m in partition_results if f == form]), scale,
                single_pick,
            )
            for metric_name, entry in (sub or {}).items():
                if metric_name in agg:
                    agg[metric_name].setdefault("by_form", {})[form] = entry
    return agg


def multisynt_greedy_partitions(greedy_ckpt_path, benchmark, config):
    """(None, {metric: (val, se, n)}) per prompt of the task's greedy-decoding
    run under the sibling `<Lang>_greedy` checkpoint dir (old nested layout:
    `<greedy_path>/p<N>/` subdirs, or a bare dir for a single prompt).
    Greedy-only metric names are mapped through METRIC_ALIASES."""
    if greedy_ckpt_path is None or not config.get("greedy_path"):
        return []
    src_dir = os.path.join(greedy_ckpt_path, config["greedy_path"])
    if not os.path.isdir(src_dir):
        return []
    match_name = os.path.basename(config["greedy_path"])
    out = []
    for path in multisynt_partition_dirs(src_dir) or [src_dir]:
        results_file = find_latest_results_json(path)
        if results_file is None:
            continue
        # Result keys carry either the old dir name (`tatoeba_eng_nob_p0`)
        # or, for runs redone under the 1.2 config, the current task name.
        metrics = (multisynt_extract(results_file, benchmark, config, match_name)
                   or multisynt_extract(results_file, benchmark, config, benchmark))
        if metrics:
            out.append((None, {METRIC_ALIASES.get(m, m): t for m, t in metrics.items()}))
    return out


def multisynt_process_checkpoint(ckpt_path, task_configs, shot, greedy_ckpt_path=None):
    """Process one checkpoint directory. Returns {bench: {shot: {metric: {…}}}}.
    With `greedy_ckpt_path` (the same checkpoint in the language's sibling
    greedy-decoding tree), each metric entry of a task that has a greedy run
    also carries it under `by_decoding.greedy`."""
    scores = {}
    for benchmark, config in task_configs.items():
        partition_results = []
        if config.get("aggregator") == "multiblimp":
            # Phenomenon subdirs live either inside the task's own directory
            # (nested layout) or directly in the checkpoint dir with the task
            # name as prefix (NorEval-1.2 flat layout).
            bench_path = os.path.join(ckpt_path, config.get("path", benchmark))
            parent = bench_path if os.path.isdir(bench_path) else ckpt_path
            sub_entries = [
                (os.path.join(parent, d), d)
                for d in sorted(os.listdir(parent))
                if d.startswith(f"{benchmark}_")
                and os.path.isdir(os.path.join(parent, d))
            ]
            agg_metrics = force_degenerate_pmi(multisynt_process_multiblimp(
                sub_entries, EXCLUDED_METRICS_PER_BENCHMARK.get(benchmark, set())
            ), config, shot)
            if agg_metrics:
                partition_results.append((None, agg_metrics))
        else:
            # A task's runs may live under several variant sources, all pooled
            # as prompt variants: multiple `paths` (Finnish's sibling
            # `*_cf_fbv2`/`*_mcf_fbv2` dirs, matched by their own dir name) and
            # cf/mcf/hybrid formulation subdirs inside a source (Norwegian v2,
            # matched as `<task>_<formulation>`). Each source holds one p<N>
            # subdir per prompt; a bare directory means a single
            # un-partitioned run.
            # Each source carries a formulation label: the subdir name for
            # formulation subdirs, or a tag embedded in a multi-`paths` dir
            # name (`arc_challenge_fi_cf_fbv2` → "cf"). Labels drive the
            # per-formulation `by_form` sub-aggregates below.
            if "paths" in config:
                sources = []
                for p in config["paths"]:
                    m = MULTISYNT_FORMULATION_RE.search(p.rsplit("/", 1)[-1])
                    sources.append(
                        (os.path.join(ckpt_path, p), p.replace("/", "_"),
                         m.group(1) if m else None)
                    )
            else:
                sources = [
                    (os.path.join(ckpt_path, config.get("path", benchmark)), benchmark, None)
                ]

            search_dirs = []
            for src_dir, src_name, src_form in sources:
                if not os.path.isdir(src_dir):
                    search_dirs += multisynt_flat_variant_dirs(
                        ckpt_path, src_dir, src_form
                    )
                    continue
                found = [
                    (p, src_name, src_form) for p in multisynt_partition_dirs(src_dir)
                ]
                for form in MULTISYNT_FORMULATIONS:
                    form_dir = os.path.join(src_dir, form)
                    if not os.path.isdir(form_dir):
                        continue
                    form_name = f"{src_name}_{form}"
                    found += [
                        (p, form_name, form) for p in multisynt_partition_dirs(form_dir)
                    ] or [(form_dir, form_name, form)]
                search_dirs += found or [(src_dir, src_name, src_form)]

            for path, match_name, form in search_dirs:
                results_file = find_latest_results_json(path)
                if results_file is None:
                    continue
                metrics = force_degenerate_pmi(
                    multisynt_extract(results_file, benchmark, config, match_name), config, shot
                )
                if metrics:
                    partition_results.append((form, metrics))

        if not partition_results:
            continue

        agg = reduce_prompt_variants(
            partition_results, config.get("metric_scale", "unit"),
            single_pick=single_prompt_index(benchmark),
        )
        if agg is None:
            continue
        greedy = reduce_prompt_variants(
            multisynt_greedy_partitions(greedy_ckpt_path, benchmark, config),
            config.get("metric_scale", "unit"),
            single_pick=single_prompt_index(benchmark),
        )
        # Only the metrics the sampling run reports (drops e.g. the old
        # ask_gec exact_match placeholder).
        for metric_name, entry in (greedy or {}).items():
            if metric_name in agg:
                agg[metric_name].setdefault("by_decoding", {})["greedy"] = entry
        scores[benchmark] = {shot: agg}
    return scores


def multisynt_parse_model_dir(name):
    """Map e.g. 'hplt2_0shot_checkpoints' → ('hplt2', '0')."""
    m = re.match(r"^(.+?)_(\d+)shot_checkpoints$", name, re.IGNORECASE)
    return (m.group(1).lower(), m.group(2)) if m else (None, None)


def multisynt_parse_checkpoint_name(name):
    """Map checkpoint dir name to billions of tokens (or 'main')."""
    if name.isdigit():
        # 2048 sequences × 1024 tokens per step
        val = round(int(name) * 2048 * 1024 / 1e9, 1)
        return int(val) if val == int(val) else val
    upper = name.upper()
    if upper.endswith("B") and upper[:-1].isdigit():
        return int(upper[:-1])
    if name == "main":
        return "main"
    return None


def multisynt_discover_language_tasks(lang_dir, task_configs):
    """Find which configured tasks have results in this language.

    A task may declare one nested `path` (e.g. `noropenbookqa/noropenbookqa_nob`)
    or several `paths` (Finnish's sibling `*_cf_fbv2`/`*_mcf_fbv2` variant
    dirs), so every configured path is probed directly rather than walking
    the tree. Flat-layout dirs (NorEval 1.2) are recognized by stripping the
    embedded formulation/partition suffix and matching the config whose path
    basename remains; aggregator tasks instead claim every dir sharing their
    name as prefix (`multiblimp_ltg_sme_1-23`).
    """
    found = set()
    unknown = set()
    configured_paths = {}
    for key, cfg in task_configs.items():
        for p in cfg.get("paths", [cfg.get("path", key)]):
            configured_paths[p] = key
    known_tops = {p.split("/", 1)[0] for p in configured_paths}
    flat_bases = {os.path.basename(p): key for p, key in configured_paths.items()}
    aggregator_prefixes = {
        f"{key}_": key for key, cfg in task_configs.items() if cfg.get("aggregator")
    }

    for model_dir in os.listdir(lang_dir):
        model_path = os.path.join(lang_dir, model_dir)
        if not os.path.isdir(model_path) or model_dir.startswith("."):
            continue
        for ckpt in os.listdir(model_path):
            ckpt_path = os.path.join(model_path, ckpt)
            if not os.path.isdir(ckpt_path) or ckpt.startswith("."):
                continue
            for path, task in configured_paths.items():
                if task not in found and os.path.isdir(os.path.join(ckpt_path, path)):
                    found.add(task)
            for top in os.listdir(ckpt_path):
                top_path = os.path.join(ckpt_path, top)
                if not os.path.isdir(top_path) or top.startswith("."):
                    continue
                if top in known_tops:
                    continue
                base = MULTISYNT_FLAT_SUFFIX_RE.sub("", top)
                agg_key = next(
                    (k for p, k in aggregator_prefixes.items() if top.startswith(p)),
                    None,
                )
                if base != top and base in flat_bases:
                    found.add(flat_bases[base])
                elif agg_key is not None:
                    found.add(agg_key)
                else:
                    unknown.add(top)
    return found, unknown


def build_multisynt_data():
    """Build the multisynt data.json with per-language model trajectories."""
    if not MULTISYNT_RESULTS.is_dir():
        return {"languages": {}}

    all_task_configs = load_yaml(MULTISYNT_TASKS_YAML)
    model_configs = load_yaml(MULTISYNT_MODELS_YAML)

    output = {"languages": {}}
    for lang_name in sorted(os.listdir(MULTISYNT_RESULTS)):
        lang_dir = MULTISYNT_RESULTS / lang_name
        if (not lang_dir.is_dir() or lang_name.startswith(".")
                or lang_name.endswith(MULTISYNT_DECODING_SUFFIX)):
            continue
        greedy_dir = MULTISYNT_RESULTS / (lang_name + MULTISYNT_DECODING_SUFFIX)
        print(f"\n=== MultiSynt language: {lang_name} ===")
        if greedy_dir.is_dir():
            print(f"  (greedy-decoding tree: {greedy_dir.name})")

        lang_tasks, unknown_tasks = multisynt_discover_language_tasks(
            str(lang_dir), all_task_configs
        )
        task_configs = {t: all_task_configs[t] for t in sorted(lang_tasks)}
        for u in sorted(unknown_tasks):
            print(f"  WARNING: no config for task '{u}', skipping")

        discovered = {}
        discovered_forms = {}
        discovered_decodings = {}
        models_out = {}

        # Group model dirs by base name (hplt2_0shot_checkpoints + _5shot → hplt2)
        model_groups = {}
        for entry in sorted(os.listdir(lang_dir)):
            entry_path = lang_dir / entry
            if not entry_path.is_dir() or entry.startswith("."):
                continue
            base_model, shot = multisynt_parse_model_dir(entry)
            if base_model is None:
                print(f"  WARNING: cannot parse '{entry}', skipping")
                continue
            model_groups.setdefault(base_model, []).append((entry, shot, entry_path))

        for base_model in sorted(model_groups):
            cfg = model_configs.get(base_model, {})
            display_name = cfg.get("display_name", base_model)
            color = cfg.get("color", "#6366f1")
            print(f"  Model: {base_model} ({display_name})")
            progress = {}
            for model_dir_name, shot, model_path in model_groups[base_model]:
                print(f"    Shot {shot}-shot ({model_dir_name})")
                for ckpt_name in sorted(os.listdir(model_path)):
                    ckpt_path = model_path / ckpt_name
                    if not ckpt_path.is_dir() or ckpt_name.startswith("."):
                        continue
                    tokens_b = multisynt_parse_checkpoint_name(ckpt_name)
                    if tokens_b is None:
                        continue
                    greedy_ckpt = greedy_dir / model_dir_name / ckpt_name
                    scores = multisynt_process_checkpoint(
                        str(ckpt_path), task_configs, shot,
                        greedy_ckpt_path=str(greedy_ckpt) if greedy_ckpt.is_dir() else None,
                    )
                    if scores:
                        bucket = progress.setdefault(tokens_b, {})
                        for bench, shot_data in scores.items():
                            bucket.setdefault(bench, {}).update(shot_data)
                            for metric_data in shot_data.values():
                                discovered.setdefault(bench, set()).update(metric_data.keys())
                                for entry in metric_data.values():
                                    discovered_forms.setdefault(bench, set()).update(
                                        entry.get("by_form", ())
                                    )
                                    discovered_decodings.setdefault(bench, set()).update(
                                        entry.get("by_decoding", ())
                                    )

            models_out[base_model] = {
                "display_name": display_name,
                "color": color,
                "progress": progress,
            }

        # Resolve "main" checkpoint to the largest numeric token value seen.
        max_tokens = 0
        for md in models_out.values():
            for tk in md["progress"]:
                if isinstance(tk, (int, float)):
                    max_tokens = max(max_tokens, tk)
        for md in models_out.values():
            if "main" in md["progress"] and max_tokens > 0:
                md["progress"][max_tokens] = md["progress"].pop("main")

        # Build per-language metrics_setup
        metrics_setup_out = {}
        for task, config in task_configs.items():
            disc = discovered.get(task, set())
            if not disc:
                continue
            main_metric = config["main_metric"]
            max_perf = 100.0 if config.get("metric_scale") == "percent" else 1.0
            base_others = sorted(disc - {main_metric})
            available = (
                ([main_metric] if main_metric in disc else []) + base_others
            )
            forms = discovered_forms.get(task, set())
            decodings = discovered_decodings.get(task, set())
            metrics_setup_out[task] = {
                "pretty_name": config["pretty_name"],
                "main_metric": main_metric,
                "random_baseline": config["random_baseline"],
                "max_performance": max_perf,
                "category": config.get("category", "uncategorized"),
                "evaluation_type": config.get("evaluation_type", "classification"),
                "metric_scale": config.get("metric_scale", "unit"),
                "available_metrics": available,
                **other_random_baselines(config, disc, task),
                **({"formulations": [f for f in MULTISYNT_FORMULATIONS if f in forms]}
                   if forms else {}),
                # The sampling run is the entry itself; the greedy run its
                # `by_decoding.greedy` sub-aggregate.
                **({"decodings": ["sampling"] + sorted(decodings)} if decodings else {}),
            }

        output["languages"][lang_name] = {
            "metrics_setup": metrics_setup_out,
            "models": models_out,
        }

    return output


# ─────────────────────────────────────────────────────────────
# OpenEuroLLM Prelude progression dashboard (NorEval 1.2)
# ─────────────────────────────────────────────────────────────

# Checkpoint dirs are named after the Hugging Face branches of
# openeurollm/prelude: `iter_0002400` on the main line, or `<run>_iter_<N>`
# for a side run (e.g. `anneal300b_iter_0955200`).
PRELUDE_CKPT_RE = re.compile(r"^(?:(?P<run>.+?)_)?iter_(?P<step>\d+)$")

# Tail of a NorEval-1.2 result key after the task name: nothing, `_p<N>`, or
# `_<formulation>_p<N>`.
NOREVAL12_VARIANT_SUFFIX = r"(?:_(%s))?(?:_p\d+)?" % "|".join(MULTISYNT_FORMULATIONS)


def noreval12_load_task_dir(task_dir):
    """Merge every results JSON under one task dir into a single
    {"results", "n-samples", "n-shot"} dict. A task's prompt variants may
    have been evaluated in separate lm-eval runs (one file each), so the
    files complement each other; on a duplicated key the newest file, by
    name, wins."""
    merged = {"results": {}, "n-samples": {}, "n-shot": {}}
    files = sorted(
        glob.glob(os.path.join(task_dir, "**", "results_*.json"), recursive=True),
        key=os.path.basename,
    )
    for path in files:
        try:
            with open(path) as f:
                data = json.load(f)
        except json.JSONDecodeError:
            print(f"  WARNING: corrupt JSON, skipping: {path}")
            continue
        for section in merged:
            merged[section].update(data.get(section) or {})
    return merged


def noreval12_extract_task(merged, benchmark, config):
    """Prompt-aggregated metrics of one NorEval-1.2 task, per shot setting.

    Regular tasks pool every `<task>[_<form>][_p<N>]` entry as prompt
    variants, labelled by formulation so reduce_prompt_variants() also builds
    the per-formulation `by_form` sub-aggregates. `aggregator: multiblimp`
    tasks are instead micro-averaged over their `<task>_<phenomenon>`
    entries, and each configured phenomenon subtask is additionally exposed
    as a `<metric>: <pretty>` metric for the accuracy families.
    Returns {shot: {metric: entry}}.
    """
    results = merged["results"]
    n_samples_dict = merged["n-samples"]
    n_shot = merged["n-shot"]
    bench_exclusions = EXCLUDED_METRICS | EXCLUDED_METRICS_PER_BENCHMARK.get(
        benchmark, set()
    )
    scale = config.get("metric_scale", "unit")
    by_shot = {}  # shot -> [(form_label, {metric: (value, se, n)}), ...]

    def shot_of(key):
        return str(n_shot.get(key, 5))

    if config.get("aggregator") == "multiblimp":
        sub_keys = sorted(k for k in results if k.startswith(f"{benchmark}_"))
        if not sub_keys:
            return {}
        agg = force_degenerate_pmi(micro_average_multiblimp(
            [(results[k], get_n_samples(n_samples_dict, k)) for k in sub_keys],
            bench_exclusions,
        ), config, shot_of(sub_keys[0]))
        if agg:
            by_shot.setdefault(shot_of(sub_keys[0]), []).append((None, agg))
        for code, subtask in (config.get("subtasks") or {}).items():
            key = f"{benchmark}_{code}"
            if key not in results:
                continue
            sub = extract_task_metrics(
                results[key], get_n_samples(n_samples_dict, key), bench_exclusions, scale
            )
            sub = force_degenerate_pmi({
                f"{m}: {subtask['pretty_name']}": t
                for m, t in sub.items() if m in MULTIBLIMP_AGG_METRICS
            }, config, shot_of(key))
            if sub:
                by_shot.setdefault(shot_of(key), []).append((None, sub))
    else:
        pattern = re.compile(re.escape(benchmark) + NOREVAL12_VARIANT_SUFFIX)
        for key in sorted(results):
            m = pattern.fullmatch(key)
            if not m:
                continue
            metrics = force_degenerate_pmi(extract_task_metrics(
                results[key], get_n_samples(n_samples_dict, key), bench_exclusions, scale
            ), config, shot_of(key))
            if metrics:
                by_shot.setdefault(shot_of(key), []).append((m.group(1), metrics))

    out = {}
    for shot, partition_results in by_shot.items():
        agg = reduce_prompt_variants(
            partition_results, scale, single_pick=single_prompt_index(benchmark)
        )
        if agg:
            out[shot] = agg
    return out


def build_noreval12_lang_lists(setup):
    """Language-membership lists for NorEval-1.2 task names, whose language
    codes are `_`-separated name parts: `translation_nob_nno` (both
    Norwegian varieties), `slide_nob_nno_swe_dan` (shared by all),
    `multiblimp_ltg_sme` (Northern Sámi). Same four lists the NorEval
    dashboards' language aggregates read (see selection.js)."""
    def parts(b):
        return set(b.split("_"))

    shared = sorted(b for b in setup if b.startswith("slide"))
    nob_nno = sorted(
        b for b in setup
        if b.startswith("translation_") and {"nob", "nno"} <= parts(b)
    )
    sme = sorted(b for b in setup if "sme" in parts(b))
    nno = sorted(
        b for b in setup
        if "nno" in parts(b) and b not in shared and b not in nob_nno and b not in sme
    )
    return nno, sme, nob_nno, shared


def noreval12_extract_task_dir(task_path, task, config):
    """{shot: {metric: entry}} of one task dir. The dir holds either the
    results files directly (prelude: one file per task, the shot recorded
    inside) or one `<N>-shot/` subdir per shot setting (the NorOLMo-style
    layout NorPrelude uses), in which case each subdir is extracted on its
    own — their files repeat the same result keys, so merging them would
    keep only one shot."""
    shot_dirs = [d for d in SHOT_DIRS.values() if (task_path / d).is_dir()]
    if not shot_dirs:
        return noreval12_extract_task(noreval12_load_task_dir(str(task_path)), task, config)
    per_shot = {}
    for d in shot_dirs:
        per_shot.update(
            noreval12_extract_task(noreval12_load_task_dir(str(task_path / d)), task, config)
        )
    return per_shot


def build_noreval12_progress_data(progress_dir, setup, parse_ckpt, run_names,
                                  tokens_per_step, reference_names=None):
    """Build a NorEval-1.2 training-progress data.json (prelude, norprelude)
    from `progress_dir/<ckpt>/<task>/...`. `parse_ckpt(dir_name)` returns
    (run, step) — run None for a main-line checkpoint, step None for a
    reference model evaluated once (norprelude) — or None to skip."""
    progress = {}
    runs = {}
    references = {}
    discovered = {}
    discovered_forms = {}
    shots = set()

    if progress_dir.is_dir():
        for ckpt_dir in sorted(os.listdir(progress_dir)):
            ckpt_path = progress_dir / ckpt_dir
            if not ckpt_path.is_dir() or ckpt_dir.startswith("."):
                continue
            parsed = parse_ckpt(ckpt_dir)
            if parsed is None:
                print(f"  WARNING: cannot parse checkpoint dir '{ckpt_dir}', skipping")
                continue
            run, step = parsed
            if step is None:
                print(f"  Reference model: {run}")
            else:
                print(f"  {'Checkpoint' if run is None else 'Run ' + run}: iteration {step}")
            scores = {}
            for task in sorted(os.listdir(ckpt_path)):
                task_path = ckpt_path / task
                if not task_path.is_dir() or task.startswith("."):
                    continue
                config = setup.get(task)
                if config is None:
                    print(f"  WARNING: no config for task '{task}', skipping")
                    continue
                per_shot = noreval12_extract_task_dir(task_path, task, config)
                if not per_shot:
                    continue
                scores[task] = per_shot
                for shot, agg in per_shot.items():
                    shots.add(shot)
                    discovered.setdefault(task, set()).update(agg.keys())
                    for entry in agg.values():
                        discovered_forms.setdefault(task, set()).update(
                            entry.get("by_form", ())
                        )
            if scores:
                if step is None:
                    references[run] = scores
                elif run is None:
                    progress[step] = scores
                else:
                    runs.setdefault(run, {})[step] = scores

    # Only tasks with results make it into the dashboard.
    present = {b: cfg for b, cfg in setup.items() if b in discovered}
    metrics_info = build_noreval_metrics_info(present, discovered)
    for task, forms in discovered_forms.items():
        if forms:
            metrics_info[task]["formulations"] = [
                f for f in MULTISYNT_FORMULATIONS if f in forms
            ]
    nno, sme, nob_nno, shared = build_noreval12_lang_lists(present)

    return {
        "metrics_setup": metrics_info,
        "nno_benchmarks": nno,
        "sme_benchmarks": sme,
        "nob_nno_translation_benchmarks": nob_nno,
        "shared_language_benchmarks": shared,
        "shots": sorted(shots, key=int),
        "tokens_per_step": tokens_per_step,
        "progress": progress,
        "runs": runs,
        "run_display_names": {
            r: run_names.get(r, r.replace("_", " ")) for r in runs
        },
        # Reference models (same per-task layout as one checkpoint's scores).
        **({
            "references": references,
            "reference_display_names": {
                r: (reference_names or {}).get(r, r) for r in references
            },
        } if references else {}),
    }


def build_prelude_data(setup):
    """Walk data/prelude/progress/ (checkpoint dirs `[<run>_]iter_<N>`) and
    build the prelude data.json."""
    def parse(name):
        m = PRELUDE_CKPT_RE.match(name)
        return (m.group("run"), int(m.group("step"))) if m else None

    return build_noreval12_progress_data(
        PRELUDE_PROGRESS, setup, parse, PRELUDE_RUN_NAME_MAP, PRELUDE_TOKENS_PER_STEP
    )


# `<run>_i<N>`, or `<run>-step_<N>` (Prelude's own anneal).
NORPRELUDE_CKPT_RE = re.compile(r"^(?P<run>.+?)(?:_i|-step_)(?P<step>\d+)$")


def norprelude_run_family(run):
    """(family, window) of a NorPrelude run id: `norA_wsm20_minus-sqrt` →
    ("norA_minus-sqrt", "20"); a run without a WSM window → (run, None)."""
    m = NORPRELUDE_WINDOW_RE.match(run)
    if not m:
        return run, None
    return m.group("prefix") + m.group("suffix"), m.group("window")


def build_norprelude_data(setup):
    """Walk data/norprelude/progress/ (checkpoint dirs `<run>_i<N>`; the
    main-family run of the default WSM window is the main line, see
    NORPRELUDE_MAIN_FAMILY, kept in the data though not drawn) and build
    the norprelude data.json."""
    def parse(name):
        if name in NORPRELUDE_CHECKPOINT_ALIASES:
            return NORPRELUDE_CHECKPOINT_ALIASES[name]
        m = NORPRELUDE_CKPT_RE.match(name)
        if not m:
            return name, None   # no iteration: a reference model
        run = m.group("run")
        family, window = norprelude_run_family(run)
        is_main = family == NORPRELUDE_MAIN_FAMILY and window == NORPRELUDE_DEFAULT_WINDOW
        return (None if is_main else run), int(m.group("step"))

    data = build_noreval12_progress_data(
        NORPRELUDE_PROGRESS, setup, parse, {}, PRELUDE_TOKENS_PER_STEP,
        reference_names=NORPRELUDE_REFERENCE_NAME_MAP,
    )
    families = {r: norprelude_run_family(r) for r in data["runs"]}
    for r, (f, _) in list(families.items()):
        if f in NORPRELUDE_EXCLUDED_RUNS:
            del data["runs"][r], families[r]
    data["main_display_name"] = NORPRELUDE_MAIN_DISPLAY_NAME
    data["anneal_start_step"] = NORPRELUDE_ANNEAL_START_STEP
    data["run_display_names"] = {
        r: NORPRELUDE_RUN_NAME_MAP.get(f, f.replace("_", " ")) for r, (f, _) in families.items()
    }
    data["run_colors"] = {r: NORPRELUDE_RUN_COLOR_MAP.get(f, "") for r, (f, _) in families.items()}
    order = list(NORPRELUDE_RUN_NAME_MAP)
    data["run_order"] = sorted(
        data["runs"],
        key=lambda r: (order.index(families[r][0]) if families[r][0] in order else len(order), r),
    )
    data["run_parents"] = {
        r: NORPRELUDE_RUN_PARENTS[f] for r, (f, _) in families.items()
        if NORPRELUDE_RUN_PARENTS.get(f) in data["runs"]
    }
    data["context_runs"] = sorted(
        r for r, (f, _) in families.items() if f in NORPRELUDE_CONTEXT_RUNS
    )
    # WSM windows, shortest first (the order of the selector's buttons; the
    # default window need not come first). The default window's main line
    # is `progress`; another window's is the run named in `window_main_runs`.
    # `run_windows` lists the window of every windowed run.
    windows = {NORPRELUDE_DEFAULT_WINDOW} | {w for _, w in families.values() if w}
    data["windows"] = sorted(windows, key=int)
    data["default_window"] = NORPRELUDE_DEFAULT_WINDOW
    data["window_display_names"] = {
        w: NORPRELUDE_WINDOW_DISPLAY_NAME.format(w) for w in data["windows"]
    }
    data["run_windows"] = {r: w for r, (_, w) in families.items() if w}
    data["window_main_runs"] = {
        w: r for r, (f, w) in families.items() if f == NORPRELUDE_MAIN_FAMILY and w
    }
    data["reference_colors"] = {
        r: NORPRELUDE_REFERENCE_COLOR_MAP.get(r, "") for r in data.get("references", {})
    }
    return data

# ─────────────────────────────────────────────────────────────
# Driver
# ─────────────────────────────────────────────────────────────


def write_data(out_path, data):
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with open(out_path, "w") as f:
        json.dump(data, f, ensure_ascii=False)
    size_kb = os.path.getsize(out_path) / 1024
    print(f"  → wrote {out_path.relative_to(BASE_DIR)} ({size_kb:.1f} KB)")


# Fields of a stored score entry the comparison pages never read: their
# prompt aggregations are max / mean / median / min only (no "first", no
# "stdev" = prompt_sd), and nothing shows the best prompt's index. Dropped
# from the per-model results files (a third of their size); a comparison
# page that offers one of these must stop dropping it here.
COMPARISON_UNUSED_FIELDS = ("first", "first_ci_lo", "first_ci_hi",
                            "max_prompt_idx", "prompt_sd", "prompt_mad")


def trim_comparison_results(results):
    """One model's {bench: {shot: {metric: entry}}} without the entry fields
    in COMPARISON_UNUSED_FIELDS."""
    return {
        bench: {
            shot: {
                metric: ({k: v for k, v in entry.items() if k not in COMPARISON_UNUSED_FIELDS}
                         if isinstance(entry, dict) else entry)
                for metric, entry in metrics.items()
            }
            for shot, metrics in shots.items()
        }
        for bench, shots in results.items()
    }


def write_comparison_data(out_path, data):
    """Write a comparison dashboard with its results split per model, so the
    page loads only the models a view shows (docs/shared/comparison.js
    ensureModelsLoaded): data.json keeps everything but `models`, plus
    `model_ids` (all models, in data order) and `results_version` (a hash
    of all results, which the page appends to the results URLs so a
    browser never mixes files of two builds); each model's results go to
    models/<model id>.json, minus
    the fields the page never reads (COMPARISON_UNUSED_FIELDS). Files of
    models that no longer exist are removed."""
    models = data["models"]
    models_dir = out_path.parent / "models"
    models_dir.mkdir(parents=True, exist_ok=True)
    blobs = {m: json.dumps(trim_comparison_results(r), ensure_ascii=False, separators=(",", ":"))
             for m, r in models.items()}
    for old in models_dir.glob("*.json"):
        if old.stem not in blobs:
            old.unlink()
    digest = hashlib.sha1()
    for m, blob in blobs.items():
        with open(models_dir / f"{m}.json", "w") as f:
            f.write(blob)
        digest.update(f"{m}\t{blob}\n".encode())
    core = {k: v for k, v in data.items() if k != "models"}
    core["model_ids"] = list(models)
    core["results_version"] = digest.hexdigest()[:12]
    write_data(out_path, core)
    total_kb = sum(len(b.encode()) for b in blobs.values()) / 1024
    print(f"  → wrote {len(blobs)} files to {models_dir.relative_to(BASE_DIR)}/ ({total_kb:.1f} KB)")


def _most_common(items):
    """The most common of JSON-able `items` (the first of a tie), or None."""
    counts = Counter(json.dumps(x, sort_keys=True, ensure_ascii=False) for x in items)
    return json.loads(counts.most_common(1)[0][0]) if counts else None


def write_task_details(page_dir, data, details, best_scores=False):
    """Write what a comparison page's model details show beyond the chart's
    data, into <page>/details/, and set data["details_version"] (a hash of
    these files, which the page appends to their URLs):

      tasks/<task>.json — the task view (docs/shared/task-detail.js): the
        task's setup ("about", "examples"), its prompts as shown ("prompts":
        the display config most models logged for each prompt index), its
        subtasks ("parts": the metrics_setup codes), and per shot every
        model's main-metric score and plain 95% CI with each prompt and in
        each subtask, and the best prompt's CI (as the chart's max). The
        models ("models") in data order; per shot, a row per model (null
        without results).
      best.json (`best_scores`, for a page whose results are split per
        model) — every model's best-prompt main-metric score per task and
        shot: the model details compare all models without loading each
        one's results.

    `details` is build_comparison_data's per-prompt detail. Files of tasks
    that no longer exist are removed."""
    out_dir = page_dir / "details"
    tasks_dir = out_dir / "tasks"
    tasks_dir.mkdir(parents=True, exist_ok=True)
    models = list(data["models"])
    blobs = {}
    for bench, info in data["metrics_setup"].items():
        main = info["main_metric"]
        per_model = {m: details.get(m, {}).get(bench, {}) for m in models}
        present = [m for m in models if per_model[m]]
        if not present:
            continue
        runs = [run for m in present for run in per_model[m].values()]
        indices = sorted({i for run in runs for i in run["prompts"]} | {i for run in runs for i in run["configs"]})
        prompts = [_most_common(run["configs"][i] for run in runs if i in run["configs"]) or {"text": ""}
                   for i in indices]
        parts = list(info.get("subtasks") or {})
        shots = {}
        for shot in SHOT_SETTINGS:
            rows = [per_model[m].get(shot) for m in present]
            if not any(rows):
                continue
            entries = [data["models"][m].get(bench, {}).get(shot, {}).get(main) for m in present]
            for m, row, entry in zip(present, rows, entries):
                # The prompts' best is the score the chart shows as "max".
                if row and row["prompts"] and isinstance(entry, dict):
                    best = max(v for v, _, _ in row["prompts"].values())
                    if abs(best - entry["max"]) > 1e-9:
                        print(f"  WARNING: {m} {bench} {shot}-shot: best prompt {best} ≠ max {entry['max']}")
            block = {
                "prompts": [[row["prompts"][i][0] if i in row["prompts"] else None for i in indices]
                            if row else None for row in rows],
                "prompt_ci": [[list(row["prompts"][i][1:]) if i in row["prompts"] else None for i in indices]
                              if row else None for row in rows],
                "best_ci": [[entry["max_ci_lo"], entry["max_ci_hi"]]
                            if isinstance(entry, dict) and "max_ci_lo" in entry else None
                            for entry in entries],
            }
            if parts:
                block["parts"] = [[row["parts"][c][0] if c in row["parts"] else None for c in parts]
                                  if row else None for row in rows]
                block["part_ci"] = [[list(row["parts"][c][1:]) if c in row["parts"] else None for c in parts]
                                    if row else None for row in rows]
            shots[shot] = block
        task = {
            "task": bench,
            "about": _most_common(run["about"] for run in runs if run.get("about")) or {},
            "examples": _most_common(run["examples"] for run in runs if run.get("examples")),
            "prompts": prompts,
        }
        if parts:
            task["parts"] = parts
        task["models"] = present
        task["shots"] = shots
        blobs[f"tasks/{bench}.json"] = json.dumps(task, ensure_ascii=False, separators=(",", ":"))
    if best_scores:
        tasks = list(data["metrics_setup"])
        best = {
            "tasks": tasks,
            "models": models,
            "shots": {
                shot: [[(data["models"][m].get(t, {}).get(shot, {}).get(data["metrics_setup"][t]["main_metric"]) or {}).get("max")
                        for t in tasks] for m in models]
                for shot in SHOT_SETTINGS
            },
        }
        blobs["best.json"] = json.dumps(best, ensure_ascii=False, separators=(",", ":"))
    for old in tasks_dir.glob("*.json"):
        if f"tasks/{old.name}" not in blobs:
            old.unlink()
    if not best_scores and (out_dir / "best.json").exists():
        (out_dir / "best.json").unlink()
    digest = hashlib.sha1()
    for name, blob in blobs.items():
        with open(out_dir / name, "w") as f:
            f.write(blob)
        digest.update(f"{name}\t{blob}\n".encode())
    data["details_version"] = digest.hexdigest()[:12]
    total_kb = sum(len(b.encode()) for b in blobs.values()) / 1024
    print(f"  → wrote {len(blobs)} files to {out_dir.relative_to(BASE_DIR)}/ ({total_kb:.1f} KB)")


# ─────────────────────────────────────────────────────────────
# NorEval Instruct comparison dashboard (LLM-judged)
# ─────────────────────────────────────────────────────────────
# Generative NorEval v1.3 for instruction-tuned models: every task is a set
# of draws (an item and a prompt variant, the same for every model), each
# answered once (chat template, no system prompt, temperature 1) and graded
# 0–5 by an LLM judge. A task's score is the mean grade over its draws, in
# the grades' own points (0–5), so its prompt variants are averaged over,
# not aggregated: one metric ("judge", shown as it is: metric_scale "raw"),
# one setting ("0"-shot), the comparison pages' "mean". The input is
# data/instruct/ (import_instruct_results.py); the page is docs/instruct/.
#
# A task's draws cover its dataset's items evenly (each item as often as
# 1,000 draws allow, or 1,000 different items of a larger one), so its
# score is close to the whole dataset's mean grade. Its 95% interval counts
# the items as a sample of the task's (the draws' errors clustered by
# item): a small dataset leaves its task uncertain however often its items
# are drawn. (The export's `se` counts the items as fixed; its
# `se_if_items_were_a_sample` is this one.)
#
# The export states its statistics on its own `score` scale, points / 5
# (0–1). The page does not: a task's mean grade and its standard error are
# computed from its draws' points (and must equal the export's, in points);
# only the export's random baselines are given in points (× INSTRUCT_TOP).

# The run's category names → the comparison pages' (CATEGORY_ORDER in core.js).
INSTRUCT_CATEGORIES = {
    "linguistic_knowledge": "linguistic knowledge",
    "language_understanding": "language understanding",
    "world_knowledge_and_reasoning": "world knowledge & reasoning",
    "generation_and_summarization": "generation & summarization",
    "machine_translation": "translation",
}
INSTRUCT_METRIC = "judge"
INSTRUCT_SHOT = "0"
INSTRUCT_TOP = 5   # the judge's top grade: points run from 0 to 5
# The judges' names as the page shows them (by the run's name for them).
INSTRUCT_JUDGE_NAMES = {"deepseek-v4-flash-0731": "DeepSeek V4 Flash"}
# A task's prompt variants, in this order: <task>_p<N> (open-ended), and for
# a multiple-choice task <task>_hybrid_p<N> (options without letters) and
# <task>_mcf_p<N> (options with letters, answered by a letter).
INSTRUCT_FORMULATIONS = ("gen", "hybrid", "mcf")


def read_json(path):
    with open(path) as f:
        return json.load(f)


def instruct_variant(task, variant):
    """(formulation, prompt number from 1) of one of `task`'s prompt
    variants; (gen, None) for a task with one prompt of its own."""
    m = re.fullmatch(r"(?:(hybrid|mcf)_)?p(\d+)", variant[len(task):].lstrip("_"))
    if not m:
        return "gen", None
    return m.group(1) or "gen", int(m.group(2)) + 1


def instruct_grade_stats(grades, items):
    """The mean of a task's grades (`grades`: the draws' points, a digit
    each, "-" for a draw without a grade) and its standard error with the
    draws clustered by item
    (`items`: each draw's item; CR1: the sum over items of the squared sum
    of their draws' deviations, × G / (G − 1), over the draws' count
    squared); None if none of them has a grade."""
    kept = [(int(g), item) for g, item in zip(grades, items) if g != "-"]
    if not kept:
        return None
    n = len(kept)
    mean = sum(p for p, _ in kept) / n
    by_item = {}
    for p, item in kept:
        by_item[item] = by_item.get(item, 0.0) + p - mean
    g = len(by_item)
    se = math.sqrt(g / (g - 1) * sum(v * v for v in by_item.values())) / n if g > 1 else 0.0
    return mean, se


def instruct_checked_stats(grades, items, stats, label):
    """instruct_grade_stats, checked against the export's statistics of the
    same draws (`stats`: its "score" and "se_if_items_were_a_sample", on its
    points / 5 scale): a build of other numbers than the run's stops."""
    out = instruct_grade_stats(grades, items)
    if out is None or not stats or stats.get("score") is None:
        return out
    for value, key in zip(out, ("score", "se_if_items_were_a_sample")):
        if stats.get(key) is not None and abs(value - INSTRUCT_TOP * stats[key]) > 1e-9:
            raise SystemExit(f"{label}: {value} from the draws' grades is not the export's {key} "
                             f"{stats[key]} × {INSTRUCT_TOP}")
    return out


def instruct_reference(text):
    """A reference as the judge saw it (`reference_text`), in parts the task
    view lays out: {"texts": [...]} for reference texts (<reference>
    blocks), else {"sections": [{"label", "text"} or {"label", "items"}]}
    ("Correct option: B (Hval)", "True answers:" and a list of them, …)."""
    texts = re.findall(r"<reference(?: \d+)?>\n(.*?)\n</reference(?: \d+)?>", text, re.S)
    if texts:
        return {"texts": texts}
    sections = []
    for line in text.split("\n"):
        head = re.fullmatch(r"([^:\n-][^:\n]*):(?: (.*))?", line)
        if line.startswith("- ") and sections and "items" in sections[-1]:
            sections[-1]["items"].append(line[2:])
        elif head and head.group(2) is None:
            sections.append({"label": head.group(1), "items": []})
        elif head:
            sections.append({"label": head.group(1), "text": head.group(2)})
        elif sections and "text" in sections[-1]:
            sections[-1]["text"] += "\n" + line
        elif sections and sections[-1]["items"]:
            sections[-1]["items"][-1] += "\n" + line
        else:
            return {"texts": [text]}
    return {"sections": sections}


def build_instruct_data():
    """The /instruct page's data.json, in the comparison pages' format, and
    what its details read (returned beside it, for write_instruct_details):
    None if there is no run (data/instruct/run.json)."""
    if not (INSTRUCT_DATA / "run.json").exists():
        return None
    run = read_json(INSTRUCT_DATA / "run.json")
    task_cfg = load_yaml(INSTRUCT_TASKS_YAML) or {}
    model_cfg = load_yaml(INSTRUCT_MODELS_YAML) or {}
    results = {p.stem: read_json(p) for p in sorted((INSTRUCT_DATA / "results").glob("*.json"))}
    # The models in the YAML's order, then any others.
    order = [m for m in model_cfg if m in results] + sorted(m for m in results if m not in model_cfg)
    results = {m: results[m] for m in order}

    def family(task):
        """The run's kind of task ("choice", "translation", …)."""
        return next((doc["results"]["tasks"][task].get("family") for doc in results.values()
                     if task in doc["results"]["tasks"]), None)

    metrics_setup = {}
    for task, info in run["run"]["tasks"].items():
        cfg = task_cfg.get(task)
        if cfg is None:
            print(f"  WARNING: {task} has no entry in {INSTRUCT_TASKS_YAML.name}")
            cfg = {}
        metrics_setup[task] = {
            "pretty_name": cfg.get("pretty_name", task),
            "description": cfg.get("description", ""),
            "main_metric": INSTRUCT_METRIC,
            # (The mean grade of random guessing; the page has no use for it.)
            "random_baseline": round(INSTRUCT_TOP * info.get("random_baseline", 0.0), 6),
            "max_performance": INSTRUCT_TOP,
            "category": INSTRUCT_CATEGORIES.get(info["category"], info["category"].replace("_", " ")),
            # Every answer is generated and judged; the page's task types
            # are the base page's: multiple choice (classification) or not.
            "evaluation_type": "classification" if family(task) == "choice" else "generation",
            "metric_scale": "raw",
            "url": cfg.get("url", ""),
            "available_metrics": [INSTRUCT_METRIC],
        }
    tasks = list(metrics_setup)

    meta = load_models_yaml(INSTRUCT_MODELS_YAML)
    for m, doc in results.items():
        model = doc["model"]
        if m not in model_cfg:
            print(f"  WARNING: {m} has no entry in {INSTRUCT_MODELS_YAML.name}: shown as \"{m}\"")
            size = re.search(r"(\d+(?:\.\d+)?)b(?![a-z])", m.lower())
            meta["model_display_names"][m] = m
            meta["model_categories"][m] = "multilingual"
            meta["model_organizations"][m] = (model.get("repo") or "").split("/")[0]
            meta["model_parameters"][m] = float(size.group(1)) if size else 0
            meta["model_fully_open"][m] = False
            meta["default_models"].append(m)
        info = meta["model_info"].setdefault(m, {"description": "", "huggingface_url": "", "license": ""})
        if not info.get("huggingface_url") and model.get("repo"):
            info["huggingface_url"] = "https://huggingface.co/" + model["repo"]
        info["max_tokens"] = model.get("max_tokens")
        # Every name says the model's size (its total parameters: 31B,
        # 26B-A4B, 8B-E4B, 270M), and a run with thinking turned on says so.
        name = meta["model_display_names"][m]
        if not re.search(r"\d(?:\.\d+)?[BM]\b", name):
            print(f"  WARNING: {m}'s name \"{name}\" has no parameter count")
        if m.endswith("-think") and not name.endswith(" Thinking"):
            print(f"  WARNING: {m} reasons before it answers: its name \"{name}\" should end in \" Thinking\"")

    # Each task's mean grade and its 95% interval, from its draws' grades
    # (the draws clustered by item).
    plans = read_json(INSTRUCT_DATA / "draws.json")
    models = {}
    for m, doc in results.items():
        scores = {}
        for task in tasks:
            r = doc["results"]["tasks"].get(task)
            stats = instruct_checked_stats(doc.get("points", {}).get(task, ""), plans[task]["doc_index"],
                                           r, f"{m} on {task}")
            if stats is None:
                continue
            s, se = stats
            scores[task] = {INSTRUCT_SHOT: {INSTRUCT_METRIC: {
                "mean": round(s, 6),
                "mean_ci_lo": round(max(0.0, s - Z_HI * se), 6),
                "mean_ci_hi": round(min(INSTRUCT_TOP, s + Z_HI * se), 6),
            }}}
        models[m] = scores

    nob_nno = sorted(t for t in tasks if re.fullmatch(r"translation_(nob_nno|nno_nob)", t))
    shared = sorted(t for t in tasks if t.startswith("slide"))
    nno = sorted(t for t in tasks if "_nno" in t and t not in nob_nno and t not in shared)
    sme = sorted(t for t in tasks if "_sme" in t)
    judge = run["judge"]
    data = {
        "metrics_setup": metrics_setup,
        "nno_benchmarks": nno,
        "sme_benchmarks": sme,
        "nob_nno_translation_benchmarks": nob_nno,
        "shared_language_benchmarks": shared,
        **meta,
        "models": models,
        "instruct": {
            "judge": {"name": judge.get("name", ""), "repo": judge.get("repo", ""),
                      "display_name": INSTRUCT_JUDGE_NAMES.get(judge.get("name", ""), judge.get("name", ""))},
            "rubric": run["run"].get("rubric", ""),
            # What the judge is given: its instructions and examples, the
            # case (prompt, reference, response) and the output format.
            "judge_prompt": {k: run["judge_prompt"].get(k, "") for k in ("prefix", "case", "output_format")},
            "draws": run["run"].get("n"),
            "noreval": (run["run"].get("noreval") or {}).get("version", ""),
            "skipped": run["run"].get("skipped", {}),
        },
    }
    return data, {"run": run, "results": results}


def write_instruct_details(page_dir, data, source):
    """Write what the /instruct page's model details show beyond data.json,
    into <page>/details/, and set data["details_version"] (a hash of these
    files, which the page appends to their URLs) and data["instruct"]
    ["examples"]:

      tasks/<task>.json — the task view: the task's draws ("draws", of
        "items" items) and prompt variants ("variants": formulation and
        number), every model's ("models", in data order) mean grade and
        its standard error (clustered by item), in points ("score"), and
        the judge's grades counted 0–5 ("points"); and the examples (the first draws: prompt, reference, item, variant) with
        every model's grade of each ("example_points").
      responses/<model>/<task>.json — the model's responses to the
        examples (answer, reasoning, length and how it ended) and their
        judgments: data/instruct/responses/ as it is (one copy in git).

    Files of tasks and models that no longer exist are removed."""
    out_dir = page_dir / "details"
    run, results = source["run"], source["results"]
    plans = read_json(INSTRUCT_DATA / "draws.json")
    models = list(data["models"])
    blobs = {}
    shown = None
    for task in data["metrics_setup"]:
        info = run["run"]["tasks"][task]
        variants = sorted(info["variants"], key=lambda v: (
            INSTRUCT_FORMULATIONS.index(instruct_variant(task, v)[0]), instruct_variant(task, v)[1] or 0))
        stats = [results[m]["results"]["tasks"].get(task) for m in models]
        ex_path = INSTRUCT_DATA / "examples" / f"{task}.json"
        examples = read_json(ex_path)["examples"] if ex_path.exists() else []
        # Each model's responses to them: the page reads the file as it is.
        texts, answered = {}, {}
        for m in models:
            path = INSTRUCT_DATA / "responses" / m / f"{task}.json"
            if path.exists():
                texts[m] = path.read_text()
                answered[m] = json.loads(texts[m])["examples"]
            else:
                print(f"  WARNING: {m} has no responses to {task}")
                answered[m] = []
        n_shown = min([len(examples)] + [len(a) for a in answered.values() if a])
        for m, a in answered.items():
            if a and [r["draw"] for r in a[:n_shown]] != [e["draw"] for e in examples[:n_shown]]:
                raise SystemExit(f"{m}'s responses to {task} are to other draws than data/instruct/examples/{task}.json")
        shown = n_shown if shown is None else min(shown, n_shown)
        examples = examples[:n_shown]

        grades = [results[m].get("points", {}).get(task, "") for m in models]

        def pair(j, r):
            """Model j's [mean grade, standard error] (clustered by item), or None."""
            stats = instruct_checked_stats(grades[j], plans[task]["doc_index"], r, f"{models[j]} on {task}")
            return None if stats is None else [round(stats[0], 6), round(stats[1], 6)]

        doc = {
            "task": task,
            "items": info.get("n_docs"),
            "draws": run["run"].get("n"),
            "variants": [{"form": instruct_variant(task, v)[0], "prompt": instruct_variant(task, v)[1]} for v in variants],
            "models": models,
            "score": [pair(j, r) for j, r in enumerate(stats)],
            "points": [[g.count(str(k)) for k in range(INSTRUCT_TOP + 1)] if g else None for g in grades],
        }
        doc["examples"] = [{
            "draw": e["draw"], "item": e["doc_index"], "variant": variants.index(e["prompt_variant"]),
            "prompt": e["prompt"], "reference": instruct_reference(e["reference_text"]),
        } for e in examples]
        doc["example_points"] = [[r["judge_points"] for r in answered[m][:n_shown]] if answered[m] else None
                                 for m in models]
        blobs[f"tasks/{task}.json"] = json.dumps(doc, ensure_ascii=False, separators=(",", ":"))
        for m, text in texts.items():
            blobs[f"responses/{m}/{task}.json"] = text

    (out_dir / "tasks").mkdir(parents=True, exist_ok=True)
    for old in out_dir.rglob("*.json"):
        if old.relative_to(out_dir).as_posix() not in blobs:
            old.unlink()
    for d in sorted((p for p in out_dir.rglob("*") if p.is_dir()), reverse=True):
        if not any(d.iterdir()):
            d.rmdir()
    digest = hashlib.sha1()
    for name, blob in blobs.items():
        path = out_dir / name
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(path, "w") as f:
            f.write(blob)
        digest.update(f"{name}\t{blob}\n".encode())
    data["details_version"] = digest.hexdigest()[:12]
    data["instruct"]["examples"] = shown or 0
    total_kb = sum(len(b.encode()) for b in blobs.values()) / 1024
    print(f"  → wrote {len(blobs)} files to {out_dir.relative_to(BASE_DIR)}/ ({total_kb:.1f} KB)")


def main():
    metrics_setup = load_yaml(METRICS_SETUP_YAML)

    print("\n=== Building docs/noreval/data.json (base models) ===")
    details = {}
    noreval = build_comparison_data(
        NOREVAL_RESULTS, MODELS_SETUP_YAML, metrics_setup, details
    )
    write_task_details(NOREVAL_OUT.parent, noreval, details, best_scores=True)
    write_comparison_data(NOREVAL_OUT, noreval)
    print(f"  Models: {len(noreval['models'])}")

    print("\n=== Building docs/noreval-gen/data.json (instruct models) ===")
    details = {}
    noreval_gen = build_comparison_data(
        NOREVAL_GEN_RESULTS, NOREVAL_GEN_MODELS_YAML, metrics_setup, details
    )
    write_task_details(NOREVAL_GEN_OUT.parent, noreval_gen, details)
    write_data(NOREVAL_GEN_OUT, noreval_gen)
    print(f"  Models: {len(noreval_gen['models'])}")

    print("\n=== Building docs/instruct/data.json (NorEval Instruct, LLM-judged) ===")
    built = build_instruct_data()
    if built is None:
        print(f"  No run in {INSTRUCT_DATA.relative_to(BASE_DIR)}/ (import_instruct_results.py): skipped")
    else:
        instruct, source = built
        write_instruct_details(INSTRUCT_OUT.parent, instruct, source)
        write_data(INSTRUCT_OUT, instruct)
        print(f"  Models: {len(instruct['models'])}, tasks: {len(instruct['metrics_setup'])}")

    print("\n=== Building docs/norolmo/data.json (NorOLMo progression) ===")
    norolmo = build_norolmo_data(metrics_setup)
    write_data(NOROLMO_OUT, norolmo)
    print(f"  Checkpoints: {len(norolmo['progress'])}")
    print(f"  Ablations: {list(norolmo['ablations'].keys())}")

    print("\n=== Building docs/multisynt/data.json (multilingual progression) ===")
    multisynt = build_multisynt_data()
    write_data(MULTISYNT_OUT, multisynt)
    for lang, ld in multisynt["languages"].items():
        print(f"  {lang}: {len(ld['models'])} models, {len(ld['metrics_setup'])} tasks")

    print("\n=== Building docs/prelude/data.json (OpenEuroLLM Prelude, NorEval 1.2) ===")
    prelude = build_prelude_data(load_yaml(NOREVAL12_SETUP_YAML))
    write_data(PRELUDE_OUT, prelude)
    print(f"  Checkpoints: {len(prelude['progress'])}, tasks: {len(prelude['metrics_setup'])}")
    if prelude["runs"]:
        print(f"  Side runs: {list(prelude['runs'])}")

    print("\n=== Building docs/norprelude/data.json (NorPrelude anneals, NorEval 1.2) ===")
    norprelude = build_norprelude_data(load_yaml(NOREVAL12_SETUP_YAML))
    write_data(NORPRELUDE_OUT, norprelude)
    print(f"  Checkpoints: {len(norprelude['progress'])}, tasks: {len(norprelude['metrics_setup'])}")
    if norprelude["runs"]:
        print(f"  Anneal runs: {list(norprelude['runs'])}")

    print("\nDone.")


if __name__ == "__main__":
    main()
