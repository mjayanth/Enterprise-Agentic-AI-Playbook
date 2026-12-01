#!/usr/bin/env node
// Runs one judge on a chosen model family through that family's command-line tool, and returns a verdict as JSON.
// This is how the Verify panel gets a judge from a different family than the builder.
//
//   node judge.mjs --family openai --builder-family anthropic --prompt-file review.md [--model <id>]
//   node judge.mjs ... --fake-output reply.txt     use a saved reply instead of calling a model (for tests)
//
// The real calls (codex exec, gemini -p, claude -p) have not been run from this script yet.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];

const RUNTIMES = { anthropic: 'claude', openai: 'codex', google: 'gemini' };
const VERDICTS = ['PASS', 'PASS_WITH_NOTES', 'FAIL', 'NEEDS_HUMAN'];

function out(obj, code = 0) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
  process.exit(code);
}

if (!RUNTIMES[args.family]) out({ verdict: 'NEEDS_HUMAN', reason: `unknown family ${args.family}` }, 3);
if (!args['builder-family']) out({ verdict: 'NEEDS_HUMAN', reason: 'the builder family is required, so the judge can be from a different one' }, 3);
if (args.family === args['builder-family']) out({ verdict: 'NEEDS_HUMAN', reason: 'a cross-family judge must come from a different model family than the builder' }, 3);
if (!args['prompt-file'] || !fs.existsSync(args['prompt-file'])) out({ verdict: 'NEEDS_HUMAN', reason: 'prompt file missing' }, 3);

const RUBRIC = `You are an independent judge. You did not build this change. Judge it only against the spec and evals given.
Rules:
- If any evidence is missing, or was produced on a different commit than the one under review, list it in evidence_missing. The verdict then cannot be PASS or PASS_WITH_NOTES.
- A note is blocking if it concerns safety, a change outside the spec, missing evidence or a failing case.
- If you are unsure, return NEEDS_HUMAN.
Reply with only one JSON object and nothing else:
{"verdict":"PASS|PASS_WITH_NOTES|FAIL|NEEDS_HUMAN","notes":[{"text":"...","blocking":true}],"evidence_missing":["..."]}

`;
const prompt = RUBRIC + fs.readFileSync(args['prompt-file'], 'utf8');

let raw;
if (args['fake-output']) {
  raw = fs.readFileSync(args['fake-output'], 'utf8');
} else {
  const rt = RUNTIMES[args.family];
  const m = args.model ? (rt === 'claude' ? ['--model', args.model] : ['-m', args.model]) : [];
  const argv = rt === 'codex' ? ['exec', '-s', 'read-only', '--skip-git-repo-check', ...m, prompt] : rt === 'gemini' ? [...m, '-p', prompt] : ['-p', ...m, prompt];
  const r = spawnSync(rt, argv, { encoding: 'utf8', timeout: 10 * 60 * 1000, maxBuffer: 32 * 1024 * 1024 });
  if (r.error || r.status !== 0) out({ verdict: 'NEEDS_HUMAN', reason: `${rt} failed: ${r.error?.message || (r.stderr || '').slice(0, 400)}` }, 0);
  raw = r.stdout;
}

function lastJson(text) {
  const end = text.lastIndexOf('}');
  if (end === -1) return null;
  for (let i = text.lastIndexOf('{', end); i >= 0; i = i === 0 ? -1 : text.lastIndexOf('{', i - 1)) {
    try {
      const v = JSON.parse(text.slice(i, end + 1));
      if (v && typeof v === 'object' && 'verdict' in v) return v;
    } catch { /* keep looking */ }
  }
  return null;
}

const v = lastJson(raw || '');
if (!v || !VERDICTS.includes(v.verdict)) out({ family: args.family, model: args.model || 'default', verdict: 'NEEDS_HUMAN', reason: 'the judge reply had no valid verdict' });

const notes = Array.isArray(v.notes) ? v.notes.map((n) => ({ text: String(n.text || ''), blocking: n.blocking !== false })) : [];
const missing = Array.isArray(v.evidence_missing) ? v.evidence_missing.map(String).filter(Boolean) : [];
let verdict = v.verdict;
const downgraded = [];
if (missing.length && (verdict === 'PASS' || verdict === 'PASS_WITH_NOTES')) { verdict = 'FAIL'; downgraded.push('evidence missing'); }
if (verdict === 'PASS_WITH_NOTES' && notes.some((n) => n.blocking)) { verdict = 'FAIL'; downgraded.push('blocking note'); }

out({ family: args.family, model: args.model || 'default', verdict, notes, evidence_missing: missing, downgraded_because: downgraded });
