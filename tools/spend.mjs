#!/usr/bin/env node
// Spend tools for Mission Control. The allocation is plain code: the same inputs always give the same answer.
//
//   node tools/spend.mjs allocate --seat implementer --tier low --outcome JAY-5 [--tasks 4]
//   node tools/spend.mjs allocate --seat implementer --tier low --budget-left 3.20
//   node tools/spend.mjs record '<event JSON>'
//   node tools/spend.mjs report [--outcome JAY-5]
//
// Budget left is computed from the event log for --outcome. It is never taken from an agent's own estimate.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = (rel) => import(pathToFileURL(path.join(root, rel)).href);
const routing = await load('playbook/routing.mjs');
const { agents } = await load('playbook/roster.mjs');
const { budgets, policy } = await load('playbook/spend.mjs');
const { prices } = await load('playbook/prices.mjs');
// The event log is shared: set PLAYBOOK_EVENTS to a path every outcome owner's Mission Control can reach.
export const EVENTS = process.env.PLAYBOOK_EVENTS || path.join(root, 'telemetry/events.jsonl');
const LEADERBOARD = path.join(root, 'bakeoff/results/latest.json');
const SEAT_CLASS = Object.fromEntries(agents.map((a) => [a.name, a.class]));
export const PLAYBOOK_VERSION = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
// Seats whose work is re-run when the Verify panel returns FAIL.
const REWORK = new Set(['implementer', 'build-pod', 'verify-panel', 'judge']);
// Seats whose tries can be chosen by running the repository's own tests, so a retry strategy is safe.
const TEST_SELECTED = new Set(['implementer']);

const providerOf = (runtime, routes) => Object.entries(routes.providers).find(([, v]) => v.runtime === runtime)?.[0];
function classOf(runtime, model, routes) {
  for (const [cls, m] of Object.entries(routes.classes)) if (m[runtime] === model) return cls;
  return null;
}
const finite = (x) => typeof x === 'number' && Number.isFinite(x);

export function readLeaderboard(file = LEADERBOARD) {
  if (!fs.existsSync(file)) return { seat: null, rows: [] };
  const r = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { seat: r.seat, rows: (r.rows || []).filter((x) => !x.model.startsWith('fixture:')) };
}

// Unbiased pass@k for one task: the chance that at least one of k tries passes, from n observed runs with c passes.
export function passAtK(n, c, k) {
  if (n < k) return null;
  if (n - c < k) return 1;
  let p = 1;
  for (let i = n - c + 1; i <= n; i++) p *= 1 - k / i;
  return 1 - p;
}

// Expected tries when retrying up to k times and stopping at the first pass, for a task passed at rate p.
const expectedTries = (p, k) => { let e = 0; for (let i = 0; i < k; i++) e += (1 - p) ** i; return e; };

// The options a leaderboard row offers: one try, and for test-selected seats, up to k tries.
function optionsFor(row, seat, pol) {
  const out = [];
  if (!row.conclusive) return out;
  const known = finite(row.costPerRun);
  if (row.lowerBound >= pol.passBar && row.passRate > 0) {
    out.push({ strategy: 'single', passRate: row.passRate, lowerBound: row.lowerBound, costPerPass: known ? row.costPerRun / row.passRate : null });
  }
  const k = pol.retryK;
  const tasks = Object.values(row.perTask || {});
  if (TEST_SELECTED.has(seat) && k > 1 && tasks.length) {
    const atK = tasks.map((t) => passAtK(t.runs, t.passes, k));
    if (atK.every((x) => x !== null)) {
      const pk = atK.reduce((a, b) => a + b, 0) / atK.length;
      const tries = tasks.reduce((a, t) => a + expectedTries(t.passes / t.runs, k), 0) / tasks.length;
      if (pk >= pol.passBar) {
        out.push({ strategy: `retry-${k}`, passRate: +pk.toFixed(4), lowerBound: null, costPerPass: known ? (row.costPerRun * tries) / pk : null });
      }
    }
  }
  return out;
}

