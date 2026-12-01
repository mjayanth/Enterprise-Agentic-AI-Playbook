// Shared lane helpers for the guard (before a tool call) and the scope check (after a shell call, and at Verify).
// A lane is a worktree with .playbook/packet.json at its root. The packet lists the files the lane may change.
// Agents may never write the packet: only Mission Control writes it, before the lane starts.
import fs from 'node:fs';
import path from 'node:path';

// Resolve a path through symlinks, using its nearest existing parent when the file does not exist yet.
export function real(p) {
  let cur = path.resolve(p);
  const tail = [];
  while (!fs.existsSync(cur)) {
    const up = path.dirname(cur);
    if (up === cur) break;
    tail.unshift(path.basename(cur));
    cur = up;
  }
  try { cur = fs.realpathSync(cur); } catch { /* keep as is */ }
  return path.join(cur, ...tail);
}

// The lane this directory belongs to: { base, packetPath } or null.
export function findLane(cwd) {
  let dir = real(cwd);
  for (;;) {
    const candidate = path.join(dir, '.playbook', 'packet.json');
    if (fs.existsSync(candidate)) return { base: dir, packetPath: candidate };
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

export function readPacket(packetPath) {
  const packet = JSON.parse(fs.readFileSync(packetPath, 'utf8'));
  if (!Array.isArray(packet.files) || !packet.files.every((f) => typeof f === 'string')) throw new Error('packet.files must be a list of paths');
  return packet;
}

const toRegex = (glob) => new RegExp('^' + glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*') + (glob.endsWith('/') ? '.*' : '') + '$');

// The only files under .playbook/ that agents may write. The packet and the stop switch are not among them.
const LANE_NOTES = /^\.playbook\/(SPEC|EVAL|PLAN|NOTES)\.md$/;

// May the lane change this worktree-relative path?
export function allowed(rel, packet) {
  if (LANE_NOTES.test(rel)) return true;
  if (rel === '.playbook' || rel.startsWith('.playbook/')) return false;
  return packet.files.some((glob) => toRegex(glob).test(rel));
}

// The stop switch: the file named by PLAYBOOK_PAUSE_FILE (one switch for every lane), or .playbook/PAUSE in this lane.
export function paused(lane) {
  const shared = process.env.PLAYBOOK_PAUSE_FILE;
  if (shared && fs.existsSync(shared)) return shared;
  const own = lane && path.join(lane.base, '.playbook', 'PAUSE');
  return own && fs.existsSync(own) ? own : null;
}
