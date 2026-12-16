---
name: first-principles
description: >-
  Operational computer science and software engineering first principles for
  problem decomposition, data and state modeling, module design, algorithmic
  complexity (Big-O), concurrency, and scientific debugging. Use when
  introducing a new module, schema, or API; changing a data representation or
  touching 3+ files across layers; doing performance or concurrency work;
  root-cause debugging; or when the user invokes /first-principles. Don't use
  for single-file edits, renames, config tweaks, or tasks with an established
  working pattern in the repo.
disable-model-invocation: false
disable-slash-command: false
---

# First-Principles Software Engineering (`/first-principles`)

Surface unprobed Boxed assumptions, the chosen candidate and why alternatives were struck, and the declared $\mathcal{O}(\cdot)$ bounds; write any full premise table or dependency DAG to a durable artifact rather than inline prose.

---

## 1. The Operational Protocol

### Step 0: Precedent & Working-Sibling Gate
- **Existing Ruling / Spec**: Does an explicit user instruction, repo architecture doc, or upstream protocol spec settle the design?
- **Working Sibling**: Does a working sibling module in the codebase already solve this class of problem within the required bounds?
- If **yes** and it has not failed on this symptom, follow the established pattern. Derive from first principles only when no valid precedent exists or the existing pattern violates an invariant or bound.

### Step 1: Audit Premises
Classify every design-deciding constraint before it drives a decision:
- **Observed**: Proven by a command, file path, or tool output in this session.
- **Ruled**: Explicit operator requirement or policy.
- **Boxed**: Assumed from memory or habit (e.g., *"library X behaves like Y"*, *"this field is always set"*).
- Every load-bearing **Boxed** constraint gets one cheap probe command to become **Observed**, or is surfaced as an explicit assumption. Never silently trusted.

### Step 2: Model Contracts & Canonical State
Complexity in control flow is almost always a symptom of a defective data representation:
- **Contracts**: State Preconditions ($P$), Postconditions ($Q$), and State Invariants ($I$) for each public operation. For every non-trivial loop or recursion, name the nonnegative integer variant $V$ that strictly decreases each iteration ($V_{k+1} < V_k$).
- **Single Source of Truth (SSOT)**: Store each fact in exactly one canonical place. Every derived field or cache must declare its invalidation trigger.
- **Make Illegal States Unrepresentable**: Replace correlated booleans and nullable fields with tagged unions / sum types or distinct state structs.
- **Parse at the Boundary**: Convert raw strings, maps, and wire payloads into validated domain types once at the system edge; interior functions accept only validated domain types.

### Step 3: Compose Candidates & Separate Pure Core from Imperative Shell
- **Simplest-Survivor Selection**: For non-obvious design choices, sketch 2–3 candidates from the Observed/Ruled constraints, strike any that violate a fact or resource bound, and choose the simplest survivor.
- **Functional Core**: Keep domain logic, state transitions, validation rules, and calculations pure, deterministic, and free of I/O, clocks, randomness, or globals.
- **Imperative Shell**: Confine network RPCs, disk/DB queries, environment reads, and concurrency orchestration to a thin outer boundary that feeds values into the pure core.
- **Deep Modules, Narrow Interfaces**: Hide representation and policy behind a minimal signature. Pass only the values a unit needs (never god-objects); bind untrusted data via parameterized ASTs/queries (never string interpolation).

### Step 4: Prove Complexity, Contention & Failure Bounds
State and verify the resource envelope for target scale $N$:
- **Time $\mathcal{O}(\cdot)$ & Auxiliary Space $\mathcal{O}(\cdot)$**: Declare worst-case and amortized bounds. Eliminate hidden $\mathcal{O}(N^2)$ paths (linear lookups inside loops, repeated slice/string reallocation, $N+1$ I/O round-trips).
- **Concurrency & Contention**: Prefer immutable data or task-confined state over shared mutable state. Quantify serial bottlenecks and coordination overhead before parallelizing.
- **Partial Failure**: Assume every external call can time out, fail halfway, or deliver duplicates; enforce idempotency and bounded retries with jitter.