// Picks the cheapest way to get a passed task for this seat, within the playbook's limits.
// decision: allocate (go), confirm (cost or budget unknown: the outcome owner must say yes), pause (over budget or not allowed).
export function allocate({ seat, tier = 'low', budgetLeftUsd, tasks = 1, board = readLeaderboard(), routes = routing, pol = policy, seatClass = SEAT_CLASS[seat] || 'mid' }) {
  const s = routes.seats[seat];
  if (!s) return { decision: 'pause', seat, reason: `Unknown seat ${seat}.` };
  const floor = routes.riskFloor[tier];
  if (floor === undefined) return { decision: 'pause', seat, reason: `Unknown risk tier ${tier}.` };
  if (!Number.isInteger(tasks) || tasks < 1) return { decision: 'pause', seat, reason: 'Tasks must be a whole number of at least 1.' };
  if (budgetLeftUsd !== undefined && budgetLeftUsd !== null && !(finite(budgetLeftUsd) && budgetLeftUsd >= 0)) return { decision: 'pause', seat, reason: 'Budget left must be a number of zero or more.' };
  const allowed = s.providers.filter((p) => s.data !== 'phi' || routes.providers[p].baa === true);
  if (!allowed.length) return { decision: 'pause', seat, reason: 'No provider is allowed for this seat and data class.' };
  const minRank = floor ? routes.classRank[floor] : 0;

  const options = [];
  for (const row of board.seat === seat ? board.rows : []) {
    const [runtime, ...m] = row.model.split(':');
    const model = m.join(':');
    const provider = providerOf(runtime, routes);
    if (!provider || !allowed.includes(provider)) continue;
    const cls = classOf(runtime, model === 'default' ? null : model, routes);
    if (minRank > 0 && (!cls || routes.classRank[cls] < minRank)) continue; // an unclassified model cannot prove it meets a floor
    for (const o of optionsFor(row, seat, pol)) options.push({ runtime, model, ...o });
  }
  const tie = (a, b) => `${a.runtime}:${a.model}:${a.strategy}`.localeCompare(`${b.runtime}:${b.model}:${b.strategy}`);
  const known = options.filter((o) => finite(o.costPerPass));
  const unknownCost = options.filter((o) => !finite(o.costPerPass));
  let choice = known.sort((a, b) => a.costPerPass - b.costPerPass || b.passRate - a.passRate || tie(a, b))[0];
  const flags = [];
  let reason;
  if (choice) {
    reason = `${choice.strategy === 'single' ? 'Cheapest model' : 'Cheapest approach'} that clears the ${pol.passBar} pass bar on this seat's bake-off.`;
    if (unknownCost.length) flags.push(`${unknownCost.length} option(s) cleared the bar but have no known cost, so they could not be compared.`);
  } else if (unknownCost.length) {
    choice = unknownCost.sort((a, b) => b.passRate - a.passRate || tie(a, b))[0];
    reason = 'Models cleared the pass bar, but none has a known cost, so they could not be ranked on cost.';
  } else {
    const cls = floor && routes.classRank[floor] > routes.classRank[seatClass] ? floor : seatClass;
    choice = { runtime: 'claude', model: routes.classes[cls].claude, strategy: 'single', passRate: null, costPerPass: null };
    reason = `No conclusive bake-off result for this seat yet, so the ${cls} default is used.`;
  }
  const rounds = REWORK.has(seat) ? pol.reviewRounds : 1;
  const projectedUsd = finite(choice.costPerPass) ? +(tasks * choice.costPerPass * rounds).toFixed(4) : null;
  if (projectedUsd === null) flags.push('Projected cost is unknown.');
  const noBudget = budgetLeftUsd === undefined || budgetLeftUsd === null;
  if (noBudget) flags.push('Budget left is unknown.');
  const over = projectedUsd !== null && !noBudget && projectedUsd > budgetLeftUsd;
  const decision = over ? 'pause' : projectedUsd === null || noBudget ? 'confirm' : 'allocate';
  return {
    decision, seat, tier, runtime: choice.runtime, model: choice.model, strategy: choice.strategy,
    projectedUsd, budgetLeftUsd: noBudget ? null : budgetLeftUsd, flags,
    reason: over ? `Projected $${projectedUsd} exceeds the $${budgetLeftUsd} left. Ask the outcome owner; never drop below the ${floor || seatClass} class to fit.`
      : decision === 'confirm' ? `${reason} The outcome owner must confirm before launch, because the cost or the budget left is unknown.` : reason,
  };
}

