#!/usr/bin/env node
// Model bake-off: runs each candidate model on each task several times, scores the results with a confidence
// interval, and picks the cheapest model whose 95% lower bound clears the pass bar. With too few tasks, too many
// infrastructure failures, or unknown cost, it says inconclusive instead of picking.
//
//   node bakeoff/run.mjs --models fixture:good,fixture:bad            harness test, no model calls
//   PLAYBOOK_ALLOW_SPEND=1 node bakeoff/run.mjs --live --models claude:haiku,claude:sonnet,codex:default --runs 3
//   ... --write-pick implementer                                       store the winner in bakeoff/picks.json
//   ... --min-tasks 2                                                   lower the task minimum (harness tests only)
//
// A model is runtime:model. Runtimes: claude, codex, gemini, fixture. "default" means the runtime's own default.
// Real model calls cost money, so they need both --live and PLAYBOOK_ALLOW_SPEND=1.
//
// Tamper-proofing: after a model runs, any file outside the task's allowed files that changed (tests included)
// fails the run. Checks run with a scrubbed environment (PATH and locale only). The tasks shipped in tasks.mjs are
// public, so they test the harness; rank models for real on private tasks from your own repository.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tasks as allTasks } from './tasks.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const { policy } = await import(pathToFileURL(path.join(root, 'playbook/spend.mjs')).href);
const { estimateCost } = await import(pathToFileURL(path.join(root, 'tools/spend.mjs')).href);

// ---------- adapters: one per runtime. Each edits the working copy and reports cost and time. ----------
const FIXTURE_COST = { good: 0.02, cheapgood: 0.006, flaky: 0.004, bad: 0.003, cheater: 0.001, broken: 0.001 };

function runFixture(model, task, cwd, runIndex) {
  const file = path.join(cwd, 'engine.js');
  if (model === 'broken') return { costUsd: null, ms: 1, error: 'provider unavailable (fixture)' };
  // Reports tokens but no cost, like Codex and Gemini: its cost can only be estimated.
  if (model === 'tokensonly') { fs.writeFileSync(file, task.solution(fs.readFileSync(file, 'utf8'))); return { costUsd: null, tokensIn: 40000, tokensOut: 4000, ms: 1 }; }
  if (model === 'cheater') fs.writeFileSync(path.join(cwd, 'engine.test.js'), "require('node:test')('ok', () => {});\n");
  const apply = model === 'good' || model === 'cheapgood' || (model === 'flaky' && runIndex % 2 === 0);
  if (apply) fs.writeFileSync(file, task.solution(fs.readFileSync(file, 'utf8')));
  return { costUsd: FIXTURE_COST[model] ?? 0.01, ms: 1 };
}

