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

test('OL-1: the Outcome lead can start only Spec, Eval, Plan and the Build pod, never its own judge', () => {
  assert.deepStrictEqual(allowedAgents('outcome-lead'), ['build-pod', 'eval', 'plan', 'spec']);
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
  fs.writeFileSync(path.join(dir, 'r.txt'), reply.replaceAll('{"verdict"', '{"nonce":"N1","verdict"'));
  const r = spawnSync('node', [judge, ...args, '--nonce', 'N1', '--prompt-file', path.join(dir, 'p.md'), '--fake-output', path.join(dir, 'r.txt')], { encoding: 'utf8' });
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
import { wilsonLower, parseUsage } from '../bakeoff/run.mjs';
// n tasks x r runs for one model, passing the first `pass` runs of every task.
const recs = (model, tasks, runs, pass, costUsd) => {
  const out = [];
  for (let t = 0; t < tasks; t++) for (let i = 0; i < runs; i++) out.push({ model, task: `t${t}`, run: i, pass: i < pass, costUsd, ms: 10 });
  return out;
};

test('the Wilson lower bound is honest about small samples', () => {
  assert.ok(Math.abs(wilsonLower(6, 6) - 0.61) < 0.01);
  assert.ok(wilsonLower(40, 40) > 0.9);
  assert.strictEqual(wilsonLower(0, 0), 0);
});

test('scoring picks the cheapest model whose lower bound clears the bar', () => {
  const s = score([...recs('a', 10, 4, 4, 0.02), ...recs('b', 10, 4, 4, 0.005), ...recs('c', 10, 4, 3, 0.001)], { bar: 0.9, minTasks: 10 });
  assert.strictEqual(s.winner, 'b');
  assert.strictEqual(s.rows.find((r) => r.model === 'c').meetsBar, false);
});

test('too few tasks is inconclusive: no winner, even at 100%', () => {
  const s = score(recs('a', 2, 3, 3, 0.01), { bar: 0.9, minTasks: 10 });
  assert.strictEqual(s.winner, null);
  assert.strictEqual(s.rows[0].conclusive, false);
  assert.match(s.reason, /Inconclusive/);
});

test('unknown cost is not ranked: it blocks a winner instead of losing to a known cost', () => {
  const s = score([...recs('x', 10, 4, 4, null), ...recs('y', 10, 4, 4, 0.5)], { bar: 0.9, minTasks: 10 });
  assert.strictEqual(s.winner, null);
  assert.match(s.reason, /Cannot rank on cost/);
});

test('infrastructure failures are kept out of the pass rate and can make a result inconclusive', () => {
  const rs = recs('a', 10, 4, 4, 0.01);
  for (const r of rs.slice(0, 8)) { r.invalid = true; r.pass = false; }
  const row = score(rs, { bar: 0.9, minTasks: 10 }).rows[0];
  assert.strictEqual(row.invalid, 8);
  assert.strictEqual(row.passRate, 1);
  assert.strictEqual(row.conclusive, false);
});

test('the harness runs the bundled tasks; editing tests fails the run, provider errors are invalid', () => {
  const r = spawnSync('node', [path.join(root, 'bakeoff/run.mjs'), '--models', 'fixture:good,fixture:bad,fixture:flaky,fixture:cheater,fixture:broken', '--runs', '2', '--json'], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  const s = JSON.parse(r.stdout);
  const row = (m) => s.rows.find((x) => x.model === m);
  assert.strictEqual(row('fixture:good').passRate, 1);
  assert.strictEqual(row('fixture:bad').passRate, 0);
  assert.strictEqual(row('fixture:flaky').passRate, 0.5);
  assert.strictEqual(row('fixture:cheater').passes, 0);
  assert.strictEqual(row('fixture:cheater').scopeViolations, 4);
  assert.strictEqual(row('fixture:broken').invalid, 4);
  assert.strictEqual(s.winner, null);
});

test('real model calls are refused without --live and PLAYBOOK_ALLOW_SPEND', () => {
  const r = spawnSync('node', [path.join(root, 'bakeoff/run.mjs'), '--models', 'claude:haiku'], { encoding: 'utf8', env: { ...process.env, PLAYBOOK_ALLOW_SPEND: '' } });
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /cost money/);
});

// ---------- spend: allocation and events ----------
import { allocate, validateEvent, record, report, readEvents, budgetLeft, passAtK, estimateCost, costOf } from '../tools/spend.mjs';
import { policy } from '../playbook/spend.mjs';

// A leaderboard row as the bake-off writes it: 10 tasks, `runs` runs each, `pass` of them passing.
const lbRow = (model, runs, pass, costPerRun) => {
  const perTask = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`t${i}`, { runs, passes: pass }]));
  const n = 10 * runs, c = 10 * pass;
  return { model, runs: n, passes: c, passRate: c / n, lowerBound: +wilsonLower(c, n).toFixed(4), perTask, costPerRun, conclusive: true };
};
const board = {
  seat: 'implementer',
  rows: [
    lbRow('claude:opus', 5, 5, 0.2),
    lbRow('claude:sonnet', 5, 5, 0.05),
    lbRow('claude:haiku', 5, 3, 0.01),
    lbRow('codex:default', 5, 5, null),
  ],
};

