#!/usr/bin/env node
// PreToolUse guard for the playbook. Exit code 2 blocks the tool call.
// - No agent merges: blocks `git merge` and `gh pr merge`.
// - Nobody pushes straight to main or master.
// - Inside a lane, edits are limited to the files the packet lists (.playbook/packet.json).
// Branch protection on the remote is the real merge lock. This hook is a second line, inside the agent.
import fs from 'node:fs';
import path from 'node:path';

let input = {};
try { input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { process.exit(0); }
const tool = input.tool_name || '';
const ti = input.tool_input || {};
const cwd = input.cwd || process.cwd();

function block(reason) {
  process.stderr.write(`Blocked by the operating playbook: ${reason}\n`);
  process.exit(2);
}

function segments(cmd) {
  return String(cmd).split(/(?:&&|\|\||[;|\n])/).map((s) => s.trim()).filter(Boolean);
}

if (tool === 'Bash') {
  for (const seg of segments(ti.command || '')) {
    if (/(^|\s)git(\s+-C\s+\S+)?\s+merge(\s|$)/.test(seg)) block('merging is done by the builder, after review, never by an agent.');
    if (/(^|\s)gh\s+pr\s+merge(\s|$)/.test(seg)) block('merging is done by the builder, after review, never by an agent.');
    const tokens = seg.split(/\s+/);
    const g = tokens.indexOf('git');
    const p = g === -1 ? -1 : tokens.indexOf('push', g + 1);
    if (p !== -1) {
      const rest = tokens.slice(p + 1);
      const toMain = rest.some((t) => /^(main|master)$/.test(t) || /:(refs\/heads\/)?(main|master)$/.test(t) || /^refs\/heads\/(main|master)$/.test(t));
      if (toMain) block('pushing to main is not allowed. Push the lane branch and open a pull request.');
    }
  }
}

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
if (WRITE_TOOLS.has(tool)) {
  const target = ti.file_path || ti.notebook_path;
  if (target) {
    let dir = path.resolve(cwd);
    let packetPath = null;
    for (;;) {
      const candidate = path.join(dir, '.playbook', 'packet.json');
      if (fs.existsSync(candidate)) { packetPath = candidate; break; }
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
    if (packetPath) {
      const base = path.dirname(path.dirname(packetPath));
      const rel = path.relative(base, path.resolve(cwd, target)).split(path.sep).join('/');
      if (rel.startsWith('..')) block(`${target} is outside this lane's worktree.`);
      if (!rel.startsWith('.playbook/')) {
        let packet = {};
        try { packet = JSON.parse(fs.readFileSync(packetPath, 'utf8')); } catch { block('the packet file is unreadable, so no edit can be checked against it.'); }
        const files = Array.isArray(packet.files) ? packet.files : [];
        const toRegex = (glob) => new RegExp('^' + glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*') + (glob.endsWith('/') ? '.*' : '') + '$');
        if (!files.some((glob) => toRegex(glob).test(rel))) block(`${rel} is not in this lane's packet. Ask the Plan agent to change the packet.`);
      }
    }
  }
}

process.exit(0);
