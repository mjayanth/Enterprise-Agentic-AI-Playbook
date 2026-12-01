#!/usr/bin/env node
// Model bake-off: runs each candidate model on each task several times, scores the results,
// and picks the cheapest model that clears the pass bar.
//
//   node bakeoff/run.mjs --models fixture:good,fixture:bad            harness test, no model calls
//   PLAYBOOK_ALLOW_SPEND=1 node bakeoff/run.mjs --live --models claude:haiku,claude:sonnet,codex:default --runs 3
//   ... --write-pick implementer                                       store the winner in bakeoff/picks.json
//
// A model is runtime:model. Runtimes: claude, codex, gemini, fixture. "default" means the runtime's own default.
// Real model calls cost money, so they need both --live and PLAYBOOK_ALLOW_SPEND=1.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tasks as allTasks } from './tasks.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

// ---------- adapters: one per runtime. Each edits the working copy and reports cost and time. ----------
const FIXTURE_COST = { good: 0.02, cheapgood: 0.006, flaky: 0.004, bad: 0.003 };

function runFixture(model, task, cwd, runIndex) {
  const file = path.join(cwd, 'engine.js');
  const apply = model === 'good' || model === 'cheapgood' || (model === 'flaky' && runIndex % 2 === 0);
  if (apply) fs.writeFileSync(file, task.solution(fs.readFileSync(file, 'utf8')));
  return { costUsd: FIXTURE_COST[model] ?? 0.01, ms: 1 };
}

function runCli(runtime, model, task, cwd) {
  const started = Date.now();
  const m = model === 'default' ? [] : runtime === 'claude' ? ['--model', model] : ['-m', model];
  const argv = runtime === 'claude' ? ['-p', ...m, '--output-format', 'json', '--permission-mode', 'acceptEdits', task.prompt]
    : runtime === 'codex' ? ['exec', '-s', 'workspace-write', '--skip-git-repo-check', ...m, task.prompt]
    : [...m, '-y', '-p', task.prompt];
  const r = spawnSync(runtime, argv, { cwd, encoding: 'utf8', timeout: 15 * 60 * 1000, maxBuffer: 64 * 1024 * 1024 });
  let costUsd = null;
  if (runtime === 'claude') { try { costUsd = JSON.parse(r.stdout).total_cost_usd ?? null; } catch { /* cost unknown */ } }
  return { costUsd, ms: Date.now() - started, error: r.error ? r.error.message : r.status !== 0 ? (r.stderr || '').slice(0, 300) : null };
}

// ---------- scoring ----------
export function score(records, bar = 0.9) {
  const byModel = new Map();
  for (const r of records) {
    if (!byModel.has(r.model)) byModel.set(r.model, []);
    byModel.get(r.model).push(r);
  }
  const rows = [...byModel].map(([model, rs]) => {
    const passes = rs.filter((r) => r.pass).length;
    const costs = rs.map((r) => r.costUsd);
    const totalCost = costs.every((c) => typeof c === 'number') ? costs.reduce((a, b) => a + b, 0) : null;
    const ms = rs.map((r) => r.ms).sort((a, b) => a - b);
    const byTask = new Map();
    for (const r of rs) byTask.set(r.task, [...(byTask.get(r.task) || []), r.pass]);
    const consistent = [...byTask.values()].filter((v) => v.every((x) => x === v[0])).length;
    return {
      model,
      runs: rs.length,
      passes,
      passRate: passes / rs.length,
      costPerPass: totalCost === null ? null : passes ? totalCost / passes : Infinity,
      p50ms: ms[Math.floor(ms.length / 2)],
      consistency: consistent / byTask.size,
      meetsBar: passes / rs.length >= bar,
    };
  });
  const eligible = rows.filter((r) => r.meetsBar).sort((a, b) => (a.costPerPass ?? Infinity) - (b.costPerPass ?? Infinity) || a.p50ms - b.p50ms);
  return { bar, rows, winner: eligible[0]?.model ?? null };
}

// ---------- one run ----------
function check(cmd, cwd) {
  const [bin, ...rest] = cmd.split(' ');
  // Drop the test runner's marker so a check started from inside `node --test` runs as its own suite.
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  return spawnSync(bin, rest, { cwd, env, encoding: 'utf8', timeout: 120000 }).status === 0;
}

function runOnce(spec, task, runIndex) {
  const [runtime, ...m] = spec.split(':');
  const model = m.join(':') || 'default';
  const src = path.resolve(root, task.repo);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'bakeoff-'));
  fs.cpSync(src, cwd, { recursive: true, filter: (p) => !/(^|\/)(node_modules|\.git|\.cache)(\/|$)/.test(path.relative(src, p)) });
  const res = runtime === 'fixture' ? runFixture(model, task, cwd, runIndex) : runCli(runtime, model, task, cwd);
  fs.writeFileSync(path.join(cwd, '.bakeoff-hidden.test.js'), task.hiddenTest);
  const pass = !res.error && check('node --test .bakeoff-hidden.test.js', cwd) && check(task.regression, cwd);
  fs.rmSync(cwd, { recursive: true, force: true });
  return { model: spec, task: task.id, run: runIndex, pass, costUsd: res.costUsd, ms: res.ms, error: res.error || null };
}

// ---------- main ----------
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const args = { runs: '3', bar: '0.9' };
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
  const tasks = args.tasks ? allTasks.filter((t) => args.tasks.split(',').includes(t.id)) : allTasks;
  const records = [];
  for (const t of tasks) for (const m of models) for (let i = 0; i < Number(args.runs); i++) records.push(runOnce(m, t, i));
  const result = score(records, Number(args.bar));
  const report = { ranAt: new Date().toISOString(), seat: tasks[0]?.seat, tasks: tasks.map((t) => t.id), ...result, records };
  fs.mkdirSync(path.join(here, 'results'), { recursive: true });
  fs.writeFileSync(path.join(here, 'results', 'latest.json'), JSON.stringify(report, null, 2) + '\n');
  if (args['write-pick']) {
    if (!result.winner) { console.error('No model met the bar, so no pick was written.'); process.exit(1); }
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
  console.log(`Pass bar ${result.bar}. Tasks: ${tasks.map((t) => t.id).join(', ')}. Runs per task: ${args.runs}.\n`);
  console.log('Model | Pass rate | Cost per pass | Median time | Consistency | Meets bar');
  for (const r of result.rows) console.log(`${r.model} | ${(r.passRate * 100).toFixed(0)}% | ${fmt(r.costPerPass)} | ${r.p50ms} ms | ${(r.consistency * 100).toFixed(0)}% | ${r.meetsBar ? 'yes' : 'no'}`);
  console.log(`\nWinner: ${result.winner ?? 'none met the bar'}`);
}