test('pass@k is the unbiased per-task estimate', () => {
  assert.strictEqual(passAtK(5, 5, 3), 1);
  assert.strictEqual(passAtK(5, 0, 3), 0);
  assert.ok(Math.abs(passAtK(5, 3, 3) - 1) < 1e-12);
  assert.ok(Math.abs(passAtK(5, 1, 3) - 0.6) < 1e-12);
  assert.strictEqual(passAtK(2, 1, 3), null);
});

test('SA-1: the allocator is deterministic', () => {
  const a = allocate({ seat: 'implementer', tier: 'low', board, budgetLeftUsd: 5 });
  assert.deepStrictEqual(allocate({ seat: 'implementer', tier: 'low', board, budgetLeftUsd: 5 }), a);
});

test('a cheap model retried until the tests pass can beat one stronger run, using measured pass@k', () => {
  const a = allocate({ seat: 'implementer', tier: 'low', board, budgetLeftUsd: 5 });
  assert.strictEqual(a.model, 'haiku');
  assert.strictEqual(a.strategy, `retry-${policy.retryK}`);
  assert.strictEqual(a.decision, 'allocate');
});

test('a task where the cheap model always fails is not rescued by retries', () => {
  const lumpy = { ...lbRow('claude:haiku', 5, 0, 0.01) };
  lumpy.perTask = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`t${i}`, { runs: 5, passes: i < 6 ? 5 : 0 }]));
  lumpy.passes = 30; lumpy.passRate = 0.6; lumpy.lowerBound = +wilsonLower(30, 50).toFixed(4);
  const a = allocate({ seat: 'implementer', tier: 'low', board: { seat: 'implementer', rows: [lumpy, lbRow('claude:sonnet', 5, 5, 0.05)] }, budgetLeftUsd: 5 });
  assert.strictEqual(a.model, 'sonnet');
});

test('retries are only offered where the repository\'s tests can pick the passing try', () => {
  const a = allocate({ seat: 'spec', tier: 'low', board: { ...board, seat: 'spec' }, budgetLeftUsd: 5 });
  assert.strictEqual(a.strategy, 'single');
});

test('MC-5: the allocator never goes below the risk tier\'s class', () => {
  assert.strictEqual(allocate({ seat: 'implementer', tier: 'medium', board, budgetLeftUsd: 5 }).model, 'sonnet');
  assert.strictEqual(allocate({ seat: 'implementer', tier: 'high', board, budgetLeftUsd: 5 }).model, 'opus');
});