// ---------- cost: reported, estimated, or unknown ----------
// Estimated cost from token counts and the price table. Null when tokens or a price are missing: no figure is guessed.
export function estimateCost({ runtime, model, tokensIn, tokensOut }, table = prices) {
  const key = `${runtime}:${model}`;
  const resolved = table.aliases && key in table.aliases ? table.aliases[key] : key;
  const price = resolved ? table.models[resolved] : null;
  if (!price || !finite(tokensIn) || !finite(tokensOut)) return null;
  return +((tokensIn * price.inPerMTok + tokensOut * price.outPerMTok) / 1e6).toFixed(6);
}

// The cost of one run: what the runtime reported, else an estimate, else unknown.
export function costOf(e, table = prices) {
  if (finite(e.costUsd)) return { usd: e.costUsd, source: 'reported' };
  const est = estimateCost(e, table);
  return est === null ? { usd: null, source: 'unknown' } : { usd: est, source: 'estimated' };
}

// ---------- events ----------
// One log, several kinds. Missing or null means unknown; 0 means measured as zero.
const KINDS = {
  run: { outcome: 'string', lane: 'string', seat: 'string', runtime: 'string', model: 'string', durationMs: 'num',
    result: ['pass', 'fail', 'blocked', 'error'], tokensIn: 'num?', tokensOut: 'num?', costUsd: 'num?', commit: 'string?',
    runId: 'string?', attempt: 'int?', sandboxId: 'string?', errorClass: ['provider_outage', 'rate_limit', 'timeout', 'sandbox_fail', 'context_stale', null] },
  infra: { outcome: 'string', lane: 'string', item: ['sandbox', 'ci'], minutes: 'num?', infraUsd: 'num?', sandboxId: 'string?' },
  gate: { outcome: 'string', lane: 'string', gate: ['G1', 'G2', 'merge', 'hard'], requestedAt: 'iso', decidedAt: 'iso?', decision: ['approved', 'rejected', null] },
};

export function validateEvent(e) {
  const errors = [];
  if (!e || typeof e !== 'object') return ['an event must be an object'];
  const kind = e.kind || 'run';
  const fields = KINDS[kind];
  if (!fields) return [`kind must be one of ${Object.keys(KINDS).join(', ')}`];
  for (const [k, t] of Object.entries(fields)) {
    const v = e[k];
    if (Array.isArray(t)) { if (!t.includes(v === undefined ? null : v)) errors.push(`${k} must be one of ${t.filter(Boolean).join(', ')}`); continue; }
    const optional = t.endsWith('?');
    if (v === null || v === undefined) { if (!optional) errors.push(`${k} is required`); continue; }
    const base = t.replace('?', '');
    if (base === 'string' && typeof v !== 'string') errors.push(`${k} must be text`);
    if (base === 'iso' && (typeof v !== 'string' || Number.isNaN(Date.parse(v)))) errors.push(`${k} must be an ISO date and time`);
    if ((base === 'num' || base === 'int') && !(finite(v) && v >= 0)) errors.push(`${k} must be a number of zero or more`);
    if (base === 'int' && finite(v) && !Number.isInteger(v)) errors.push(`${k} must be a whole number`);
  }
  return errors;
}

// Appends one event. Each gets an eventId, so a write sent twice is counted once.
export function record(e, file = EVENTS) {
  const errors = validateEvent(e);
  if (errors.length) throw new Error('Invalid event: ' + errors.join('; '));
  const event = { eventId: e.eventId || crypto.randomUUID(), kind: e.kind || 'run', at: new Date().toISOString(), playbookVersion: PLAYBOOK_VERSION, ...e };
  if (readEvents(file).events.some((x) => x.eventId === event.eventId)) return event;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(event) + '\n');
  return event;
}

// Reads the log. Unreadable lines are skipped and counted, never fatal. Repeated eventIds count once.
export function readEvents(file = EVENTS) {
  if (!fs.existsSync(file)) return { events: [], badLines: 0 };
  const seen = new Set();
  const events = [];
  let badLines = 0;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { badLines++; continue; }
    if (!e || typeof e !== 'object') { badLines++; continue; }
    if (e.eventId && seen.has(e.eventId)) continue;
    if (e.eventId) seen.add(e.eventId);
    events.push({ kind: 'run', ...e });
  }
  return { events, badLines };
}

