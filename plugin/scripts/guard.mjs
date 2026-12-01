#!/usr/bin/env node
// PreToolUse guard for the playbook. Exit code 2 blocks the tool call. It fails closed: input it cannot read is blocked.
// - No agent merges or approves: blocks git merge, git pull without --rebase or --ff-only, gh pr merge, gh pr review --approve,
//   and merge calls through gh api or curl.
// - Nobody pushes to main or master, and nobody force-pushes.
// - Inside a lane, writes are limited to the packet's files. Agents can never write the packet or the stop switch.
// - A stop switch pauses every tool except reading: .playbook/PAUSE in the lane, or the file named by PLAYBOOK_PAUSE_FILE.
// - Credential files are never read.
// This hook runs only inside Claude Code. Branch protection, a token with no merge rights, and the diff check at Verify
// (scope.mjs --base) are the locks that hold for every runtime.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { findLane, readPacket, allowed, paused, real } from './lane.mjs';

function block(reason) {
  process.stderr.write(`Blocked by the playbook: ${reason}\n`);
  process.exit(2);
}

let input;
try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { block('the tool call could not be read, so it cannot be checked.'); }
if (!input || typeof input !== 'object') block('the tool call could not be read, so it cannot be checked.');
const tool = input.tool_name || '';
const ti = input.tool_input || {};
const cwd = input.cwd || process.cwd();
const lane = findLane(cwd);
const READ_ONLY = new Set(['Read', 'Grep', 'Glob', 'LS']);

// ---------- stop switch ----------
const stop = paused(lane);
if (stop && !READ_ONLY.has(tool)) block(`work is paused (${stop}). Wait for the incident lead to lift the pause.`);

// ---------- a lane session must have its packet ----------
if (process.env.PLAYBOOK_LANE && !lane && !READ_ONLY.has(tool)) block('this session was started as a lane, but its packet (.playbook/packet.json) is missing.');

// ---------- credential files ----------
const SECRET = /(^|\/)(\.env(\.[^/]*)?|\.netrc|\.npmrc|\.pypirc|id_[a-z0-9]+|[^/]*\.pem)$|\/\.(ssh|aws|gnupg|kube)\/|\/\.config\/gh\/|\/\.docker\/config\.json$/;
const isSecret = (p) => SECRET.test(real(path.resolve(cwd, p)).split(path.sep).join('/'));
if (tool === 'Read' && ti.file_path && isSecret(ti.file_path)) block('credential files are never read by an agent.');

// ---------- shell commands ----------
// Split a command line into segments of words, honouring quotes, so text inside a quoted message is not read as a command.
function parse(cmd) {
  const segs = [];
  let words = [], cur = '', q = null, has = false;
  const endWord = () => { if (has) words.push(cur); cur = ''; has = false; };
  const endSeg = () => { endWord(); if (words.length) segs.push(words); words = []; };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q) {
      if (c === q) q = null;
      else if (c === '\\' && q === '"' && i + 1 < cmd.length) cur += cmd[++i];
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') { q = c; has = true; continue; }
    if (c === '\\' && i + 1 < cmd.length) { cur += cmd[++i]; has = true; continue; }
    if (c === ';' || c === '\n' || c === '|' || c === '&' || c === '(' || c === ')') { endSeg(); continue; }
    if (/\s/.test(c)) { endWord(); continue; }
    cur += c; has = true;
  }
  if (q) block('the command has an unclosed quote, so it cannot be checked.');
  endSeg();
  return segs;
}

