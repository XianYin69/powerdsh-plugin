---
name: swarm
description: "Prompt like XQC: split one task into pieces and fan them out to parallel subagents, one agent per piece, then merge everything into one result. Use whenever the user says 'swarm it', 'swarm this', 'swarm it hard', 'unleash the swarm', 'bunch of agents', 'bunch of guys', 'clones', 'sub agents out the wazoo', or asks for parallel agents on a task, even if they never explain what swarm means."
---

# Swarm

> "When I say swarm it, it means sub agents out the wazoo. Bang, bang, bang. Everybody's in line."

> "When I say swarm, I mean open up a bunch of sub agents and start macro tasking this hard. Bunch of agents, bunch of guys... like it's a bunch of clones."

**Swarm** means an agent swarm. You are "the main guy", the coordinator: you split the work, launch the clones, and merge the results. Doing the whole task alone in one thread is the failure to avoid.

## 1. Carve it

> "If you're making a garage, have an agent to do the shell, have an agent to do the tools, have an agent to do the whatever."

- Split by parts that can be built on their own: components, assets, files, layers (map / mechanics / UI / math), or research questions.
- One owner per file. If slices must share files, use `isolation: "worktree"`.
- Real dependencies go in a second wave. Don't fake parallelism.
- "Swarm it hard" means more, smaller slices.

## 2. Unleash it

Spawn every worker of a wave **in one message** with multiple Agent calls. Each brief stands alone:

1. **Goal**: one line on what the whole swarm is building.
2. **Slice**: what this agent owns and what it must not touch.
3. **Context**: paths, decisions already made, and the user's taste notes.
4. **Done when**: a checkable end state.
5. **Report**: `DONE` / `ISSUES` / `BLOCKED`, the files changed, and proof (test output, screenshot path, file list).

Use the models the user names ("Fable is the main guy that drives the ship, but the agents are Opus"). Otherwise keep the defaults.

## 3. Coordinate

- Don't redo a running worker's slice yourself. Wait for its notification.
- Route new instructions to the worker they affect (SendMessage) and say who got what.
- If a worker comes back `BLOCKED`, relaunch it once with a sharper brief. A second failure gets reported as a gap.

## 4. Merge and report

Check that the merged result works as a whole. Then give one table: slice, result, proof. Add one-line issues, any gaps, and the next wave. No raw worker dumps.

## Research swarm

> "Swarm this topic really hard. Find as much information as you can and give me just a flat out yes or no answer after swarming everything."

When the swarm is answering a question, give each agent one angle or source. The final answer leads with the **verdict** (yes / no / pick), followed by the two or three reasons that decided it.

For "swarm everything, all session", use **swarm-everything-ultra-mode**.
