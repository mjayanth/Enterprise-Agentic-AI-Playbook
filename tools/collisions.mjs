#!/usr/bin/env node
// Deterministic collision check for the Plan step. It reads the code, not a search index, so two lanes
// cannot slip past each other because a retrieval missed a file.
//
//   node tools/collisions.mjs --root <repo> --lane L1=src/a.js,src/b.js --lane L2=src/c.js [--json]
//
// For each pair of lanes it reports:
//   same-file   both lanes change the same file             -> stack them into one lane
//   dependency  one lane changes a file the other's files import, directly or through other files
//                                                           -> stack them, or order them and re-run the later lane's cases
// Imports it cannot resolve (packages, dynamic paths) are listed as unresolved, never ignored.
// It reads JavaScript and TypeScript imports. Other languages need their own graph before they can rely on it.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CODE = /\.(m?js|cjs|jsx|tsx?|mts|cts)$/;
const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.next']);
const IMPORT_RE = [
  /\bimport\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g,
  /\bexport\s+[^'"]*?\s+from\s+['"]([^'"]+)['"]/g,
  /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g,
];

function walk(root, dir = root, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(root, p, out);
    else if (CODE.test(e.name)) out.push(path.relative(root, p).split(path.sep).join('/'));
  }
  return out;
}

function resolve(fromFile, spec, files) {
  if (!spec.startsWith('.')) return null; // a package or an alias: not this repository's file
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
  const tries = [base, ...['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx'].map((x) => base + x), ...['index.js', 'index.ts', 'index.mjs'].map((x) => base + '/' + x)];
  return tries.find((t) => files.has(t)) || undefined;
}

// The import graph of a repository: who imports whom, and what could not be resolved.
export function buildGraph(root) {
  const list = walk(root);
  const files = new Set(list);
  const importedBy = new Map(list.map((f) => [f, new Set()]));
  const unresolved = [];
  for (const f of list) {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    for (const re of IMPORT_RE) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(src))) {
        const target = resolve(f, m[1], files);
        if (target) importedBy.get(target).add(f);
        else if (target === undefined) unresolved.push({ file: f, spec: m[1] });
      }
    }
  }
  return { files, importedBy, unresolved };
}

// Every file whose behaviour can change when these files change: the files themselves and everything
// that imports them, directly or through other files.
export function reach(graph, changed) {
  const seen = new Set(changed);
  const queue = [...changed];
  while (queue.length) {
    const f = queue.shift();
    for (const up of graph.importedBy.get(f) || []) if (!seen.has(up)) { seen.add(up); queue.push(up); }
  }
  return seen;
}

export function collisions(graph, lanes) {
  const out = [];
  const missing = lanes.flatMap((l) => l.files.filter((f) => !graph.files.has(f) && CODE.test(f)).map((f) => ({ lane: l.id, file: f })));
  const reaches = new Map(lanes.map((l) => [l.id, reach(graph, l.files)]));
  for (let i = 0; i < lanes.length; i++) {
    for (let j = i + 1; j < lanes.length; j++) {
      const a = lanes[i], b = lanes[j];
      const same = a.files.filter((f) => b.files.includes(f));
      if (same.length) { out.push({ a: a.id, b: b.id, kind: 'same-file', files: same.sort(), action: 'Stack both into one lane.' }); continue; }
      const dep = [...new Set([...b.files.filter((f) => reaches.get(a.id).has(f)), ...a.files.filter((f) => reaches.get(b.id).has(f))])];
      if (dep.length) out.push({ a: a.id, b: b.id, kind: 'dependency', files: dep.sort(), action: 'Stack them, or merge them in order and re-run the later lane\'s cases on top.' });
    }
  }
  return { collisions: out, missing, unresolved: graph.unresolved };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--root');
  const root = path.resolve(at === -1 ? '.' : args[at + 1]);
  const lanes = [];
  args.forEach((a, i) => {
    if (a !== '--lane') return;
    const [id, list = ''] = String(args[i + 1]).split('=');
    lanes.push({ id, files: list.split(',').filter(Boolean) });
  });
  if (lanes.length < 2) { console.error('Use: --root <repo> --lane L1=a.js,b.js --lane L2=c.js'); process.exit(1); }
  const r = collisions(buildGraph(root), lanes);
  if (args.includes('--json')) console.log(JSON.stringify(r, null, 2));
  else {
    if (!r.collisions.length) console.log('No collisions between these lanes.');
    for (const c of r.collisions) console.log(`${c.kind}: ${c.a} and ${c.b} (${c.files.join(', ')}). ${c.action}`);
    if (r.missing.length) console.log(`Not in the repository yet (new files): ${r.missing.map((m) => `${m.lane}:${m.file}`).join(', ')}`);
    if (r.unresolved.length) console.log(`Imports not resolved, check by hand: ${r.unresolved.length}`);
  }
  process.exit(r.collisions.length ? 2 : 0);
}
