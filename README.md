# Enterprise Agentic AI Playbook

**Anyone can build. Engineering makes it scale.**

A playbook for building with AI agents across a company, and the agents to run it. Every step runs as a loop with an exit test, a cap and a way back, so agents can try again cheaply and nothing ships on a single guess.

- **Read the playbook:** https://mjayanth.github.io/Enterprise-Agentic-AI-Playbook/
- **Run the agents:** this repository is a Claude Code plugin marketplace, and every agent is also written to `AGENTS.md` for Codex, Gemini and other runtimes.

## What is in it

| Path | What it is | Edit it? |
|---|---|---|
| `index.html` | The playbook page, served by GitHub Pages | Yes |
| `playbook/core.md` | Rules every agent follows: decision rights, approval table, verdicts, hard gates, evidence, data, write-back | Yes |
| `playbook/roster.mjs` | Each agent: what it reads, does, produces, may not do, hands to and writes back, plus its model class, tools, the agents it may call, and its checks | Yes |
| `playbook/routing.mjs` | Model routing: class to model per runtime, data class per seat, which vendors may hold patient data | Yes |
| `playbook/spend.mjs` | Budgets and the pass bar. People set these; agents never raise them | Yes |
| `tools/build.mjs` | Generates the agent files from the files above, and refuses to build a rule violation | Rarely |
| `tools/spend.mjs` | The allocator, the run-event log and the spend report | Rarely |
| `tools/command-center.mjs` | Exports the data Command Center shows | Rarely |
| `plugin/` | The Claude Code plugin: generated agents, the guard hook, the cross-vendor judge | Generated, except `scripts/` |
| `AGENTS.md` | The same agents for other runtimes | Generated |
| `bakeoff/` | Ranks models per seat on real tasks | Add tasks |
| `examples/review-engine/` | A small practice service the bake-off runs against | Swap for your own |
| `command-center/index.html` | Source of the Command Center dashboard, written for a Claude dashboard artifact | Optional |
| `tests/` | Static checks; no model calls | Add tests |

## Try it

Needs Node 20 or later. Nothing below calls a model or spends money.

```bash
npm test
```

```bash
npm run bakeoff -- --models fixture:good,fixture:cheapgood,fixture:flaky,fixture:bad --runs 2
```

```bash
node tools/spend.mjs allocate --seat implementer --tier medium
```

```bash
node tools/command-center.mjs export --sample
```

## Install the agents in Claude Code

```bash
claude plugin marketplace add mjayanth/Enterprise-Agentic-AI-Playbook
```

```bash
claude plugin install playbook@enterprise-agentic-ai-playbook
```

```bash
claude --agent playbook:mission-control
```

To give every builder in a company the same agents, add the marketplace to managed settings:

```json
{
  "extraKnownMarketplaces": {
    "enterprise-agentic-ai-playbook": { "source": { "source": "github", "repo": "mjayanth/Enterprise-Agentic-AI-Playbook" } }
  },
  "enabledPlugins": { "playbook@enterprise-agentic-ai-playbook": true }
}
```

## How work flows

1. **Mission Control** reads an outcome. The **Spend agent** projects its cost and suggests a model per seat; the builder approves.
2. For each agent it starts, Mission Control asks the allocator for a model: `node tools/spend.mjs allocate --seat <seat> --tier <tier> --budget-left <usd>`. A `pause` stops the run and goes to the builder.
3. Mission Control starts the **Outcome lead** in its own Paradev workspace with that model. The Outcome lead runs Spec, Eval and the Build pod, which starts one implementer per task.
4. Mission Control starts the **Verify panel** and the **Ship agent** itself, so the agent that builds never chooses the agent that judges it.
5. Every agent run is recorded with `node tools/spend.mjs record`. `npm run command-center` turns the log into Command Center's data.

## Models and spend

Agents ask for a class of model (cheap, mid, strong) and `playbook/routing.mjs` maps it to a model on each runtime. The allocator is plain code, so the same inputs always give the same answer. It:

1. keeps only vendors the seat allows, and only vendors with a business associate agreement if the seat handles patient data;
2. never goes below mid for medium risk, or below strong for high risk;
3. weighs one try of each model against three tries of a cheaper one;
4. picks the lowest cost per passed task that clears the pass bar (90%);
5. pauses when the projected cost exceeds the budget left ($5 per outcome by default), and never downgrades to fit.

To rank models on real work, run the bake-off live. It spends money, so it needs both a flag and an environment variable:

```bash
PLAYBOOK_ALLOW_SPEND=1 npm run bakeoff -- --live --models claude:haiku,claude:sonnet,codex:default,gemini:default --runs 3
```

Point the tasks in `bakeoff/tasks.mjs` at your own service to rank models on your own code.

## What is enforced, and what is only instructed

| Rule | Enforced by |
|---|---|
| Mission Control starts agents only through Paradev | It has no Agent tool |
| The Outcome lead cannot start its own Verify panel | Its tool list names only Spec, Eval and the Build pod |
| Leaf agents start nothing; judges write nothing | Tool lists, checked by the generator |
| No agent merges or pushes to main | Branch protection, which you must turn on. `plugin/scripts/guard.mjs` blocks it too, for Claude Code agents only |
| Build edits stay inside the packet | The guard hook, for Claude Code agents. Other runtimes are limited by their workspace |
| No agent touches production | No production credentials in any agent workspace, which you must keep true |
| Model choice respects risk, data class and budget | `tools/spend.mjs`, tested |
| Judges come from another vendor | `plugin/scripts/judge.mjs` refuses otherwise |
| Everything else an agent may not do | Instructions only |

## Status

The agents, allocator, guard, judge script, bake-off harness and Command Center export are built and pass their static checks. Not yet done:

- No agent has been dispatched through Paradev, and whether Paradev reports cost per run is unchecked.
- No live bake-off has run, so Codex and Gemini models are unset and behavioural checks are marked `not-run`.
- Whether `Agent(...)` accepts the `playbook:` prefix on plugin agents is unconfirmed; both forms are listed.

## License

Code under the [MIT License](LICENSE). The playbook text in `index.html` and `playbook/core.md` under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
