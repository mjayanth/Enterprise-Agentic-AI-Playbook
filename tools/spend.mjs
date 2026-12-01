#!/usr/bin/env node
// Spend tools for Mission Control. The allocation is deterministic code: the same inputs always give the same answer.
//
//   node tools/spend.mjs allocate --seat implementer --tier low [--budget-left 12] [--tasks 4]
//   node tools/spend.mjs record '<run event JSON>'
//   node tools/spend.mjs report [--outcome JAY-5]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = (rel) => import(pathToFileURL(path.join(root, rel)).href);
const routing = await load('playbook/routing.mjs');
const { agents } = await load('playbook/roster.mjs');
const { budgets, policy } = await load('playbook/spend.mjs');
const EVENTS = path.join(root, 'telemetry/events.jsonl');
const LEADERBOARD = path.join(root, 'bakeoff/results/latest.json');
const SEAT_CLASS = Object.fromEntries(agents.map((a) => [a.name, a.class]));

const providerOf = (runtime, routes) => Object.entries(routes.providers).find(([, v]) => v.runtime === runtime)?.[0];
function classOf(runtime, model, routes) {
  for (const [cls, m] of Object.entries(routes.classes)) if (m[runtime] === model) return cls;
  return null;
}

export function readLeaderboard(file = LEADERBOARD) {
  if (!fs.existsSync(file)) return { seat: null, rows: [] };
  const r = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { seat: r.seat, rows: (r.rows || []).filter((x) => !x.model.startsWith('fixture:')) };
}

// Picks the cheapest way to get a passed task for this seat, within the playbook's limits.
export function allocate({ seat, tier = 'low', budgetLeftUsd = null, tasks = 1, board = readLeaderboard(), routes = routing, pol = policy, seatClass = SEAT_CLASS[seat] || 'mid' }) {
  const s = routes.seats[seat];
  if (!s) return { decision: 'pause', seat, reason: `Unknown seat ${seat}.` };
  const floor = routes.riskFloor[tier];
  if (floor === undefined) return { decision: 'pause', seat, reason: `Unknown risk tier ${tier}.` };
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
    const p = row.passRate;
    if (p >= pol.passBar) options.push({ runtime, model, strategy: 'single', passRate: p, costPerPass: row.costPerPass });
    const n = pol.bestOfN;
    const pAny = 1 - (1 - p) ** n;
    if (p > 0 && p < pol.passBar && pAny >= pol.passBar && typeof row.costPerPass === 'number') {
      options.push({ runtime, model, strategy: `best-of-${n}`, passRate: +pAny.toFixed(4), costPerPass: (n * row.costPerPass * p) / pAny });
    }
  }
  const known = options.filter((o) => typeof o.costPerPass === 'number' && Number.isFinite(o.costPerPass));
  const tie = (a, b) => `${a.runtime}:${a.model}:${a.strategy}`.localeCompare(`${b.runtime}:${b.model}:${b.strategy}`);
  let choice = known.sort((a, b) => a.costPerPass - b.costPerPass || b.passRate - a.passRate || tie(a, b))[0]
    || options.sort((a, b) => b.passRate - a.passRate || tie(a, b))[0];
  let reason;
  if (choice) {
    reason = `${choice.strategy === 'single' ? 'Cheapest model' : 'Cheapest approach'} that clears the ${pol.passBar} pass bar on this seat's bake-off.`;
  } else {
    const cls = floor && routes.classRank[floor] > routes.classRank[seatClass] ? floor : seatClass;
    choice = { runtime: 'claude', model: routes.classes[cls].claude, strategy: 'single', passRate: null, costPerPass: null };
    reason = `No bake-off result for this seat yet, so the ${cls} default is used.`;
  }
  const projectedUsd = typeof choice.costPerPass === 'number' ? +(tasks * choice.costPerPass * (1 + pol.retryAllowance)).toFixed(4) : null;
  const flags = [];
  if (projectedUsd === null) flags.push('Projected cost is unknown.');
  if (budgetLeftUsd === null) flags.push('No budget is set for this outcome.');
  const over = projectedUsd !== null && budgetLeftUsd !== null && projectedUsd > budgetLeftUsd;
  return {
    decision: over ? 'pause' : 'allocate',
    seat, tier, runtime: choice.runtime, model: choice.model, strategy: choice.strategy,
    projectedUsd, budgetLeftUsd, flags,
    reason: over ? `Projected $${projectedUsd} exceeds the $${budgetLeftUsd} left. Ask the builder; never drop below the ${floor || seatClass} class to fit.` : reason,
  };
}

// ---------- run events ----------
const FIELDS = { outcome: 'string', lane: 'string', seat: 'string', runtime: 'string', model: 'string', tokensIn: 'num?', tokensOut: 'num?', costUsd: 'num?', durationMs: 'num', result: ['pass', 'fail', 'blocked', 'error'], commit: 'string?' };

export function validateEvent(e) {
  const errors = [];
  for (const [k, t] of Object.entries(FIELDS)) {
    const v = e[k];
    if (Array.isArray(t)) { if (!t.includes(v)) errors.push(`${k} must be one of ${t.join(', ')}`); continue; }
    const optional = t.endsWith('?');
    if (v === null || v === undefined) { if (!optional) errors.push(`${k} is required`); continue; }
    const want = t.startsWith('num') ? 'number' : 'string';
    if (typeof v !== want) errors.push(`${k} must be a ${want}`);
  }
  return errors;
}

export function record(e, file = EVENTS) {
  const errors = validateEvent(e);
  if (errors.length) throw new Error('Invalid run event: ' + errors.join('; '));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...e }) + '\n');
}

// The data Command Center shows. Unknown cost is counted separately, never as zero.
export function report({ outcome = null, file = EVENTS } = {}) {
  const events = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const rows = events.filter((e) => !outcome || e.outcome === outcome);
  const group = (key) => {
    const m = new Map();
    for (const e of rows) {
      const k = key(e);
      const g = m.get(k) || { key: k, runs: 0, passes: 0, knownCostUsd: 0, unknownCostRuns: 0 };
      g.runs++;
      if (e.result === 'pass') g.passes++;
      if (typeof e.costUsd === 'number') g.knownCostUsd = +(g.knownCostUsd + e.costUsd).toFixed(6); else g.unknownCostRuns++;
      m.set(k, g);
    }
    return [...m.values()];
  };
  return { budget: { perOutcomeUsd: budgets.perOutcomeUsd, owner: budgets.owner }, byOutcome: group((e) => e.outcome), bySeatModel: group((e) => `${e.seat} · ${e.runtime}:${e.model}`) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const [cmd, ...rest] = process.argv.slice(2);
  const arg = (name, d = null) => { const i = rest.indexOf('--' + name); return i === -1 ? d : rest[i + 1]; };
  if (cmd === 'allocate') {
    const b = arg('budget-left');
    console.log(JSON.stringify(allocate({ seat: arg('seat'), tier: arg('tier', 'low'), budgetLeftUsd: b === null ? budgets.perOutcomeUsd : Number(b), tasks: Number(arg('tasks', '1')) }), null, 2));
  } else if (cmd === 'record') {
    try { record(JSON.parse(rest[0])); console.log('Recorded.'); } catch (e) { console.error(e.message); process.exit(1); }
  } else if (cmd === 'report') {
    console.log(JSON.stringify(report({ outcome: arg('outcome') }), null, 2));
  } else {
    console.error('Use: allocate | record | report');
    process.exit(1);
  }
}
