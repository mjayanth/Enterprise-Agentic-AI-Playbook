#!/usr/bin/env node
// Scope check: did anything change outside the lane's packet?
//
// As a PostToolUse hook after every shell command (reads the hook JSON on stdin). The guard cannot see what a shell
// command writes (sed -i, >, tee, git apply), so this looks at the worktree afterwards. Exit code 2 tells the agent
// which files to put back. It fails closed: if git cannot be read inside a lane, it reports that.
//
// At Verify, for every runtime, with the packet Mission Control issued (not the lane's own copy):
//   node scope.mjs --root <worktree> --base <ref> --packet <issued packet.json>
// Exit 1 if the branch, compared with base, or the worktree touches any file outside the packet.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { findLane, readPacket, allowed } from './lane.mjs';

function git(root, args) {
  const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error((r.stderr || 'git failed').trim());
  return r.stdout;
}

// Files changed in the worktree, staged or not, including new untracked files.
export function worktreeChanges(root) {
  const parts = git(root, ['status', '--porcelain', '-z', '--untracked-files=all']).split('\0').filter(Boolean);
  const files = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    const status = p.slice(0, 2);
    files.push(p.slice(3));
    if (status.includes('R') || status.includes('C')) files.push(parts[++i]); // rename or copy: the original path follows
  }
  return files;
}

export function branchChanges(root, base) {
  return git(root, ['diff', '--name-only', '-z', `${base}...HEAD`]).split('\0').filter(Boolean);
}

// The packet and the stop switch live in the worktree but are written by Mission Control and the incident lead,
// not by the lane, so they are not lane changes. The packet is checked against its fingerprint instead.
const CONTROL = new Set(['.playbook/packet.json', '.playbook/PAUSE']);
export function outside(files, packet, { control = true } = {}) {
  return [...new Set(files)].filter((f) => !(control && CONTROL.has(f)) && !allowed(f, packet)).sort();
}

const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// Mission Control records the packet's sha256 in PLAYBOOK_PACKET_SHA256 when it starts the lane.
export function tampered(packetPath, expected = process.env.PLAYBOOK_PACKET_SHA256) {
  return Boolean(expected) && sha(packetPath) !== expected;
}

const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
const args = process.argv.slice(2);
if (isMain && args.includes('--base')) {
  const opt = (k) => { const i = args.indexOf(k); return i === -1 ? null : args[i + 1]; };
  const root = path.resolve(opt('--root') || '.');
  const packetPath = opt('--packet');
  try {
    if (!packetPath) throw new Error('--packet is required: use the packet Mission Control issued, not the lane\'s own copy');
    const packet = readPacket(packetPath);
    // Committed changes are judged strictly: a lane that commits its own packet is out of scope.
    const bad = [...new Set([...outside(branchChanges(root, opt('--base')), packet, { control: false }), ...outside(worktreeChanges(root), packet)])].sort();
    const lanePacket = path.join(root, '.playbook', 'packet.json');
    const packetChanged = fs.existsSync(lanePacket) && sha(lanePacket) !== sha(packetPath);
    const ok = bad.length === 0 && !packetChanged;
    console.log(JSON.stringify({ inScope: ok, outside: bad, packetChanged }, null, 2));
    process.exit(ok ? 0 : 1);
  } catch (e) {
    console.log(JSON.stringify({ inScope: false, error: e.message }, null, 2));
    process.exit(1);
  }
} else if (isMain) {
  let input;
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { process.stderr.write('Scope check: the hook input could not be read.\n'); process.exit(2); }
  const lane = findLane(input.cwd || process.cwd());
  if (!lane) process.exit(0);
  try {
    if (tampered(lane.packetPath)) {
      process.stderr.write('Scope check: the packet was changed inside the lane. Stop and tell Mission Control; only it may change the packet.\n');
      process.exit(2);
    }
    const bad = outside(worktreeChanges(lane.base), readPacket(lane.packetPath));
    if (bad.length) {
      process.stderr.write(`Scope check: these files changed outside this lane's packet. Put them back before doing anything else:\n- ${bad.join('\n- ')}\n`);
      process.exit(2);
    }
  } catch (e) {
    process.stderr.write(`Scope check: the lane could not be checked (${e.message}). Stop and tell Mission Control.\n`);
    process.exit(2);
  }
  process.exit(0);
}