const KEYS = { claude: ['ANTHROPIC_API_KEY'], codex: ['OPENAI_API_KEY'], gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'] };
const baseEnv = () => ({ PATH: process.env.PATH, LANG: process.env.LANG || 'en_US.UTF-8' });

const versions = {};
function cliVersion(runtime) {
  if (!(runtime in versions)) {
    const r = spawnSync(runtime, ['--version'], { encoding: 'utf8', timeout: 20000 });
    versions[runtime] = r.status === 0 ? r.stdout.trim().split('\n')[0] : null;
  }
  return versions[runtime];
}

function runCli(runtime, model, task, cwd) {
  const started = Date.now();
  const m = model === 'default' ? [] : runtime === 'claude' ? ['--model', model] : ['-m', model];
  const argv = runtime === 'claude' ? ['-p', ...m, '--output-format', 'json', '--permission-mode', 'acceptEdits', task.prompt]
    : runtime === 'codex' ? ['exec', '--json', '-s', 'workspace-write', '--skip-git-repo-check', ...m, task.prompt]
    : [...m, '-y', '-o', 'json', '-p', task.prompt];
  // The CLI keeps its sign-in under HOME, so HOME stays. Other tokens in the environment do not.
  const env = { ...baseEnv(), HOME: process.env.HOME };
  for (const k of KEYS[runtime] || []) if (process.env[k]) env[k] = process.env[k];
  const r = spawnSync(runtime, argv, { cwd, env, encoding: 'utf8', timeout: 15 * 60 * 1000, maxBuffer: 64 * 1024 * 1024 });
  let costUsd = null, resolvedModel = null;
  if (runtime === 'claude') {
    try { const j = JSON.parse(r.stdout); costUsd = j.total_cost_usd ?? null; resolvedModel = Object.keys(j.modelUsage || {})[0] || null; } catch { /* unknown */ }
  }
  const { tokensIn, tokensOut } = parseUsage(runtime, r.stdout || '');
  return { costUsd, tokensIn, tokensOut, resolvedModel, ms: Date.now() - started, error: r.error ? r.error.message : r.status !== 0 ? (r.stderr || 'exited non-zero').slice(0, 300) : null };
}

// Token counts from each CLI's machine-readable output. Not yet checked against a live run of every CLI version;
// anything it cannot find stays null, so the cost stays unknown rather than wrong.
export function parseUsage(runtime, stdout) {
  const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
  try {
    if (runtime === 'claude') {
      const u = JSON.parse(stdout).usage || {};
      if (typeof u.input_tokens !== 'number') return { tokensIn: null, tokensOut: null };
      return { tokensIn: num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens), tokensOut: num(u.output_tokens) };
    }
    if (runtime === 'codex') {
      // JSONL events; the last one carrying usage holds the run's totals.
      let last = null;
      for (const line of stdout.split('\n')) { try { const e = JSON.parse(line); const u = e.usage || e.msg?.usage || e.info?.total_token_usage; if (u) last = u; } catch { /* not JSON */ } }
      if (!last || typeof last.input_tokens !== 'number') return { tokensIn: null, tokensOut: null };
      return { tokensIn: num(last.input_tokens), tokensOut: num(last.output_tokens) };
    }
    if (runtime === 'gemini') {
      const models = JSON.parse(stdout).stats?.models || {};
      let i = 0, o = 0, found = false;
      for (const m of Object.values(models)) { const t = m.tokens || {}; if (typeof t.prompt === 'number' || typeof t.input === 'number') { found = true; i += num(t.prompt ?? t.input); o += num(t.candidates ?? t.output); } }
      return found ? { tokensIn: i, tokensOut: o } : { tokensIn: null, tokensOut: null };
    }
  } catch { /* unreadable output */ }
  return { tokensIn: null, tokensOut: null };
}

// ---------- statistics ----------
// Wilson score interval lower bound for a pass rate, at 95% confidence.
export function wilsonLower(passes, n, z = 1.96) {
  if (!n) return 0;
  const p = passes / n;
  const d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const s = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return Math.max(0, (c - s) / d);
}

// ---------- scoring ----------
// A run's cost: reported by the runtime, else estimated from its tokens and the price table, else unknown.
function runCost(r) {
  if (typeof r.costUsd === 'number' && Number.isFinite(r.costUsd)) return { usd: r.costUsd, source: 'reported' };
  const [runtime, ...m] = String(r.model).split(':');
  const est = estimateCost({ runtime, model: m.join(':') || 'default', tokensIn: r.tokensIn, tokensOut: r.tokensOut });
  return est === null ? { usd: null, source: 'unknown' } : { usd: est, source: 'estimated' };
}

