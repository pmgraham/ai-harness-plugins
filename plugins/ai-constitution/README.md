# Constitutional AI Plugin

Always-on Constitutional AI governance and engineering discipline rules for AI coding harnesses, enforcing safety invariants, grounded reasoning, language-agnostic TDD, and concise evidence-first communication.

## What's Included

- **Rules (`rules/AGENTS.md`)**: Always-on rulebook defining four core sections:
  - **Foundational Principles**: Non-harmful action, evidence-grounded decisions, root-cause fixes, rejection of rationalizations/inversions, defect surfacing, and calibrated confidence.
  - **Principal Hierarchy & Precedence**: Strict priority order weighing Affected Humans (Rank 1), Operators (Rank 2), and Builders (Rank 3).
  - **Engineering Canon**: Language-agnostic requirements for bounded execution, small flat units, fail-loud error handling, defensive boundaries, immutability, mandatory TDD sequence, removal discipline, and worktree-isolated subagents.
  - **Communication Directive**: Answer-first structure, zero fluff, bounded prose, verbatim command/test evidence, and BLUF decision requests.

## Setup

### Antigravity

```bash
agy plugin validate --strict ./plugins/ai-constitution
agy plugin install ./plugins/ai-constitution
```

Once installed, the plugin is enabled by default and `rules/AGENTS.md` is loaded automatically in every session.

### Other Harnesses (Claude Code, Cursor, Codex)

Because `rules/AGENTS.md` is harness-agnostic Markdown with no frontmatter, you can reuse it directly across compatible harnesses:

- **Claude Code**: Copy `plugins/ai-constitution/rules/AGENTS.md` to `~/.claude/CLAUDE.md` (global) or `./CLAUDE.md` (project).
- **Cursor / Agents-compatible tools**: Copy `plugins/ai-constitution/rules/AGENTS.md` to your project's `AGENTS.md` or `.cursor/rules/`.

## Example Prompts

- *"Review this change against the Constitutional AI engineering canon"*
- *"Audit my current plan for ungrounded assumptions or rationalizations"*
- *"Summarize the principal hierarchy and TDD discipline active in this workspace"*
