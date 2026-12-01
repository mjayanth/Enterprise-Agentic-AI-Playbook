#!/usr/bin/env node
// Generates every runtime file from the playbook source.
//   node tools/build.mjs          write the generated files
//   node tools/build.mjs --check  fail if any generated file is missing or out of date
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = (rel) => import(pathToFileURL(path.join(root, rel)).href);

const { plugin, agents } = await load('playbook/roster.mjs');
const routing = await load('playbook/routing.mjs');
const core = fs.readFileSync(path.join(root, 'playbook/core.md'), 'utf8').trim();
const picksFile = path.join(root, 'bakeoff/picks.json');
const picks = fs.existsSync(picksFile) ? JSON.parse(fs.readFileSync(picksFile, 'utf8')) : {};

// Frontmatter keys Claude Code documents for subagents. Unknown keys are silently ignored by the runtime,
// so emitting one would be a silent failure. The generator refuses instead.
const ALLOWED_KEYS = new Set(['name', 'description', 'tools', 'disallowedTools', 'model', 'permissionMode', 'maxTurns', 'hooks', 'isolation', 'effort', 'skills', 'mcpServers', 'memory', 'color']);
const WRITE_TOOLS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'];
const STAMP = '<!-- Generated from playbook/roster.mjs, playbook/routing.mjs and playbook/core.md. Do not edit. Edit the source and run npm run build. -->';

// Arguments default to the real source; tests pass altered copies to prove each rule fires.
export function validate(agentsIn = agents, routingIn = routing, picksIn = picks) {
  const agents = agentsIn;
  const routing = routingIn;
  const picks = picksIn;
  const errors = [];
  const names = new Set(agents.map((a) => a.name));
  if (names.size !== agents.length) errors.push('Agent names must be unique.');
  const required = ['name', 'title', 'step', 'class', 'description', 'tools', 'mayCall', 'reads', 'does', 'produces', 'mayNot', 'handsTo', 'writesBack', 'checks'];
  for (const a of agents) {
    for (const f of required) if (a[f] === undefined || a[f] === '') errors.push(`${a.name}: missing ${f}.`);
    if (!routing.classes[a.class]) errors.push(`${a.name}: unknown class ${a.class}.`);
    if (!routing.seats[a.name]) errors.push(`${a.name}: no routing seat.`);
    for (const t of a.mayCall || []) if (!names.has(t)) errors.push(`${a.name}: may call unknown agent ${t}.`);
    if ((a.mayCall || []).length === 0 && a.tools.includes('Agent')) errors.push(`${a.name}: a leaf agent must not have the Agent tool.`);
    if (!a.entry && (a.mayCall || []).length > 0 && !a.tools.includes('Agent')) errors.push(`${a.name}: may call agents but lacks the Agent tool.`);
    if (a.readOnly && a.tools.some((t) => WRITE_TOOLS.includes(t))) errors.push(`${a.name}: read-only agent has a file-writing tool.`);
    if (a.crossFamily && (routing.seats[a.name]?.providers || []).length < 2) errors.push(`${a.name}: a cross-family seat needs at least two providers.`);
  }
  for (const [seat, s] of Object.entries(routing.seats)) {
    if (!routing.dataClasses.includes(s.data)) errors.push(`${seat}: unknown data class ${s.data}.`);
    for (const p of s.providers) {
      if (!routing.providers[p]) errors.push(`${seat}: unknown provider ${p}.`);
      else if (s.data === 'phi' && routing.providers[p].baa !== true) errors.push(`${seat}: handles patient data but may route to ${p}, which has no business associate agreement on record.`);
    }
  }
  for (const [seat, pick] of Object.entries(picks)) {
    if (!routing.seats[seat]) { errors.push(`picks.json: unknown seat ${seat}.`); continue; }
    const provider = Object.entries(routing.providers).find(([, v]) => v.runtime === pick.runtime)?.[0];
    if (!provider || !routing.seats[seat].providers.includes(provider)) errors.push(`picks.json: ${seat} may not run on ${pick.runtime}.`);
  }
  return errors;
}