test('a projected overrun pauses instead of downgrading', () => {
  const a = allocate({ seat: 'implementer', tier: 'high', board, budgetLeftUsd: 0.1, tasks: 4 });
  assert.strictEqual(a.decision, 'pause');
  assert.strictEqual(a.model, 'opus');
});

test('unknown cost or unknown budget asks the builder to confirm; bad numbers pause', () => {
  const none = allocate({ seat: 'implementer', tier: 'low', board: { seat: null, rows: [] }, budgetLeftUsd: 5 });
  assert.strictEqual(none.model, 'haiku');
  assert.strictEqual(none.projectedUsd, null);
  assert.strictEqual(none.decision, 'confirm');
  assert.strictEqual(allocate({ seat: 'implementer', tier: 'low', board }).decision, 'confirm');
  assert.strictEqual(allocate({ seat: 'implementer', tier: 'low', board, budgetLeftUsd: NaN }).decision, 'pause');
  assert.strictEqual(allocate({ seat: 'implementer', tier: 'low', board, budgetLeftUsd: 5, tasks: 0 }).decision, 'pause');
});

test('inconclusive bake-off rows are never chosen', () => {
  const rows = board.rows.map((r) => ({ ...r, conclusive: false }));
  assert.strictEqual(allocate({ seat: 'implementer', tier: 'low', board: { seat: 'implementer', rows }, budgetLeftUsd: 5 }).decision, 'confirm');
});

test('patient data never routes to a provider without an agreement', () => {
  const routes = { ...routing, seats: { ...routing.seats, implementer: { data: 'phi', providers: ['openai'] } } };
  assert.strictEqual(allocate({ seat: 'implementer', tier: 'low', board, routes, budgetLeftUsd: 5 }).decision, 'pause');
});

test('events are validated, deduplicated, and unknown cost stays unknown; budget left comes from the log', () => {
  assert.ok(validateEvent({ outcome: 'X' }).length > 0);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ev-')), 'events.jsonl');
  const base = { outcome: 'JAY-5', lane: 'l1', seat: 'implementer', runtime: 'claude', model: 'haiku', tokensIn: 100, tokensOut: 50, durationMs: 1000, commit: 'abc' };
  const first = record({ ...base, costUsd: 0.01, result: 'pass', runId: 'JAY-5:l1:implementer:1' }, file);
  record({ ...base, eventId: first.eventId, costUsd: 0.01, result: 'pass' }, file);
  record({ ...base, runtime: 'gemini', model: 'default', costUsd: null, result: 'fail' }, file);
  record({ kind: 'infra', outcome: 'JAY-5', lane: 'l1', item: 'sandbox', minutes: 30, infraUsd: null }, file);
  record({ kind: 'gate', outcome: 'JAY-5', lane: 'l1', gate: 'G1', requestedAt: '2026-12-01T10:00:00Z', decidedAt: '2026-12-01T12:30:00Z', decision: 'approved' }, file);
  fs.appendFileSync(file, 'not json\n');
  const r = report({ file });
  const o = r.byOutcome[0];
  assert.strictEqual(r.badLines, 1);
  assert.strictEqual(o.runs, 2);
  assert.deepStrictEqual(o.model, { reportedUsd: 0.01, estimatedUsd: 0, totalUsd: 0.01, unknownRuns: 1 });
  assert.deepStrictEqual(o.infra, { knownUsd: 0, unknownItems: 1, minutes: 30 });
  assert.strictEqual(o.people.waitH, 2.5);
  assert.deepStrictEqual(budgetLeft('JAY-5', { file }), { leftUsd: 4.99, upperBound: true, estimated: false });
  assert.ok(readEvents(file).events.every((e) => e.playbookVersion));
  assert.throws(() => record({ ...base, result: 'maybe' }, file));
  assert.throws(() => record({ ...base, result: 'pass', costUsd: -1 }, file));
});

import { build as ccBuild, sampleEvents } from '../tools/command-center.mjs';