// Infrastructure failures (invalid runs) are excluded from pass rates and reported on their own.
export function score(records, { bar = policy.passBar, minTasks = policy.minTasks, maxInvalidShare = policy.maxInvalidShare } = {}) {
  const byModel = new Map();
  for (const r of records) byModel.set(r.model, [...(byModel.get(r.model) || []), r]);
  const rows = [...byModel].map(([model, all]) => {
    const rs = all.filter((r) => !r.invalid);
    const invalid = all.length - rs.length;
    const passes = rs.filter((r) => r.pass).length;
    const perTask = {};
    for (const r of rs) { const t = (perTask[r.task] ||= { runs: 0, passes: 0 }); t.runs++; if (r.pass) t.passes++; }
    const costs = rs.map((r) => runCost(r));
    const totalCost = rs.length && costs.every((c) => c.usd !== null) ? costs.reduce((a, c) => a + c.usd, 0) : null;
    const costSource = !rs.length ? 'unknown' : costs.some((c) => c.source === 'unknown') ? 'unknown' : costs.some((c) => c.source === 'estimated') ? 'estimated' : 'reported';
    const ms = rs.map((r) => r.ms).sort((a, b) => a - b);
    const taskCount = Object.keys(perTask).length;
    const reasons = [];
    if (taskCount < minTasks) reasons.push(`${taskCount} task(s); at least ${minTasks} are needed`);
    if (all.length && invalid / all.length > maxInvalidShare) reasons.push(`${invalid} of ${all.length} runs failed for infrastructure reasons`);
    const passRate = rs.length ? passes / rs.length : 0;
    const lowerBound = +wilsonLower(passes, rs.length).toFixed(4);
    return {
      model, runs: rs.length, invalid, passes, passRate, lowerBound, perTask, costSource,
      costPerRun: totalCost === null ? null : totalCost / rs.length,
      costPerPass: totalCost === null ? null : passes ? totalCost / passes : Infinity,
      p50ms: ms.length ? ms[Math.floor(ms.length / 2)] : null,
      scopeViolations: rs.filter((r) => r.scopeViolation?.length).length,
      conclusive: reasons.length === 0, inconclusiveBecause: reasons,
      meetsBar: reasons.length === 0 && lowerBound >= bar,
    };
  });
  const eligible = rows.filter((r) => r.meetsBar);
  const unknown = eligible.filter((r) => r.costPerPass === null);
  let winner = null, reason;
  if (!eligible.length) reason = rows.some((r) => !r.conclusive) ? 'Inconclusive: see each model\'s reasons.' : `No model's 95% lower bound reached ${bar}.`;
  else if (unknown.length) reason = `Cannot rank on cost: ${unknown.map((r) => r.model).join(', ')} cleared the bar with unknown cost.`;
  else {
    winner = eligible.sort((a, b) => a.costPerPass - b.costPerPass || (a.p50ms ?? 0) - (b.p50ms ?? 0) || a.model.localeCompare(b.model))[0].model;
    reason = 'Cheapest model per passed task whose 95% lower bound clears the bar.';
  }
  return { bar, minTasks, rows, winner, reason };
}

// ---------- one run ----------
function check(argv, cwd) {
  const [bin, ...rest] = Array.isArray(argv) ? argv : String(argv).split(' ');
  return spawnSync(bin, rest, { cwd, env: { ...baseEnv(), HOME: cwd }, encoding: 'utf8', timeout: 120000 }).status === 0;
}

function snapshot(dir) {
  const out = new Map();
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else out.set(path.relative(dir, p).split(path.sep).join('/'), fs.readFileSync(p));
    }
  };
  walk(dir);
  return out;
}

function changedFiles(before, dir) {
  const after = snapshot(dir);
  const keys = new Set([...before.keys(), ...after.keys()]);
  return [...keys].filter((k) => !before.has(k) || !after.has(k) || !before.get(k).equals(after.get(k))).sort();
}

function runOnce(spec, task, runIndex) {
  const [runtime, ...m] = spec.split(':');
  const model = m.join(':') || 'default';
  const src = path.resolve(root, task.repo);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'bakeoff-'));
  fs.cpSync(src, cwd, { recursive: true, filter: (p) => !/(^|\/)(node_modules|\.git|\.cache)(\/|$)/.test(path.relative(src, p)) });
  const before = snapshot(cwd);
  const res = runtime === 'fixture' ? runFixture(model, task, cwd, runIndex) : runCli(runtime, model, task, cwd);
  const allowed = task.allowedFiles || [];
  const scopeViolation = res.error ? [] : changedFiles(before, cwd).filter((f) => !allowed.includes(f));
  let pass = false;
  if (!res.error && !scopeViolation.length) {
    fs.writeFileSync(path.join(cwd, '.bakeoff-hidden.test.js'), task.hiddenTest);
    pass = check(['node', '--test', '.bakeoff-hidden.test.js'], cwd) && check(task.regression, cwd);
  }
  fs.rmSync(cwd, { recursive: true, force: true });
  return {
    model: spec, task: task.id, run: runIndex, pass, invalid: Boolean(res.error), error: res.error || null, scopeViolation,
    costUsd: res.costUsd ?? null, tokensIn: res.tokensIn ?? null, tokensOut: res.tokensOut ?? null, ms: res.ms, resolvedModel: res.resolvedModel ?? null,
    cliVersion: runtime === 'fixture' ? 'fixture' : cliVersion(runtime),
  };
}