const WRAPPERS = new Set(['sudo', 'env', 'command', 'nohup', 'time', 'nice', 'exec', 'xargs', 'builtin']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish']);

function currentBranch() {
  const r = spawnSync('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}
const isMain = (ref) => /^(refs\/heads\/)?(main|master)$/.test(ref);

function checkGit(args) {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    const a = args[i];
    if (a === '-c') { if (/^alias\./i.test(args[i + 1] || '')) block('git aliases are not allowed inside agent commands.'); i += 2; continue; }
    if (a === '-C' || a === '--git-dir' || a === '--work-tree' || a === '--namespace') { i += 2; continue; }
    i += 1;
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (sub === 'merge') block('merging is done by a person (the outcome owner or the service owner) after review, never by an agent.');
  if (sub === 'pull' && !rest.some((a) => a === '--rebase' || a === '-r' || a === '--ff-only')) block('git pull merges. Use git pull --rebase or --ff-only.');
  if (sub === 'push') {
    if (rest.some((a) => /^(-f|--force|--force-with-lease(=.*)?|--force-if-includes|--mirror)$/.test(a) || (/^-[a-z]+$/.test(a) && a.includes('f')))) block('force-pushing is not allowed.');
    const pos = [];
    for (let k = 0; k < rest.length; k++) {
      const a = rest[k];
      if (a === '-o' || a === '--push-option' || a === '--repo') { k++; continue; }
      if (!a.startsWith('-')) pos.push(a);
    }
    const refspecs = pos.slice(1);
    if (refspecs.some((r) => r.startsWith('+'))) block('force-pushing is not allowed.');
    const dsts = refspecs.map((r) => (r.includes(':') ? r.split(':').pop() : r));
    if (dsts.some(isMain)) block('pushing to main is not allowed. Push the lane branch and open a pull request.');
    if (!refspecs.length || dsts.includes('HEAD')) {
      const b = currentBranch();
      if (b === null || isMain(b)) block('a push from main, or from a branch that cannot be read, is not allowed. Push the lane branch by name.');
    }
  }
}

function checkGh(args) {
  const words = args.filter((a) => !a.startsWith('-'));
  const pr = words.indexOf('pr');
  if (pr !== -1 && words[pr + 1] === 'merge') block('merging is done by a person (the outcome owner or the service owner) after review, never by an agent.');
  if (pr !== -1 && words[pr + 1] === 'review' && args.some((a) => a === '--approve' || a === '-a')) block('agents never approve pull requests.');
  if (words[0] === 'api') {
    const text = args.join(' ');
    if (/\/pulls\/[^/\s]+\/merge\b|\/merges\b/.test(text)) block('merging is done by a person after review, never by an agent through the API.');
    if (/mergePullRequest|enablePullRequestAutoMerge|mergeBranch|addPullRequestReview/.test(text)) block('merging or approving through the GraphQL API is not allowed.');
    if (/\/rulesets|\/branches\/[^/\s]+\/protection/.test(text) && /-X\s*(PUT|POST|PATCH|DELETE)|--method\s*(PUT|POST|PATCH|DELETE)/i.test(text)) block('branch protection is changed by people, not agents.');
  }
}

function checkSegment(words) {
  let w = words.slice();
  while (w.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]) || WRAPPERS.has(path.basename(w[0])))) w = w.slice(1);
  if (!w.length) return;
  const cmd = path.basename(w[0]);
  if ((SHELLS.has(cmd) && w.includes('-c')) || cmd === 'eval') {
    if (/\b(git|gh|curl)\b/.test(w.slice(1).join(' '))) block('git, gh and curl must be run directly, not through a nested shell or eval, so they can be checked.');
    return;
  }
  if (cmd === 'git') checkGit(w.slice(1));
  if (cmd === 'gh') checkGh(w.slice(1));
  if (cmd === 'curl' || cmd === 'wget') {
    const text = w.join(' ');
    if (/api\.github\.com/.test(text) && /\/merge\b|graphql/.test(text)) block('calls to the GitHub API that can merge are not allowed.');
  }
}

if (tool === 'Bash') {
  const command = String(ti.command || '');
  if (/\$\(|`/.test(command) && /\b(git|gh|curl)\b/.test(command)) block('git, gh and curl cannot be combined with command substitution, so they can be checked.');
  for (const seg of parse(command)) checkSegment(seg);
}

// ---------- file writes inside a lane ----------
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
if (WRITE_TOOLS.has(tool)) {
  const target = ti.file_path || ti.notebook_path;
  if (!target) block('a write without a file path cannot be checked.');
  if (isSecret(target)) block('credential files are never written by an agent.');
  if (lane) {
    const rel = path.relative(lane.base, real(path.resolve(cwd, target))).split(path.sep).join('/');
    if (rel.startsWith('..') || path.isAbsolute(rel)) block(`${target} is outside this lane's worktree.`);
    let packet;
    try { packet = readPacket(lane.packetPath); } catch (e) { block(`the packet cannot be read (${e.message}), so no write can be checked against it.`); }
    if (rel === '.playbook/packet.json') block('agents cannot change the packet. Ask Mission Control.');
    if (!allowed(rel, packet)) block(`${rel} is not in this lane's packet. Ask Mission Control to change the packet.`);
  }
}

process.exit(0);