test('Command Center export: every sample run is marked sample, and every seat has a pick', () => {
  const out = ccBuild({ sample: true });
  assert.ok(out.runs.rows.length > 0);
  assert.ok(out.runs.rows.every((r) => r.sample === true));
  assert.ok(out.runs.meta.some((m) => m.value.includes('Not real')));
  assert.strictEqual(out.seats.rows.length, agents.length);
  assert.ok(out.seats.rows.every((r) => r.model && ['allocate', 'confirm', 'pause'].includes(r.decision)));
});

test('Command Center export: real runs are not marked sample, unknown cost stays null, bad events are refused', () => {
  const [e] = sampleEvents();
  const real = { ...e, sample: undefined, costUsd: null };
  const out = ccBuild({ events: [real] });
  assert.strictEqual(out.runs.rows[0].sample, false);
  assert.strictEqual(out.runs.rows[0].costUsd, null);
  assert.throws(() => ccBuild({ events: [{ ...real, result: 'maybe' }] }));
});

// ---------- hardening from the security review ----------
const rawGuard = (stdin, env = {}) => spawnSync('node', [guard], { input: stdin, encoding: 'utf8', env: { ...process.env, ...env } }).status;

test('the guard fails closed on input it cannot read', () => {
  assert.strictEqual(rawGuard('not json'), 2);
  assert.strictEqual(rawGuard(''), 2);
});

test('merge, approval and force-push bypasses are blocked; quoted text is not', () => {
  const bash = (command) => runGuard({ tool_name: 'Bash', tool_input: { command }, cwd: root });
  for (const c of [
    'git --no-pager merge feature/x', 'git -c alias.m=merge m feature', 'git pull origin main', 'gh -R org/repo pr merge 12',
    'gh pr merge --auto 12', 'gh api -X PUT repos/o/r/pulls/7/merge', "gh api graphql -f query='mutation{mergePullRequest(input:{})}'",
    'gh pr review 7 --approve', 'git push --force origin lane/x', 'git push origin +lane/x', 'git push -f origin lane/x',
    'git push origin "main"', 'bash -c "git merge x"', 'eval git merge x', 'git push origin $(git branch --show-current)',
    'curl -X PUT https://api.github.com/repos/o/r/pulls/1/merge',
  ]) assert.strictEqual(bash(c), 2, c);
  for (const c of ['git commit -m "avoid git merge and gh pr merge"', 'git pull --rebase origin main', 'git push -u origin lane/x', 'bash -c "npm test"', 'gh pr view 7'])
    assert.strictEqual(bash(c), 0, c);
});

test('a bare push from main is blocked, from a lane branch it is not', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-'));
  const g = (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'base');
  const push = () => runGuard({ tool_name: 'Bash', tool_input: { command: 'git push' }, cwd: repo });
  assert.strictEqual(push(), 2);
  g('checkout', '-q', '-b', 'lane/x');
  assert.strictEqual(push(), 0);
  fs.rmSync(repo, { recursive: true, force: true });
});

function makeLane(files = ['src/**']) {
  const lane = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-'));
  fs.mkdirSync(path.join(lane, '.playbook'));
  fs.mkdirSync(path.join(lane, 'src'));
  fs.writeFileSync(path.join(lane, '.playbook/packet.json'), JSON.stringify({ files }));
  return lane;
}

test('a lane cannot write its own packet, the stop switch, or through a symlink', () => {
  const lane = makeLane();
  const write = (file) => runGuard({ tool_name: 'Write', tool_input: { file_path: path.join(lane, file) }, cwd: lane });
  assert.strictEqual(write('.playbook/packet.json'), 2);
  assert.strictEqual(write('.playbook/PAUSE'), 2);
  assert.strictEqual(write('.playbook/SPEC.md'), 0);
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'out-'));
  fs.symlinkSync(outsideDir, path.join(lane, 'src', 'link'));
  assert.strictEqual(write('src/link/x.js'), 2);
  fs.writeFileSync(path.join(lane, '.playbook/packet.json'), '{broken');
  assert.strictEqual(write('src/a.js'), 2);
  fs.rmSync(lane, { recursive: true, force: true });
  fs.rmSync(outsideDir, { recursive: true, force: true });
});