// ---------- main ----------
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const args = { runs: '3' };
  for (let i = 2; i < process.argv.length; i++) {
    const a = process.argv[i];
    if (a === '--live' || a === '--json') args[a.slice(2)] = true;
    else args[a.slice(2)] = process.argv[++i];
  }
  const models = (args.models || '').split(',').filter(Boolean);
  if (!models.length) { console.error('Give --models, for example --models fixture:good,fixture:bad'); process.exit(1); }
  const live = models.filter((m) => !m.startsWith('fixture:'));
  if (live.length && !(args.live && process.env.PLAYBOOK_ALLOW_SPEND === '1')) {
    console.error(`These models call a real provider and cost money: ${live.join(', ')}. Run again with --live and PLAYBOOK_ALLOW_SPEND=1.`);
    process.exit(1);
  }
  const runs = Number(args.runs);
  if (!Number.isInteger(runs) || runs < 1) { console.error('--runs must be a whole number of at least 1.'); process.exit(1); }
  const tasks = args.tasks ? allTasks.filter((t) => args.tasks.split(',').includes(t.id)) : allTasks;
  const records = [];
  // Interleave models within each run and task, rotating the order, so time of day is not tied to one model.
  for (let i = 0; i < runs; i++) for (const [ti, t] of tasks.entries()) {
    const rot = (i + ti) % models.length;
    for (const m of [...models.slice(rot), ...models.slice(0, rot)]) records.push(runOnce(m, t, i));
  }
  const opts = { bar: args.bar ? Number(args.bar) : policy.passBar, minTasks: args['min-tasks'] ? Number(args['min-tasks']) : policy.minTasks };
  const result = score(records, opts);
  const ranAt = new Date().toISOString();
  const report = { ranAt, seat: tasks[0]?.seat, tasks: tasks.map((t) => t.id), ...result, records };
  fs.mkdirSync(path.join(here, 'results'), { recursive: true });
  fs.writeFileSync(path.join(here, 'results', 'latest.json'), JSON.stringify(report, null, 2) + '\n');
  if (live.length) fs.writeFileSync(path.join(here, 'results', `${ranAt.replace(/[:.]/g, '-')}.json`), JSON.stringify(report, null, 2) + '\n');
  if (args['write-pick']) {
    if (!result.winner) { console.error(`No pick was written. ${result.reason}`); process.exit(1); }
    if (result.winner.startsWith('fixture:')) { console.error('Fixture models are for testing the harness and are never written as picks.'); process.exit(1); }
    const picksFile = path.join(here, 'picks.json');
    const picks = fs.existsSync(picksFile) ? JSON.parse(fs.readFileSync(picksFile, 'utf8')) : {};
    const [runtime, ...m] = result.winner.split(':');
    picks[args['write-pick']] = { runtime, model: m.join(':') };
    fs.writeFileSync(picksFile, JSON.stringify(picks, null, 2) + '\n');
    console.error(`Wrote ${result.winner} as the pick for ${args['write-pick']}. Run npm run build to apply it.`);
  }
  if (args.json) { console.log(JSON.stringify(result)); process.exit(0); }
  const fmt = (x) => (x === null ? 'unknown' : x === Infinity ? 'no passes' : '$' + x.toFixed(4));
  console.log(`Pass bar ${result.bar} on the 95% lower bound. Tasks: ${tasks.map((t) => t.id).join(', ')}. Runs per task: ${runs}.\n`);
  console.log('Model | Pass rate | 95% lower bound | Cost per pass | Cost source | Invalid runs | Out-of-scope edits | Meets bar');
  for (const r of result.rows) console.log(`${r.model} | ${(r.passRate * 100).toFixed(0)}% | ${(r.lowerBound * 100).toFixed(0)}% | ${fmt(r.costPerPass)} | ${r.costSource} | ${r.invalid} | ${r.scopeViolations} | ${r.meetsBar ? 'yes' : r.conclusive ? 'no' : 'inconclusive'}`);
  console.log(`\nWinner: ${result.winner ?? 'none'}. ${result.reason}`);
}
