#!/usr/bin/env node
// Reproducible, explicitly synthetic evaluation harness for the paper's
// scheduler figures 8-12. This is a model/pipeline check, NOT measured GPU
// performance: Table IV's throughput indices are TBD and must be calibrated
// on real hardware before any output can be presented as empirical results.
//
// Usage:
//   node backend/scripts/paper_scheduler_experiment.js [--reps=30] [--seed=2026]
//       [--out=research/simulation/raw]
//   --quick uses 2 replications and 4 nodes per scale point for smoke checks.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

const SECONDS_PER_HOUR = 3600;
const WARMUP_HOURS = 24;
const EVALUATION_HOURS = 7 * 24;
const STRATEGIES = ['First Available', 'Cheapest', 'Fastest', 'Perf/Price', 'Random', 'Proposed'];
const CLASSES = [
  { name: 'light_inference', vram: [2, 6], work: [0.1, 0.5] },
  { name: 'cnn_training', vram: [6, 12], work: [1, 4] },
  { name: 'large_model_training', vram: [20, 48], work: [4, 12] },
  { name: 'image_processing', vram: [4, 8], work: [0.5, 2] },
  { name: 'data_preprocessing', vram: [2, 4], work: [0.25, 1] },
];
const GPU_VRAM_GB = [8, 10, 12, 16, 24, 48];
const PROFILE_WEIGHTS = [
  [0.20, 0.40, 0.10, 0.20, 0.10], // cost-sensitive
  [0.40, 0.15, 0.15, 0.20, 0.10], // performance-sensitive
  [0.20, 0.20, 0.15, 0.35, 0.10], // reliability-sensitive
  [0.25, 0.25, 0.15, 0.25, 0.10], // balanced
];

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function uniform(rand, [lo, hi]) { return lo + rand() * (hi - lo); }
function choose(rand, values) { return values[Math.floor(rand() * values.length)]; }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

function parseArgs(argv) {
  const args = { reps: 30, seed: 2026, out: 'research/simulation/raw', quick: false };
  for (const a of argv) {
    if (a === '--quick') args.quick = true;
    else if (/^--reps=\d+$/.test(a)) args.reps = Number(a.slice(7));
    else if (/^--seed=\d+$/.test(a)) args.seed = Number(a.slice(7));
    else if (a.startsWith('--out=')) args.out = a.slice(6);
  }
  if (args.quick) args.reps = 2;
  if (args.reps < 1) throw new Error('--reps must be positive');
  return args;
}