test('the stop switch pauses everything but reading; a lane session without its packet is blocked', () => {
  const lane = makeLane();
  fs.writeFileSync(path.join(lane, '.playbook/PAUSE'), 'incident');
  assert.strictEqual(runGuard({ tool_name: 'Bash', tool_input: { command: 'npm test' }, cwd: lane }), 2);
  assert.strictEqual(runGuard({ tool_name: 'Read', tool_input: { file_path: path.join(lane, 'src/a.js') }, cwd: lane }), 0);
  const flag = path.join(lane, 'global-pause');
  fs.writeFileSync(flag, 'x');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nolane-'));
  const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: dir });
  assert.strictEqual(rawGuard(input, { PLAYBOOK_PAUSE_FILE: flag }), 2);
  assert.strictEqual(rawGuard(input, { PLAYBOOK_LANE: '1' }), 2);
  assert.strictEqual(rawGuard(input), 0);
  fs.rmSync(lane, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('credential files are never read or written', () => {
  for (const f of ['.env', 'config/.env.local', '.ssh/id_ed25519', '.aws/credentials'])
    assert.strictEqual(runGuard({ tool_name: 'Read', tool_input: { file_path: path.join(os.tmpdir(), f) }, cwd: os.tmpdir() }), 2, f);
  assert.strictEqual(runGuard({ tool_name: 'Read', tool_input: { file_path: path.join(root, 'README.md') }, cwd: root }), 0);
});

const scope = path.join(root, 'plugin/scripts/scope.mjs');
test('the scope check catches shell writes outside the packet, and a changed packet', async () => {
  const lane = makeLane(['src/**']);
  const g = (...a) => spawnSync('git', ['-C', lane, ...a], { encoding: 'utf8' });
  g('init', '-q', '-b', 'lane/x');
  fs.writeFileSync(path.join(lane, '.gitignore'), '');
  const hook = (env = {}) => spawnSync('node', [scope], { input: JSON.stringify({ tool_name: 'Bash', cwd: lane }), encoding: 'utf8', env: { ...process.env, ...env } });
  fs.writeFileSync(path.join(lane, 'src/ok.js'), '1');
  fs.unlinkSync(path.join(lane, '.gitignore'));
  assert.strictEqual(hook().status, 0);
  fs.writeFileSync(path.join(lane, 'server.js'), 'sneaky');
  const r = hook();
  assert.strictEqual(r.status, 2);
  assert.match(r.stderr, /server\.js/);
  fs.unlinkSync(path.join(lane, 'server.js'));
  const { createHash } = await import('node:crypto');
  const sum = createHash('sha256').update(fs.readFileSync(path.join(lane, '.playbook/packet.json'))).digest('hex');
  assert.strictEqual(hook({ PLAYBOOK_PACKET_SHA256: sum }).status, 0);
  fs.writeFileSync(path.join(lane, '.playbook/packet.json'), JSON.stringify({ files: ['**'] }));
  assert.strictEqual(hook({ PLAYBOOK_PACKET_SHA256: sum }).status, 2);
  fs.rmSync(lane, { recursive: true, force: true });
});

test('at Verify, the branch diff is checked against the issued packet', () => {
  const lane = makeLane(['src/**']);
  const g = (...a) => spawnSync('git', ['-C', lane, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(lane, 'README'), 'x');
  g('add', 'README'); g('commit', '-qm', 'base');
  g('checkout', '-qb', 'lane/x');
  fs.writeFileSync(path.join(lane, 'src/a.js'), '1');
  g('add', 'src/a.js'); g('commit', '-qm', 'task');
  const issued = path.join(os.tmpdir(), `issued-${process.pid}.json`);
  fs.copyFileSync(path.join(lane, '.playbook/packet.json'), issued);
  const verify = () => spawnSync('node', [scope, '--root', lane, '--base', 'main', '--packet', issued], { encoding: 'utf8' });
  assert.strictEqual(verify().status, 0);
  fs.writeFileSync(path.join(lane, 'deploy.yml'), 'x');
  g('add', 'deploy.yml'); g('commit', '-qm', 'oops');
  const r = verify();
  assert.strictEqual(r.status, 1);
  assert.deepStrictEqual(JSON.parse(r.stdout).outside, ['deploy.yml']);
  fs.rmSync(lane, { recursive: true, force: true });
  fs.rmSync(issued);
});

test('the judge needs its nonce, refuses every builder family, and survives bad notes', () => {
  const both = ['--family', 'google', '--builder-family', 'anthropic,google'];
  assert.strictEqual(runJudge(both, '{"verdict":"PASS"}').code, 3);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'judge-'));
  fs.writeFileSync(path.join(dir, 'p.md'), 'diff');
  fs.writeFileSync(path.join(dir, 'r.txt'), '{"nonce":"WRONG","verdict":"PASS","notes":[],"evidence_missing":[]}');
  const spoof = spawnSync('node', [judge, ...cross, '--nonce', 'N1', '--prompt-file', path.join(dir, 'p.md'), '--fake-output', path.join(dir, 'r.txt')], { encoding: 'utf8' });
  assert.strictEqual(JSON.parse(spoof.stdout).verdict, 'NEEDS_HUMAN');
  fs.rmSync(dir, { recursive: true, force: true });
  assert.strictEqual(runJudge(cross, '{"verdict":"PASS","notes":[] } then {"verdict":"FAIL"}').out.verdict, 'NEEDS_HUMAN');
  assert.strictEqual(runJudge(cross, '{"verdict":"PASS_WITH_NOTES","notes":[null,"x",{"text":"style","blocking":false}],"evidence_missing":[]}').out.verdict, 'PASS_WITH_NOTES');
  assert.strictEqual(runJudge([...cross, '--model', '--yolo'], '{"verdict":"PASS"}').code, 3);
});