const round = (x) => +x.toFixed(6);
// Model spend split by where each figure came from. totalUsd is reported plus estimated; unknownRuns are neither.
function modelCost(runs) {
  const costs = runs.map((r) => costOf(r));
  const sum = (src) => round(costs.filter((c) => c.source === src).reduce((a, c) => a + c.usd, 0));
  const reportedUsd = sum('reported'), estimatedUsd = sum('estimated');
  return { reportedUsd, estimatedUsd, totalUsd: round(reportedUsd + estimatedUsd), unknownRuns: costs.filter((c) => c.source === 'unknown').length };
}
function bucket(events) {
  const runs = events.filter((e) => e.kind === 'run');
  const infra = events.filter((e) => e.kind === 'infra');
  const gates = events.filter((e) => e.kind === 'gate');
  const waitH = gates.filter((g) => g.decidedAt).reduce((a, g) => a + (Date.parse(g.decidedAt) - Date.parse(g.requestedAt)) / 3.6e6, 0);
  return {
    runs: runs.length,
    passes: runs.filter((r) => r.result === 'pass').length,
    infraErrors: runs.filter((r) => r.result === 'error').length,
    model: modelCost(runs),
    infra: { knownUsd: round(infra.reduce((a, r) => a + (finite(r.infraUsd) ? r.infraUsd : 0), 0)), unknownItems: infra.filter((r) => !finite(r.infraUsd)).length, minutes: round(infra.reduce((a, r) => a + (finite(r.minutes) ? r.minutes : 0), 0)) },
    people: { waitH: +waitH.toFixed(2), openGates: gates.filter((g) => !g.decidedAt).length },
  };
}

// What is left of the outcome's model budget. When any run's cost is unknown, the true figure is lower,
// so upperBound is true.
export function budgetLeft(outcome, { file = EVENTS, perOutcomeUsd = budgets.perOutcomeUsd } = {}) {
  if (!finite(perOutcomeUsd)) return { leftUsd: null, upperBound: false, estimated: false };
  const b = bucket(readEvents(file).events.filter((e) => e.outcome === outcome));
  return { leftUsd: round(perOutcomeUsd - b.model.totalUsd), upperBound: b.model.unknownRuns > 0, estimated: b.model.estimatedUsd > 0 };
}

// The data Command Center shows: model spend, infrastructure and people's time, kept apart. Unknown is never zero.
export function report({ outcome = null, file = EVENTS } = {}) {
  const { events, badLines } = readEvents(file);
  const rows = events.filter((e) => !outcome || e.outcome === outcome);
  const group = (key) => {
    const m = new Map();
    for (const e of rows) { const k = key(e); if (k) m.set(k, [...(m.get(k) || []), e]); }
    return [...m].map(([k, es]) => ({ key: k, ...bucket(es) }));
  };
  return {
    budget: { perOutcomeUsd: budgets.perOutcomeUsd, covers: 'model tokens only', owner: budgets.owner },
    prices: prices.version,
    badLines,
    byOutcome: group((e) => e.outcome).map((o) => ({ ...o, modelBudgetLeft: budgetLeft(o.key, { file }) })),
    bySeatModel: group((e) => (e.kind === 'run' ? `${e.seat} · ${e.runtime}:${e.model}` : null)),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const [cmd, ...rest] = process.argv.slice(2);
  const arg = (name, d = null) => { const i = rest.indexOf('--' + name); return i === -1 ? d : rest[i + 1]; };
  const num = (v) => (v === null ? null : Number(v));
  if (cmd === 'allocate') {
    const outcome = arg('outcome');
    const given = arg('budget-left');
    if (!outcome && given === null) { console.error('Give --outcome <id> to compute the budget left from the event log, or --budget-left <usd>.'); process.exit(1); }
    const left = outcome ? budgetLeft(outcome) : { leftUsd: num(given), upperBound: false };
    const a = allocate({ seat: arg('seat'), tier: arg('tier', 'low'), budgetLeftUsd: left.leftUsd, tasks: num(arg('tasks', '1')) });
    if (left.upperBound) a.flags = [...(a.flags || []), 'Budget left is an upper bound: some runs on this outcome have no reported or estimated cost.'];
    if (left.estimated) a.flags = [...(a.flags || []), 'Budget left includes estimated cost from token counts.'];
    console.log(JSON.stringify(a, null, 2));
  } else if (cmd === 'record') {
    try { console.log(JSON.stringify(record(JSON.parse(rest[0])))); } catch (e) { console.error(e.message); process.exit(1); }
  } else if (cmd === 'report') {
    console.log(JSON.stringify(report({ outcome: arg('outcome') }), null, 2));
  } else {
    console.error('Use: allocate | record | report');
    process.exit(1);
  }
}