function gammaSample(rand, k) {
  const gaussian = () => {
    const u = Math.max(rand(), 1e-12), v = rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
  const d = k - 1 / 3, c = 1 / Math.sqrt(9 * d);
  for (;;) {
    const x = gaussian(), v0 = 1 + c * x;
    if (v0 <= 0) continue;
    const v = v0 ** 3, u = rand();
    if (u < 1 - 0.0331 * x ** 4 || Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}

function betaSample(rand, a, b) {
  const x = gammaSample(rand, a), y = gammaSample(rand, b);
  return x / (x + y);
}

function makeNodes(count, rand) {
  return Array.from({ length: count }, (_, id) => {
    const trueReliability = rand() < 0.15 ? betaSample(rand, 2, 2) : betaSample(rand, 20, 1);
    const historyCount = rand() < 0.4 ? 0 : 1 + Math.floor(rand() * 300);
    let successes = 0;
    for (let i = 0; i < historyCount; i++) if (rand() < trueReliability) successes++;
    const reliability = (successes + 9) / (historyCount + 10); // assumed prior 0.9, 10 pseudo-jobs
    const vramGb = choose(rand, GPU_VRAM_GB);
    return {
      id,
      status: 'online',
      gpu_vram_mb: vramGb * 1024,
      cpu_cores: choose(rand, [8, 16, 32]),
      ram_mb: choose(rand, [16384, 32768, 65536]),
      // Independent of GPU model by design: synthetic placeholder until calibrated.
      perf_score: uniform(rand, [0.5, 3.5]),
      price_paise_hr: Math.round(uniform(rand, [1800, 10000])),
      latency_ms: Math.round(uniform(rand, [10, 210])),
      reliability,
      _trueReliability: trueReliability,
      _onlineFraction: uniform(rand, [0.70, 0.99]),
      _dailyDownStart: uniform(rand, [0, 24]),
      availability: [{ start: 0, end: Infinity }],
      _busyUntil: 0,
      _intervals: [],
    };
  });
}

function makeJobs(nodes, rho, rand) {
  const meanWork = CLASSES.reduce((sum, c) => sum + (c.work[0] + c.work[1]) / 2, 0) / CLASSES.length;
  const totalHours = WARMUP_HOURS + EVALUATION_HOURS;
  const totalReferenceCapacity = nodes.reduce((sum, n) => sum + n.perf_score, 0) * totalHours;
  const expectedCount = Math.max(1, totalReferenceCapacity * rho / meanWork);
  const jobs = [];
  let arrival = 0;
  for (let id = 0; arrival < totalHours; id++) {
    // Poisson arrivals via exponentially distributed inter-arrival times.
    arrival += -Math.log(Math.max(1 - rand(), 1e-12)) * totalHours / expectedCount;
    if (arrival >= totalHours) break;
    const cls = choose(rand, CLASSES); // equal class mix is an explicit placeholder assumption
    const job = {
      id,
      arrival,
      workload: cls.name,
      min_vram_mb: Math.ceil(uniform(rand, cls.vram) * 1024),
      min_cpu_cores: choose(rand, [2, 4, 8]),
      min_ram_mb: choose(rand, [4096, 8192, 16384]),
      work_ref_gpu_hours: uniform(rand, cls.work),
      profileIndex: Math.floor(rand() * PROFILE_WEIGHTS.length),
      profileWeights: null,
      outcomeUniform: rand(), // common random number across strategies
      selectionUniform: rand(),
    };
    job.profileWeights = PROFILE_WEIGHTS[job.profileIndex];
    jobs.push(job);
  }
  return jobs;
}

function nextOnlineStart(node, earliest, duration) {
  // Repeat a single synthetic downtime interval each 24-hour day. It is a
  // sensitivity placeholder; no real provider uptime traces are available.
  let start = Math.max(earliest, 0);
  for (let attempt = 0; attempt < 20; attempt++) {
    const day = Math.floor(start / 24);
    const downStart = day * 24 + node._dailyDownStart;
    const downHours = 24 * (1 - node._onlineFraction);
    const downEnd = downStart + downHours;
    if (start < downEnd && start + duration > downStart) start = downEnd;
    else return start;
  }
  return start;
}

function earliestStart(node, arrival, duration) {
  // Jobs are processed in arrival order and busyUntil is the maximum prior
  // completion time, so the candidate cannot overlap any earlier interval.
  return nextOnlineStart(node, Math.max(arrival, node._busyUntil, 0), duration);
}

function buildCandidatePools(nodes, budgetKappa) {
  const ramBuckets = [4, 8, 16, 32, 64].map((gb) => gb * 1024);
  const cpuBuckets = [2, 4, 8, 16, 32];
  const pools = new Map();
  for (const vramGb of GPU_VRAM_GB) for (const cpu of cpuBuckets) for (const ramMb of ramBuckets) {
    const key = `${vramGb}:${cpu}:${ramMb}`;
    const feasible = nodes.filter((n) => n.gpu_vram_mb >= vramGb * 1024
      && n.cpu_cores >= cpu && n.ram_mb >= ramMb);
    if (!feasible.length) { pools.set(key, { nodes: [], proposedWinners: [], scoringBuildMs: 0, requests: 0 }); continue; }
    const sortedPrices = feasible.map((n) => n.price_paise_hr).sort((a, b) => a - b);
    const medianPrice = sortedPrices[Math.floor(sortedPrices.length / 2)];
    const budget = medianPrice * budgetKappa;
    const candidates = feasible.filter((n) => n.price_paise_hr <= budget);
    const scoreStart = performance.now();
    const perf = normalized(candidates.map((n) => n.perf_score));
    const cost = normalized(candidates.map((n) => n.price_paise_hr), false);
    const availability = candidates.map((n) => n._onlineFraction);
    const reliability = candidates.map((n) => n.reliability);
    const latency = normalized(candidates.map((n) => n.latency_ms), false);
    const proposedStaticScores = PROFILE_WEIGHTS.map((weights) => candidates.map((_, i) =>
      weights[0] * perf[i] - weights[1] * cost[i] + weights[3] * reliability[i] + weights[4] * latency[i]));
    pools.set(key, { nodes: candidates, availability, proposedStaticScores,
      scoringBuildMs: performance.now() - scoreStart, requests: 0 });
  }
  return pools;
}

function normalized(values, higherIsBetter = true) {
  const lo = Math.min(...values), hi = Math.max(...values);
  if (hi === lo) return values.map(() => 0.5);
  return values.map((v) => higherIsBetter ? (v - lo) / (hi - lo) : (hi - v) / (hi - lo));
}

function chooseNode(strategy, candidates, job) {
  if (strategy === 'First Available') {
    let idle = null, earliest = null;
    for (const node of candidates) {
      if (node._busyUntil <= job.arrival && (!idle || node.id < idle.id)) idle = node;
      if (!earliest || node._busyUntil < earliest._busyUntil
        || (node._busyUntil === earliest._busyUntil && node.id < earliest.id)) earliest = node;
    }
    return idle ?? earliest;
  }
  if (strategy === 'Cheapest' || strategy === 'Fastest' || strategy === 'Perf/Price') {
    let best = candidates[0];
    const metric = (n) => strategy === 'Cheapest' ? -n.price_paise_hr
      : strategy === 'Fastest' ? n.perf_score : n.perf_score / n.price_paise_hr;
    for (let i = 1; i < candidates.length; i++) {
      const node = candidates[i];
      if (metric(node) > metric(best) || (metric(node) === metric(best) && node.id < best.id)) best = node;
    }
    return best;
  }
  if (strategy === 'Random') return candidates[Math.floor(job.selectionUniform * candidates.length)];

  throw new Error(`no chooser registered for strategy ${strategy}`);
}

function chooseProposedNode(pool, nodes, job) {
  const starts = [], values = [];
  let low = Infinity, high = -Infinity;
  for (let i = 0; i < pool.nodes.length; i++) {
    const node = nodes[pool.nodes[i].id];
    const duration = job.work_ref_gpu_hours / node.perf_score;
    const start = earliestStart(node, job.arrival, duration);
    const availability = node._onlineFraction / (1 + Math.max(0, start - job.arrival));
    starts.push(start);
    values.push(availability);
    low = Math.min(low, availability);
    high = Math.max(high, availability);
  }
  const weights = PROFILE_WEIGHTS[job.profileIndex];
  let best = 0, bestScore = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const normalizedAvailability = high === low ? 0.5 : (values[i] - low) / (high - low);
    const score = pool.proposedStaticScores[job.profileIndex][i]
      + weights[2] * normalizedAvailability;
    if (score > bestScore) { best = i; bestScore = score; }
  }
  return { node: nodes[pool.nodes[best].id], start: starts[best] };
}

function simulateStrategies({ nodesCount, rho, budgetKappa, billingHours, replicationSeed, strategies }) {
  const rand = mulberry32(replicationSeed);
  const baseNodes = makeNodes(nodesCount, rand);
  const jobs = makeJobs(baseNodes, rho, rand);
  const candidatePools = buildCandidatePools(baseNodes, budgetKappa);
  const getPool = (job) => {
    const minVramGb = GPU_VRAM_GB.find((gb) => gb * 1024 >= job.min_vram_mb);
    const minRamGb = [4, 8, 16, 32, 64].find((gb) => gb * 1024 >= job.min_ram_mb);
    const minCpu = [2, 4, 8, 16, 32].find((cores) => cores >= job.min_cpu_cores);
    return candidatePools.get(`${minVramGb}:${minCpu}:${minRamGb * 1024}`);
  };
  for (const job of jobs) if (job.arrival >= WARMUP_HOURS) {
    const pool = getPool(job);
    if (pool) pool.requests++;
  }
  const states = new Map(strategies.map((strategy) => [strategy, {
    nodes: baseNodes.map((n) => ({ ...n, _busyUntil: 0, _intervals: [] })),
    scheduled: 0, failed: 0, unscheduled: 0, budgetViolations: 0,
    cost: 0, providerRevenue: 0, completionSum: 0, waitSum: 0, executionSum: 0,
    schedulingMs: 0, measuredJobs: 0,
  }]));

  for (const job of jobs) {
    const pool = getPool(job);
    const baseCandidates = pool?.nodes ?? [];
    if (!baseCandidates.length) {
      if (job.arrival >= WARMUP_HOURS) for (const state of states.values()) state.unscheduled++;
      continue;
    }

    for (const [strategy, state] of states) {
      const t0 = performance.now();
      let node, start;
      if (strategy === 'Proposed') {
        const selection = chooseProposedNode(pool, state.nodes, job);
        node = selection.node;
        start = selection.start;
      }
      else {
        const candidates = baseCandidates.map((base) => state.nodes[base.id]);
        node = chooseNode(strategy, candidates, job);
      }
      const selectionMs = performance.now() - t0
        + (strategy === 'Proposed' && job.arrival >= WARMUP_HOURS
          ? pool.scoringBuildMs / Math.max(1, pool.requests) : 0);
      if (job.arrival >= WARMUP_HOURS) { state.schedulingMs += selectionMs; state.measuredJobs++; }

      const duration = job.work_ref_gpu_hours / node.perf_score;
      start ??= earliestStart(node, job.arrival, duration);
      const survival = Math.pow(clamp(node._trueReliability, 0.001, 1), duration);
      const success = job.outcomeUniform <= survival;
      let occupied = duration;
      if (!success) {
        const conditionalFailureDraw = (job.outcomeUniform - survival) / Math.max(1 - survival, 1e-9);
        occupied = Math.log(Math.max(1 - conditionalFailureDraw * (1 - survival), 1e-12))
          / Math.log(Math.max(clamp(node._trueReliability, 0.001, 1), 1e-12));
        occupied = clamp(occupied, 0.001, duration);
      }
      const end = start + occupied;
      node._busyUntil = Math.max(node._busyUntil, end);
      node._intervals.push({ start, end });
      if (job.arrival < WARMUP_HOURS) continue;

      state.scheduled++;
      if (!success) state.failed++;
      const billableHours = Math.ceil((occupied - 1e-10) / billingHours) * billingHours;
      const chargedPaise = Math.ceil(node.price_paise_hr * billableHours);
      state.cost += chargedPaise;
      state.providerRevenue += chargedPaise * 0.9;
      const wait = Math.max(0, start - job.arrival);
      state.waitSum += wait;
      state.executionSum += occupied;
      state.completionSum += wait + occupied;
    }
  }

  const denominator = nodesCount * EVALUATION_HOURS;
  return [...states].map(([strategy, state]) => {
    let usedHours = 0;
    for (const node of state.nodes) for (const interval of node._intervals) {
      usedHours += Math.max(0, Math.min(interval.end, WARMUP_HOURS + EVALUATION_HOURS)
        - Math.max(interval.start, WARMUP_HOURS));
    }
    const { scheduled, failed, unscheduled, budgetViolations, cost, providerRevenue,
      completionSum, waitSum, executionSum, schedulingMs, measuredJobs } = state;
    return {
      seed: replicationSeed, nodes: nodesCount, rho, budget_kappa: budgetKappa,
      billing_granularity_hours: billingHours, strategy,
      jobs_offered: jobs.filter((j) => j.arrival >= WARMUP_HOURS).length,
      jobs_scheduled: scheduled, jobs_unscheduled: unscheduled,
      mean_cost_inr: scheduled ? cost / scheduled / 100 : null,
      mean_completion_hours: scheduled ? completionSum / scheduled : null,
      mean_wait_hours: scheduled ? waitSum / scheduled : null,
      mean_execution_hours: scheduled ? executionSum / scheduled : null,
      gpu_utilization: usedHours / denominator,
      failure_rate: scheduled ? failed / scheduled : null,
      provider_revenue_inr: providerRevenue / 100,
      scheduling_overhead_ms_per_job: measuredJobs ? schedulingMs / measuredJobs : null,
      budget_violation_rate: scheduled ? budgetViolations / scheduled : null,
      data_label: 'SYNTHETIC MODEL OUTPUT — NOT REAL GPU BENCHMARKS',
    };
  });
}

const FIELDS = ['seed','nodes','rho','budget_kappa','billing_granularity_hours','strategy','jobs_offered','jobs_scheduled','jobs_unscheduled','mean_cost_inr','mean_completion_hours','mean_wait_hours','mean_execution_hours','gpu_utilization','failure_rate','provider_revenue_inr','scheduling_overhead_ms_per_job','budget_violation_rate','data_label'];
function csv(rows) {
  const cell = (v) => v == null ? '' : String(v).replaceAll('"', '""');
  return [FIELDS.join(','), ...rows.map((r) => FIELDS.map((f) => `"${cell(r[f])}"`).join(','))].join('\n') + '\n';
}

export function runExperiment({ reps = 30, seed = 2026, quick = false } = {}) {
  const mainRows = [];
  const mainNodes = quick ? 10 : 100;
  const mainReps = quick ? Math.min(reps, 2) : reps;
  for (let rep = 0; rep < mainReps; rep++) {
    // Common seed per replication: same nodes/jobs/outcomes for every strategy.
    const replicationSeed = seed + rep;
    mainRows.push(...simulateStrategies({ nodesCount: mainNodes, rho: 0.8, budgetKappa: 1.5,
      billingHours: 1, replicationSeed, strategies: STRATEGIES }));
  }

  const scaleRows = [];
  const scaleNodes = quick ? [4, 8, 10] : [10, 25, 50, 100, 250, 500];
  const scaleReps = quick ? Math.min(reps, 2) : reps;
  for (const n of scaleNodes) for (let rep = 0; rep < scaleReps; rep++) {
    scaleRows.push(...simulateStrategies({ nodesCount: n, rho: 0.8, budgetKappa: 1.5,
      billingHours: 1, replicationSeed: seed + 100_000 + n * 1000 + rep,
      strategies: ['Proposed'] }));
  }
  return { mainRows, scaleRows };
}

export function main() {
  const args = parseArgs(process.argv.slice(2));
  const results = runExperiment(args);
  const outDir = path.resolve(args.out);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'figures_8_11_replications.csv'), csv(results.mainRows));
  fs.writeFileSync(path.join(outDir, 'figure_12_scaling_replications.csv'), csv(results.scaleRows));
  const metadata = {
    label: 'SYNTHETIC MODEL OUTPUT — NOT REAL GPU BENCHMARKS',
    seed: args.seed,
    main_replications: args.quick ? Math.min(args.reps, 2) : args.reps,
    scale_replications: args.quick ? Math.min(args.reps, 2) : args.reps,
    main_nodes: args.quick ? 10 : 100,
    scale_nodes: args.quick ? [4, 8, 10] : [10, 25, 50, 100, 250, 500],
    scale_strategies: ['Proposed'],
    main_scenario: { rho: 0.8, budget_multiplier: 1.5, billing_granularity_hours: 1 },
    horizon_hours: EVALUATION_HOURS,
    warmup_hours: WARMUP_HOURS,
    strategies: STRATEGIES,
    workload_classes: CLASSES,
    assumptions: [
      'GPU throughput indices are sampled from an arbitrary continuous range and are not calibrated to any GPU model.',
      'Node prices, availability, reliability population, prior, workload mix and failure process are synthetic assumptions.',
      'Each replication uses common random numbers across strategies; seed and raw run rows are exported.',
      'Proposed models the paper Table III scorer; uptime and expected queue delay are combined for the availability term because the paper does not fully define that mapping.',
      'Static scorer dimensions are cached per feasible pool and profile; dynamic queue delay is recalculated per request.',
      'No real GPU benchmark was run. Do not replace Table IV TBD values with these generated values.',
    ],
  };
  fs.writeFileSync(path.join(outDir, 'experiment_metadata.json'), `${JSON.stringify(metadata, null, 2)}\n`);
  console.log(`Wrote ${results.mainRows.length} main and ${results.scaleRows.length} scaling replication rows to ${outDir}`);
  console.log(metadata.label);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main();