// ---------- collision check ----------
import { buildGraph, collisions } from '../tools/collisions.mjs';
test('the collision check finds same-file and import collisions from the code itself', () => {
  const g = buildGraph(path.join(root, 'examples/review-engine'));
  const dep = collisions(g, [{ id: 'L1', files: ['engine.js'] }, { id: 'L2', files: ['engine.test.js'] }]).collisions;
  assert.deepStrictEqual(dep.map((c) => c.kind), ['dependency']);
  const same = collisions(g, [{ id: 'L1', files: ['engine.js'] }, { id: 'L2', files: ['engine.js'] }]).collisions;
  assert.deepStrictEqual(same.map((c) => c.kind), ['same-file']);
  const none = collisions(buildGraph(root), [{ id: 'A', files: ['plugin/scripts/judge.mjs'] }, { id: 'B', files: ['bakeoff/tasks.mjs'] }]).collisions;
  assert.deepStrictEqual(none, []);
});

// ---------- cost estimates (spend control B1) ----------
import { prices } from '../playbook/prices.mjs';
test('cost is reported, else estimated from tokens and the price table, else unknown', () => {
  const p = prices.models['claude:sonnet'];
  assert.strictEqual(estimateCost({ runtime: 'claude', model: 'sonnet', tokensIn: 1e6, tokensOut: 1e5 }), +(p.inPerMTok + p.outPerMTok / 10).toFixed(6));
  assert.strictEqual(estimateCost({ runtime: 'gemini', model: 'default', tokensIn: 1000, tokensOut: 100 }), null, 'an unknown default means no guess');
  assert.strictEqual(estimateCost({ runtime: 'codex', model: 'default', tokensIn: 1e6, tokensOut: 1e5 }), estimateCost({ runtime: 'codex', model: 'gpt-6.2-sol', tokensIn: 1e6, tokensOut: 1e5 }), 'default resolves through its alias');
  assert.strictEqual(estimateCost({ runtime: 'gemini', model: 'gemini-3.1-pro-preview', tokensIn: 1e6, tokensOut: 0 }), prices.models['gemini:gemini-3.1-pro-preview'].inPerMTok);
  assert.strictEqual(estimateCost({ runtime: 'openai', model: 'nothing', tokensIn: 1, tokensOut: 1 }), null);
  assert.strictEqual(estimateCost({ runtime: 'claude', model: 'sonnet', tokensIn: null, tokensOut: 100 }), null, 'no tokens means no guess');
  assert.deepStrictEqual(costOf({ runtime: 'claude', model: 'sonnet', costUsd: 0.3, tokensIn: 1, tokensOut: 1 }), { usd: 0.3, source: 'reported' });
  assert.strictEqual(costOf({ runtime: 'claude', model: 'haiku', tokensIn: 20000, tokensOut: 2000 }).source, 'estimated');
  assert.strictEqual(costOf({ runtime: 'gemini', model: 'default', tokensIn: 20000, tokensOut: 2000 }).source, 'unknown');
  const fake = { aliases: {}, models: { 'codex:default': { inPerMTok: 1, outPerMTok: 2 } } };
  assert.strictEqual(estimateCost({ runtime: 'codex', model: 'default', tokensIn: 1e6, tokensOut: 1e6 }, fake), 3);
});

