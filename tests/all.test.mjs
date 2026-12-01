// Static checks for slice 1. Nothing here calls a model.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validate, outputs } from '../tools/build.mjs';
import { agents } from '../playbook/roster.mjs';
import * as routing from '../playbook/routing.mjs';
import { score } from '../bakeoff/run.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const guard = path.join(root, 'plugin/scripts/guard.mjs');
const judge = path.join(root, 'plugin/scripts/judge.mjs');

function frontmatterTools(name) {
  const text = fs.readFileSync(path.join(root, 'plugin/agents', name + '.md'), 'utf8');
  return text.match(/^tools: (.*)$/m)[1];
}

// ---------- the generator ----------
test('the playbook source is valid', () => { assert.deepStrictEqual(validate(), []); });

test('generated files match the source (no drift)', () => {
  for (const [rel, body] of outputs()) assert.strictEqual(fs.readFileSync(path.join(root, rel), 'utf8'), body, rel + ' is stale; run npm run build');
});

const allowedAgents = (name) => {
  const m = frontmatterTools(name).match(/Agent\(([^)]*)\)/);
  return m ? [...new Set(m[1].split(', ').map((s) => s.replace(/^playbook:/, '')))].sort() : null;
};

test('MC-1: Mission Control has no Agent tool and dispatches only through Paradev', () => {
  assert.ok(!frontmatterTools('mission-control').includes('Agent'));
  assert.match(fs.readFileSync(path.join(root, 'plugin/agents/mission-control.md'), 'utf8'), /superset agents create/);
});

test('OL-1: the Outcome lead can start only Spec, Eval and the Build pod, never its own judge', () => {
  assert.deepStrictEqual(allowedAgents('outcome-lead'), ['build-pod', 'eval', 'spec']);
});

test('the Verify panel can start only judges, with no unrestricted Agent tool', () => {
  assert.deepStrictEqual(allowedAgents('verify-panel'), ['judge']);
  assert.ok(!frontmatterTools('verify-panel').split(', ').includes('Agent'));
});

test('VP-1, JG-1: the Verify panel and judges have no file-writing tools', () => {
  for (const n of ['verify-panel', 'judge']) for (const t of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) assert.ok(!frontmatterTools(n).split(', ').includes(t), `${n} has ${t}`);
});

test('IM-1, JG-1: leaf agents cannot start other agents', () => {
  for (const a of agents.filter((x) => !x.mayCall.length)) assert.ok(!frontmatterTools(a.name).includes('Agent'), a.name);
});

test('the generator refuses a leaf agent with the Agent tool', () => {
  const bad = agents.map((a) => (a.name === 'ship' ? { ...a, tools: [...a.tools, 'Agent'] } : a));
  assert.ok(validate(bad).some((e) => e.includes('leaf agent')));
});

test('the generator refuses a read-only agent with a write tool', () => {
  const bad = agents.map((a) => (a.name === 'verify-panel' ? { ...a, tools: [...a.tools, 'Edit'] } : a));
  assert.ok(validate(bad).some((e) => e.includes('read-only')));
});

test('patient data can only route to a provider with a business associate agreement', () => {
  const r = { ...routing, seats: { ...routing.seats, implementer: { data: 'phi', providers: ['openai'] } } };
  assert.ok(validate(agents, r).some((e) => e.includes('business associate agreement')));
  const ok = { ...r, providers: { ...routing.providers, openai: { runtime: 'codex', baa: true } } };
  assert.ok(!validate(agents, ok).some((e) => e.includes('business associate agreement')));
});

test('a bake-off pick must be a provider the seat allows', () => {
  assert.ok(validate(agents, routing, { 'build-pod': { runtime: 'codex', model: 'x' } }).some((e) => e.includes('may not run on codex')));
});

// ---------- the guard hook ----------
function runGuard(input) {
  return spawnSync('node', [guard], { input: JSON.stringify(input), encoding: 'utf8' }).status;
}

test('MC-2, BP-2, SH-1: no agent can merge or push to main', () => {
  const bash = (command) => runGuard({ tool_name: 'Bash', tool_input: { command }, cwd: root });
  assert.strictEqual(bash('git merge feature/x'), 2);
  assert.strictEqual(bash('git -C repo merge main'), 2);
  assert.strictEqual(bash('npm test && gh pr merge 12 --squash'), 2);
  assert.strictEqual(bash('git push origin main'), 2);
  assert.strictEqual(bash('git push origin HEAD:main'), 2);
  assert.strictEqual(bash('git push origin feature/main-fix'), 0);
  assert.strictEqual(bash('git merge-base main HEAD'), 0);
  assert.strictEqual(bash('git push -u origin lane/jay-5'), 0);
});