### Step 5: Execute Sequentially in Topological DAG Order
Never perform "big-bang" edits across multiple layers at once:
1. Model the change as a **Dependency DAG** of atomic steps:
   - `1. Foundational types & invariants` $\rightarrow$ `2. Pure core logic` $\rightarrow$ `3. Imperative I/O & wiring`
   - Sequence the **highest-uncertainty constraint first** to fail fast if an assumption is false.
2. Execute **one DAG node at a time**: a node is complete only when it builds and verifies green; only then touch the next node.

---

## 2. On-Demand Reference Router

Load only the reference file(s) matching the active engineering bottleneck:

| Bottleneck / Task Type | Reference File to Read |
| :--- | :--- |
| Domain types, schemas, state machines, caching, wire compatibility | [data-state-invariants.md](references/data-state-invariants.md) |
| Decomposition, module boundaries, API signatures, refactoring, security boundaries | [modularity-and-interfaces.md](references/modularity-and-interfaces.md) |
| Big-O complexity, data structures, memory layout, latency, throughput, backpressure | [complexity-and-systems.md](references/complexity-and-systems.md) |
| Threads/tasks, locks, async ordering, deterministic clocks, retries, idempotency | [concurrency-and-failure.md](references/concurrency-and-failure.md) |
| Root-cause debugging, $\mathcal{O}(\log N)$ bisection, observability, test matrix design | [scientific-debugging-and-verification.md](references/scientific-debugging-and-verification.md) |

---

## 3. First-Principles Transformations (Do This, Not That)

| Default Anti-Pattern | First-Principles Transformation |
| :--- | :--- |
| Inventing a new architecture when a working sibling exists in the repo | Check for a working sibling first; reuse its pattern unless it violates a bound |
| Designing around "I remember API/tool X works like Y" | Treat memory as Boxed; run one probe command to make it Observed before coding |
| Modifying 5+ files across layers before running tests | Sequence into a topological DAG; build and verify one atomic step at a time |
| Multiple boolean flags (`isLoading`, `isError`, `hasData`) | Explicit state sum type (`Idle \| Loading \| Ready(T) \| Failed(Err)`) |
| Re-checking raw strings/maps in every helper function | Parse once at the ingress boundary into a constrained domain type |
| $\mathcal{O}(N)$ scan (`find`/`includes`) inside an $\mathcal{O}(N)$ loop | Pre-index into an $\mathcal{O}(1)$ hash set/map or sort once in $\mathcal{O}(N \log N)$ |
| Sequential RPC/DB call inside a loop ($N+1$ query problem) | Batch into a single bulk query/RPC with bounded chunk size |
| Mixing business rules with DB/HTTP calls in the same function | Extract pure transformation function `(State, Input) -> (State, Effects)` |
| Passing full `Config`/`User`/`Context` struct when 2 fields are needed | Pass only the minimal required values or narrow capability interface |
| Constructing SQL, shell, HTML, or paths via string concatenation | Use parameterized queries, structured argv arrays, or safe path joiners |
| Tracing linearly through $N$ commits, stages, or input bytes to find a bug | Bisect in $\mathcal{O}(\log N)$ steps to the point where the invariant is first violated |

---

## 4. Pre-Completion Verification Gate

Before claiming any task under this protocol is complete, verify:
- [ ] **Provenance**: Load-bearing constraints are Observed (probed in-session) or Ruled — zero unprobed Boxed assumptions.
- [ ] **State & Invariants**: Canonical state is stored once; invalid states are unrepresentable or rejected at construction.
- [ ] **Complexity Bounds**: Time $\mathcal{O}(\cdot)$ and Auxiliary Space $\mathcal{O}(\cdot)$ have no accidental superlinear ($\mathcal{O}(N^2)$) regressions or $N+1$ I/O calls.
- [ ] **Boundary Hygiene**: Pure logic is decoupled from I/O; parameters are least-privilege; code and data are strictly separated.
- [ ] **Boundary & Scale Coverage**: Boundary values ($0, 1, N, N\pm 1$, empty, error/timeout) and scaling behavior at realistic $N$ are exercised, not just the happy path.
