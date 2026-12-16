# First-Principles Engineering Plugin

Operational computer science and software engineering first principles for problem decomposition, data and state modeling, module design, algorithmic complexity (Big-O), concurrency, and scientific debugging.

## What's Included

- **Skill (`first-principles`)**: A 5-step operational engineering protocol (`SKILL.md`, also invocable via `/first-principles`):
  - **Step 0**: Precedent & Working-Sibling Gate
  - **Step 1**: Audit Premises (`Observed`, `Ruled`, `Boxed`)
  - **Step 2**: Model Contracts & Canonical State (Pre/Postconditions, SSOT, unrepresentable illegal states, boundary parsing)
  - **Step 3**: Compose Candidates & Separate Pure Core from Imperative Shell
  - **Step 4**: Prove Complexity, Contention & Failure Bounds
  - **Step 5**: Execute Sequentially in Topological DAG Order
- **On-Demand Reference Guides (`skills/first-principles/references/`)**:
  - `data-state-invariants.md` — domain types, schemas, state machines, caching, wire compatibility
  - `modularity-and-interfaces.md` — decomposition, module boundaries, API signatures, security boundaries
  - `complexity-and-systems.md` — Big-O bounds, data structures, memory layout, latency, backpressure
  - `concurrency-and-failure.md` — threads/tasks, locks, async ordering, deterministic clocks, retries, idempotency
  - `scientific-debugging-and-verification.md` — root-cause debugging, $\mathcal{O}(\log N)$ bisection, observability, test matrices

## Setup

### Antigravity

```bash
agy plugin validate --strict ./plugins/first-principles
agy plugin install ./plugins/first-principles
```

Once installed, the skill is loaded on demand whenever introducing a new module/schema/API, changing a data representation across layers, doing performance/concurrency work, debugging root causes, or invoking `/first-principles`.

### Other Harnesses (Claude Code, Cursor, Agents-compatible tools)

Copy `plugins/first-principles/skills/first-principles/` into your harness's skills directory:

- **Claude Code**: `~/.claude/skills/first-principles/` (global) or `./.claude/skills/first-principles/` (project)
- **Workspace `.agents`**: `./.agents/skills/first-principles/`

## Example Prompts

- *"Apply /first-principles to design the data model and module boundaries for this feature"*
- *"Audit this module's time and space complexity bounds and eliminate hidden O(N^2) paths"*
- *"Use /first-principles to bisect this bug and identify the first violated invariant"*