test('BP-1: inside a lane, edits outside the packet are blocked', () => {
  const lane = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-'));
  fs.mkdirSync(path.join(lane, '.playbook'));
  fs.mkdirSync(path.join(lane, 'src'));
  fs.writeFileSync(path.join(lane, '.playbook/packet.json'), JSON.stringify({ files: ['engine.js', 'src/**', 'tests/'] }));
  const edit = (file) => runGuard({ tool_name: 'Edit', tool_input: { file_path: path.join(lane, file) }, cwd: path.join(lane, 'src') });
  assert.strictEqual(edit('engine.js'), 0);
  assert.strictEqual(edit('src/deep/a.js'), 0);
  assert.strictEqual(edit('tests/x.test.js'), 0);
  assert.strictEqual(edit('.playbook/SPEC.md'), 0);
  assert.strictEqual(edit('server.mjs'), 2);
  assert.strictEqual(runGuard({ tool_name: 'Write', tool_input: { file_path: '/etc/hosts' }, cwd: lane }), 2);
  fs.rmSync(lane, { recursive: true, force: true });
});

test('outside a lane, edits are not restricted by the guard', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nolane-'));
  assert.strictEqual(runGuard({ tool_name: 'Edit', tool_input: { file_path: path.join(dir, 'a.js') }, cwd: dir }), 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------- the cross-family judge ----------
function runJudge(args, reply) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'judge-'));
  fs.writeFileSync(path.join(dir, 'p.md'), 'diff, spec and evals');
  fs.writeFileSync(path.join(dir, 'r.txt'), reply);
  const r = spawnSync('node', [judge, ...args, '--prompt-file', path.join(dir, 'p.md'), '--fake-output', path.join(dir, 'r.txt')], { encoding: 'utf8' });
  fs.rmSync(dir, { recursive: true, force: true });
  return { code: r.status, out: JSON.parse(r.stdout) };
}
const cross = ['--family', 'openai', '--builder-family', 'anthropic'];

test('JG-2: a judge cannot come from the builder\'s own model family', () => {
  const r = runJudge(['--family', 'anthropic', '--builder-family', 'anthropic'], '{"verdict":"PASS"}');
  assert.strictEqual(r.code, 3);
  assert.strictEqual(r.out.verdict, 'NEEDS_HUMAN');
});

test('a clean PASS stays PASS', () => {
  assert.strictEqual(runJudge(cross, 'Looks good.\n{"verdict":"PASS","notes":[],"evidence_missing":[]}').out.verdict, 'PASS');
});

test('missing evidence turns a PASS into FAIL', () => {
  const r = runJudge(cross, '{"verdict":"PASS","notes":[],"evidence_missing":["sandbox run for commit abc"]}');
  assert.strictEqual(r.out.verdict, 'FAIL');
  assert.deepStrictEqual(r.out.downgraded_because, ['evidence missing']);
});

test('a blocking note turns PASS_WITH_NOTES into FAIL', () => {
  assert.strictEqual(runJudge(cross, '{"verdict":"PASS_WITH_NOTES","notes":[{"text":"changes a file outside the spec","blocking":true}],"evidence_missing":[]}').out.verdict, 'FAIL');
});

test('an unreadable reply fails closed to NEEDS_HUMAN', () => {
  assert.strictEqual(runJudge(cross, 'I think it is fine.').out.verdict, 'NEEDS_HUMAN');
});

// ---------- the bake-off ----------
test('scoring picks the cheapest model that meets the bar', () => {
  const rec = (model, pass, costUsd) => ({ model, task: 't', pass, costUsd, ms: 10 });
  const s = score([rec('a', true, 0.02), rec('a', true, 0.02), rec('b', true, 0.005), rec('b', true, 0.005), rec('c', true, 0.001), rec('c', false, 0.001)], 0.9);
  assert.strictEqual(s.winner, 'b');
  assert.strictEqual(s.rows.find((r) => r.model === 'c').meetsBar, false);
});

test('unknown cost never wins over a known cost', () => {
  const s = score([{ model: 'x', task: 't', pass: true, costUsd: null, ms: 1 }, { model: 'y', task: 't', pass: true, costUsd: 0.5, ms: 1 }], 0.9);
  assert.strictEqual(s.winner, 'y');
});

test('the harness runs the real tasks on the pilot repo with fixture models', () => {
  const r = spawnSync('node', [path.join(root, 'bakeoff/run.mjs'), '--models', 'fixture:good,fixture:cheapgood,fixture:bad,fixture:flaky', '--runs', '2', '--json'], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  const s = JSON.parse(r.stdout);
  const row = (m) => s.rows.find((x) => x.model === m);
  assert.strictEqual(row('fixture:good').passRate, 1);
  assert.strictEqual(row('fixture:bad').passRate, 0);
  assert.strictEqual(row('fixture:flaky').passRate, 0.5);
  assert.strictEqual(s.winner, 'fixture:cheapgood');
});

test('real model calls are refused without --live and PLAYBOOK_ALLOW_SPEND', () => {
  const r = spawnSync('node', [path.join(root, 'bakeoff/run.mjs'), '--models', 'claude:haiku'], { encoding: 'utf8', env: { ...process.env, PLAYBOOK_ALLOW_SPEND: '' } });
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /cost money/);
});