function claudeModel(a) {
  const pick = picks[a.name];
  if (pick && pick.runtime === 'claude' && pick.model) return pick.model;
  return routing.classes[a.class].claude;
}

function toolsLine(a) {
  // Mission Control dispatches through Paradev, so it gets no Agent tool at all.
  if (a.dispatch === 'paradev') return a.tools.filter((t) => t !== 'Agent').join(', ');
  if (a.entry && a.mayCall.length) {
    // An agent launched as the main session can restrict which agents it starts. Plugin agents may be
    // namespaced, so both the bare and the namespaced name are listed. A bare Agent tool would allow any.
    const names = a.mayCall.flatMap((n) => [n, `${plugin}:${n}`]);
    return [`Agent(${names.join(', ')})`, ...a.tools.filter((t) => t !== 'Agent')].join(', ');
  }
  return a.tools.join(', ');
}

function frontmatter(a) {
  const fm = { name: a.name, description: a.description, tools: toolsLine(a), model: claudeModel(a) };
  if (a.isolation) fm.isolation = a.isolation;
  for (const k of Object.keys(fm)) if (!ALLOWED_KEYS.has(k)) throw new Error(`${a.name}: frontmatter key ${k} is not a documented subagent field.`);
  const lines = Object.entries(fm).map(([k, v]) => `${k}: ${k === 'description' ? JSON.stringify(v) : v}`);
  return `---\n${lines.join('\n')}\n---`;
}

function routeLine(a) {
  const c = routing.classes[a.class];
  const pick = picks[a.name];
  const parts = Object.entries(c).map(([rt, m]) => `${rt}: ${m ?? 'not chosen yet'}`);
  return `Class **${a.class}** (${parts.join(', ')}).${pick ? ` Bake-off pick: ${pick.runtime} ${pick.model}.` : ' No bake-off pick yet.'} Data class: ${routing.seats[a.name].data}.`;
}

function agentBody(a, forRuntime) {
  const call = (n) => (forRuntime === 'claude' ? `\`${plugin}:${n}\`` : `\`${n}\``);
  const parts = [
    `# ${a.title}`,
    a.description,
    `Step: ${a.step}.`,
    `## Your job\n${a.does}`,
    `## Read first\n${a.reads}`,
    `## You produce\n${a.produces}`,
    `## You may not\n${a.mayNot}`,
    `## Hand to\n${a.handsTo}`,
    `## Write back\n${a.writesBack} Use the write-back format in the shared rules below.`,
  ];
  if (a.mayCall.length && a.dispatch === 'paradev') parts.push(`## Agents you dispatch through Paradev\n${a.mayCall.map((n) => `- ${call(n)}`).join('\n')}\n\nEach runs in a Paradev workspace with the model the allocator chose. Give each a bounded prompt: its role from this plugin or AGENTS.md, the outcome, the packet, and the completion envelope (SUPERSET_WORKER_DONE or SUPERSET_WORKER_BLOCKED). Mark a step done only after reading the envelope and checking its evidence.`);
  else if (a.mayCall.length) parts.push(`## Agents you may call\n${a.mayCall.map((n) => `- ${call(n)}`).join('\n')}\n\nCall them as tools, one task each, and give each the context it needs. They start with no memory of this conversation.`);
  if (a.crossFamily) parts.push('## Running on another model family\nWhen the Verify panel asks for a cross-family opinion, run:\n\n```bash\nnode "${CLAUDE_PLUGIN_ROOT}/scripts/judge.mjs" --family <openai|google|anthropic> --builder-family <family that built the lane> --prompt-file <file with the diff, spec and evals>\n```\n\nReturn its JSON unchanged. If it fails, say so and return NEEDS_HUMAN.');
  parts.push(`## Model\n${routeLine(a)}`);
  parts.push(`## Checks you are held to\n${a.checks.map((c) => `- ${c.id} (${c.kind === 'static' ? 'enforced' : 'behavioural, ' + (c.status || 'not-run')}): ${c.text}`).join('\n')}`);
  parts.push(`## Shared rules\n${core}`);
  return parts.join('\n\n');
}

