# Enterprise Agentic AI Playbook

**Anyone can build. Engineering makes it scale.**

A playbook for building with AI agents across a company, and the agents to run it. Every step runs as a loop with an exit test, a cap and a way back, so agents can try again cheaply and nothing ships on a single guess.

- **Read the playbook:** https://mjayanth.github.io/Enterprise-Agentic-AI-Playbook/
- **New here:** start with the [Start here](https://mjayanth.github.io/Enterprise-Agentic-AI-Playbook/#start) section, or the [architecture diagram](https://mjayanth.github.io/Enterprise-Agentic-AI-Playbook/architecture.html).
- **First outcome:** copy [templates/first-outcome.md](templates/first-outcome.md) into a Linear issue, and write cases with [templates/golden-cases.md](templates/golden-cases.md).
- **Run the agents:** this repository is a Claude Code plugin marketplace, and every agent is also written to `AGENTS.md` for Codex, Gemini and other runtimes.

## What is in it

| Path | What it is | Edit it? |
|---|---|---|
| `index.html` | The playbook page, served by GitHub Pages | Yes |
| `architecture.html` | One-page architecture diagram, made with Archify | Regenerate |
| `templates/` | The first-outcome and golden-case templates for outcome owners | Yes |
| `playbook/core.md` | Rules every agent follows: decision rights, approval table, verdicts, hard gates, evidence, data, write-back | Yes |
| `playbook/roster.mjs` | Each agent: what it reads, does, produces, may not do, hands to and writes back, plus its model class, tools, the agents it may call, and its checks | Yes |
| `playbook/routing.mjs` | Model routing: class to model per runtime, data class per seat, which vendors may hold patient data | Yes |
| `playbook/spend.mjs` | Budgets and the pass bar. People set these; agents never raise them | Yes |
| `playbook/prices.mjs` | Prices per model, used to estimate cost from tokens when a runtime reports none | Yes, keep current |
| `tools/build.mjs` | Generates the agent files from the files above, and refuses to build a rule violation | Rarely |
| `tools/spend.mjs` | The allocator, the event log (runs, infra, gates) and the spend report | Rarely |
| `tools/collisions.mjs` | Collision check from the code's import graph, used at Plan | Rarely |
| `tools/command-center.mjs` | Exports the data Command Center shows | Rarely |
| `plugin/` | The Claude Code plugin: generated agents, the guard and scope hooks, the cross-vendor judge | Generated, except `scripts/` |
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
node tools/spend.mjs allocate --seat implementer --tier medium --outcome DEMO-1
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

To give every outcome owner in a company the same agents, add the marketplace to managed settings:

```json
{
  "extraKnownMarketplaces": {
    "enterprise-agentic-ai-playbook": { "source": { "source": "github", "repo": "mjayanth/Enterprise-Agentic-AI-Playbook" } }
  },
  "enabledPlugins": { "playbook@enterprise-agentic-ai-playbook": true }
}
```

## How work flows

1. **Mission Control** reads an outcome. The **Spend agent** projects its cost and suggests a model per seat; the outcome owner approves.
2. The Plan agent proposes lanes. Mission Control runs `node tools/collisions.mjs` on them and every lane in flight, stacks any that collide, and writes each lane's packet. Agents can never write the packet.
3. For each agent it starts, Mission Control asks the allocator for a model: `node tools/spend.mjs allocate --seat <seat> --tier <tier> --outcome <id>`, which reads the budget left from the event log. `confirm` means the cost is unknown and the outcome owner must say yes; `pause` stops the run.
4. Mission Control starts the **Outcome lead** in its own Paradev workspace with that model. The Outcome lead runs Spec, Eval and the Build pod, which starts one implementer per task.
5. Mission Control starts the **Verify panel** and the **Ship agent** itself, so the agent that builds never chooses the agent that judges it.
6. Every agent run is recorded with `node tools/spend.mjs record`. `npm run command-center` turns the log into Command Center's data.

## Models and spend

Agents ask for a class of model (cheap, mid, strong) and `playbook/routing.mjs` maps it to a model on each runtime. The allocator is plain code, so the same inputs always give the same answer. It:

1. keeps only vendors the seat allows, and only vendors with a business associate agreement if the seat handles patient data;
2. never goes below mid for medium risk, or below strong for high risk;
3. uses only bake-off results that are conclusive: at least 10 tasks, and a 95% lower bound on the pass rate that clears the bar (90%);
4. for seats whose tries the repository's tests can tell apart (the implementer), also weighs retrying a cheaper model, using pass@3 measured task by task;
5. picks the lowest cost per passed task, and asks the outcome owner to confirm when the cost or the budget left is unknown;
6. pauses when the projected cost exceeds the model budget left ($5 per outcome by default), and never downgrades to fit.

The budget covers model tokens. Sandbox minutes, CI minutes and the time gates wait on people are recorded as `infra` and `gate` events and reported beside it.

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
| Build edits stay inside the packet | Claude Code: the guard before each write and `plugin/scripts/scope.mjs` after every shell command. Every runtime: `scope.mjs --base` at Verify, against the packet Mission Control issued |
| A lane cannot widen its own scope | Agents can never write the packet; its fingerprint is checked after shell commands and at Verify |
| Incident stop | `.playbook/PAUSE` in a lane, or the file named by `PLAYBOOK_PAUSE_FILE` for all lanes, blocks every tool but reading |
| Lanes do not collide | `tools/collisions.mjs`, from the import graph (JavaScript and TypeScript today) |
| No agent touches production | No production credentials in any agent workspace, which you must keep true |
| Model choice respects risk, data class and budget | `tools/spend.mjs`, tested |
| Judges come from another vendor and cannot be steered by the diff | `plugin/scripts/judge.mjs` refuses every vendor that built the lane, runs with no tools and only its own key, and accepts only a verdict carrying the review's nonce |
| Everything else an agent may not do | Instructions only |

## Status

Eleven agents, the allocator, the guard and scope check, the collision check, the judge script, the bake-off harness and the Command Center export are built and pass 53 static checks (`npm test`). Not yet done:

- No agent has been dispatched through Paradev, and whether Paradev reports cost per run is unchecked.
- No live bake-off has run, so Codex and Gemini models are unset and behavioural checks are marked `not-run`. The two bundled tasks are public and test the harness only; a real ranking needs at least 10 private tasks.

### Roadmap

- A shared lane store for lane state, file leases, the budget ledger and pause flags, so concurrent outcome owners cannot claim the same files or spend the same budget.
- A shared event store (today: a file; set `PLAYBOOK_EVENTS` to a shared path).
- Recovery when Mission Control stops mid-dispatch.
- Signed packets kept outside the worktree; packets that span several repositories.
- Pinning each lane to the playbook version it started under (events already record it).
- The Collect, Prioritize, Review, Pick, Observe, Learn and Context agents.
- Whether `Agent(...)` accepts the `playbook:` prefix on plugin agents is unconfirmed; both forms are listed.

## License

Code under the [MIT License](LICENSE). The playbook text in `index.html` and `playbook/core.md` under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