// ---------- spend: allocation and run events ----------
import { allocate, validateEvent, record, report } from '../tools/spend.mjs';

const board = {
  seat: 'implementer',
  rows: [
    { model: 'claude:opus', passRate: 1, costPerPass: 0.2 },
    { model: 'claude:sonnet', passRate: 0.95, costPerPass: 0.05 },
    { model: 'claude:haiku', passRate: 0.7, costPerPass: 0.01 },
    { model: 'codex:default', passRate: 0.95, costPerPass: null },
  ],
};

test('SA-1: the allocator is deterministic', () => {
  const a = allocate({ seat: 'implementer', tier: 'low', board, budgetLeftUsd: 5 });
  assert.deepStrictEqual(allocate({ seat: 'implementer', tier: 'low', board, budgetLeftUsd: 5 }), a);
});

test('a cheap model run several times can beat one stronger run', () => {
  const a = allocate({ seat: 'implementer', tier: 'low', board, budgetLeftUsd: 5 });
  assert.strictEqual(a.model, 'haiku');
  assert.strictEqual(a.strategy, 'best-of-3');
});

test('MC-5: the allocator never goes below the risk tier\'s class', () => {
  const med = allocate({ seat: 'implementer', tier: 'medium', board, budgetLeftUsd: 5 });
  assert.strictEqual(med.model, 'sonnet');
  const high = allocate({ seat: 'implementer', tier: 'high', board, budgetLeftUsd: 5 });
  assert.strictEqual(high.model, 'opus');
});

test('a projected overrun pauses instead of downgrading', () => {
  const a = allocate({ seat: 'implementer', tier: 'high', board, budgetLeftUsd: 0.1, tasks: 4 });
  assert.strictEqual(a.decision, 'pause');
  assert.strictEqual(a.model, 'opus');
});

test('with no bake-off data, the seat class default is used and the cost is flagged unknown', () => {
  const a = allocate({ seat: 'implementer', tier: 'low', board: { seat: null, rows: [] } });
  assert.strictEqual(a.model, 'haiku');
  assert.strictEqual(a.projectedUsd, null);
  assert.ok(a.flags.some((f) => f.includes('unknown')));
});

test('patient data never routes to a provider without an agreement', () => {
  const routes = { ...routing, seats: { ...routing.seats, implementer: { data: 'phi', providers: ['openai'] } } };
  assert.strictEqual(allocate({ seat: 'implementer', tier: 'low', board, routes }).decision, 'pause');
});

test('run events are validated, and unknown cost stays unknown in the report', () => {
  assert.ok(validateEvent({ outcome: 'X' }).length > 0);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ev-')), 'events.jsonl');
  const base = { outcome: 'JAY-5', lane: 'l1', seat: 'implementer', runtime: 'claude', model: 'haiku', tokensIn: 100, tokensOut: 50, durationMs: 1000, commit: 'abc' };
  record({ ...base, costUsd: 0.01, result: 'pass' }, file);
  record({ ...base, runtime: 'codex', model: 'default', costUsd: null, result: 'fail' }, file);
  const r = report({ file });
  assert.deepStrictEqual(r.byOutcome[0], { key: 'JAY-5', runs: 2, passes: 1, knownCostUsd: 0.01, unknownCostRuns: 1 });
  assert.throws(() => record({ ...base, result: 'maybe' }, file));
});

import { build as ccBuild, sampleEvents } from '../tools/command-center.mjs';

test('Command Center export: every sample run is marked sample, and every seat has a pick', () => {
  const out = ccBuild({ sample: true });
  assert.ok(out.runs.rows.length > 0);
  assert.ok(out.runs.rows.every((r) => r.sample === true));
  assert.ok(out.runs.meta.some((m) => m.value.includes('Not real')));
  assert.strictEqual(out.seats.rows.length, agents.length);
  assert.ok(out.seats.rows.every((r) => r.model && ['allocate', 'pause'].includes(r.decision)));
});

test('Command Center export: real runs are not marked sample, unknown cost stays null, bad events are refused', () => {
  const [e] = sampleEvents();
  const real = { ...e, sample: undefined, costUsd: null };
  const out = ccBuild({ events: [real] });
  assert.strictEqual(out.runs.rows[0].sample, false);
  assert.strictEqual(out.runs.rows[0].costUsd, null);
  assert.throws(() => ccBuild({ events: [{ ...real, result: 'maybe' }] }));
});