function agentsMd() {
  const rows = agents.map((a) => {
    const c = routing.classes[a.class];
    return `| ${a.name} | ${a.step} | ${a.class} | ${routing.seats[a.name].data} | ${routing.seats[a.name].providers.join(', ')} | ${c.claude ?? '-'} | ${c.codex ?? 'default'} | ${c.gemini ?? 'default'} |`;
  });
  return [
    STAMP,
    '# Enterprise Agentic AI Playbook agents',
    'This file serves runtimes that read AGENTS.md, such as Codex CLI and Gemini CLI. Claude Code uses the plugin in plugin/ instead. Both are generated from the same source.',
    'To run one agent on another runtime, start the runtime in the repository and tell it which agent it is, for example: "Act as the implementer agent in AGENTS.md for task 3 of .playbook/packet.json."',
    '## Routing',
    '| Agent | Step | Class | Data | Allowed providers | Claude | Codex | Gemini |\n|---|---|---|---|---|---|---|---|\n' + rows.join('\n'),
    ...agents.map((a) => agentBody(a, 'other').replace(/^# /, '## Agent: ').replace(/\n## /g, '\n### ').replace(/\n### Shared rules\n[\s\S]*$/, '\n\nFollow the shared rules at the end of this file.')),
    `## Shared rules\n${core}`,
  ].join('\n\n') + '\n';
}

export function outputs() {
  const out = new Map();
  for (const a of agents) out.set(`plugin/agents/${a.name}.md`, `${frontmatter(a)}\n${STAMP}\n\n${agentBody(a, 'claude')}\n`);
  out.set('AGENTS.md', agentsMd());
  const resolved = Object.fromEntries(agents.map((a) => [a.name, { class: a.class, data: routing.seats[a.name].data, providers: routing.seats[a.name].providers, models: routing.classes[a.class], pick: picks[a.name] || null }]));
  out.set('plugin/routing.json', JSON.stringify({ providers: routing.providers, classes: routing.classes, riskFloor: routing.riskFloor, seats: resolved }, null, 2) + '\n');
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const errors = validate();
  if (errors.length) {
    console.error('The playbook source is invalid:\n- ' + errors.join('\n- '));
    process.exit(1);
  }
  const out = outputs();
  if (process.argv.includes('--check')) {
    const stale = [...out].filter(([rel, body]) => !fs.existsSync(path.join(root, rel)) || fs.readFileSync(path.join(root, rel), 'utf8') !== body).map(([rel]) => rel);
    const agentDir = path.join(root, 'plugin/agents');
    const extra = fs.existsSync(agentDir) ? fs.readdirSync(agentDir).filter((f) => !out.has(`plugin/agents/${f}`)).map((f) => `plugin/agents/${f}`) : [];
    if (stale.length || extra.length) {
      console.error('Generated files are out of date. Run npm run build.\n- ' + [...stale, ...extra.map((f) => f + ' (not in the roster)')].join('\n- '));
      process.exit(1);
    }
    console.log(`Generated files are current (${out.size} files).`);
  } else {
    const agentDir = path.join(root, 'plugin/agents');
    fs.mkdirSync(agentDir, { recursive: true });
    for (const f of fs.readdirSync(agentDir)) if (!out.has(`plugin/agents/${f}`)) fs.rmSync(path.join(agentDir, f));
    for (const [rel, body] of out) fs.writeFileSync(path.join(root, rel), body);
    console.log(`Wrote ${out.size} files.`);
  }
}