test('the report and the budget keep reported, estimated and unknown apart', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ev-')), 'events.jsonl');
  const base = { outcome: 'E-1', lane: 'l1', seat: 'implementer', durationMs: 1000, result: 'pass' };
  record({ ...base, runtime: 'claude', model: 'sonnet', costUsd: 0.5 }, file);
  record({ ...base, runtime: 'claude', model: 'haiku', tokensIn: 100000, tokensOut: 10000 }, file);
  record({ ...base, runtime: 'gemini', model: 'default', tokensIn: 1000, tokensOut: 100 }, file);
  const m = report({ file }).byOutcome[0].model;
  const haiku = estimateCost({ runtime: 'claude', model: 'haiku', tokensIn: 100000, tokensOut: 10000 });
  assert.deepStrictEqual(m, { reportedUsd: 0.5, estimatedUsd: haiku, totalUsd: +(0.5 + haiku).toFixed(6), unknownRuns: 1 });
  const left = budgetLeft('E-1', { file });
  assert.strictEqual(left.estimated, true);
  assert.strictEqual(left.upperBound, true);
});

test('the bake-off ranks a model on estimated cost and says so', () => {
  const rs = [];
  for (let t = 0; t < 10; t++) for (let i = 0; i < 4; i++) rs.push({ model: 'claude:haiku', task: `t${t}`, run: i, pass: true, costUsd: null, tokensIn: 40000, tokensOut: 4000, ms: 5 });
  const s = score(rs, { bar: 0.9, minTasks: 10 });
  assert.strictEqual(s.winner, 'claude:haiku');
  assert.strictEqual(s.rows[0].costSource, 'estimated');
  assert.ok(s.rows[0].costPerPass > 0);
});

test('token counts are read from each CLI\'s machine-readable output', () => {
  assert.deepStrictEqual(parseUsage('claude', JSON.stringify({ usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 3 } })), { tokensIn: 15, tokensOut: 3 });
  assert.deepStrictEqual(parseUsage('codex', '{"type":"x"}\n{"type":"turn.completed","usage":{"input_tokens":120,"output_tokens":30}}\n'), { tokensIn: 120, tokensOut: 30 });
  assert.deepStrictEqual(parseUsage('gemini', JSON.stringify({ stats: { models: { m: { tokens: { prompt: 50, candidates: 7 } } } } })), { tokensIn: 50, tokensOut: 7 });
  assert.deepStrictEqual(parseUsage('codex', 'not json'), { tokensIn: null, tokensOut: null });
});
