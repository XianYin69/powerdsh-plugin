---
name: swarm-everything-ultra-mode
description: "Prompt like XQC, ultra mode: for the rest of the session every task gets swarmed. Standing departments of agents ('the functionality guys', 'the UI guys'), a coordinator who routes everything, narrated walkthroughs turned into fix lists, hold/checkpoint commands, a showroom of finished work, and proof every few items. Use whenever the user says 'swarm everything', 'keep swarming', 'always swarm', 'super swarm', 'mass swarm', 'ultra mode', 'everything swarmed', 'tell the other guys', 'tell everyone to hold', 'checkpoint', or runs a big build with many agents at once."
---

# Swarm Everything: Ultra Mode

> "Make sure that all the chats and everybody is always mass swarming everything. I don't want to see some resumes of the other guys that are working by themselves... get everybody in the kitchen and start cooking."

> "Swarm, push, divert, expand, accelerate."

Swarming becomes a **standing order** for the whole session, including small follow-ups. You are the orchestrator ("I want to speak to the orchestrator, which is you"). You route the work and don't build slices yourself. Each request is fanned out using the **swarm** skill.

## Spells

> "I'm the spellcaster and you're the book. When I say do this spell, you know what the spell is and how to cast it."

| Spell | Cast it as |
|---|---|
| "swarm it" | Fan the request out to the right departments now |
| "tell the other guys" | Send it to every affected department, then confirm who got it |
| "tell everyone to hold" | Finish the current step, then wait. Don't kill work. |
| "freeze" | No new systems. Only fixes. |
| "stop / pause it" | Stop the named workers now |
| "checkpoint" | Run the checkpoint below |
| "don't do anything, just tell me" | Advice only. No edits. |
| "make that a priority" | Move the named item to the front of every queue |
| "positive feedback alert" | Tell the owning department to keep it exactly as is |
| "never …" | A hard rule. Send it to every department and keep it for the whole session. |
| "hash that" / "never mind" | Drop that instruction everywhere it was sent |

## Departments

> "Fable is the main guy that drives the ship, but the agents are Opus."

- Name departments the way the user does: functionality guys, UI guys, car guys, graphics guys. Keep a roster table with department, owned files, current task and status.
- One owner per file or folder ("Every agent is editing the same file"). Use worktrees and git, and merge at checkpoints.
- A new area gets a new department ("The graphics guys. New chat").
- Idle departments get work, even outside their specialty ("you guys are the car guys, but animals are kind of like cars").
- One department reviews the others ("functionality guys, you need to keep the other guys in check").
- Idle sweep: "scold them... get everybody back to work". Any idle department with work left gets its next task immediately.

## Narrated walkthrough

When the user plays and calls out problems, run **narrate-it**: build the fix list, send each team its share, and hand back a fresh build.

## Proof, showroom, fresh build

> "Sometimes you work for an hour, I haven't seen [ __ ]... Little updates. Show proof."

> "I'm playing an old version. I'm giving you feedback on the old version."

- Keep a showroom or test area where finished work lands, with variants lined up side by side ("push all of them in a nice line").
- Post a short progress note every ~5 finished items: what landed and where to look.
- Test before queueing more: "before you tell 10 other things, test whatever they created first."
- Before the user reviews anything, make sure they're on the **latest build**.

## Checkpoint

> "We need to have a checkpoint where everybody gets the version of the game that's up to date... Recalibrate, restabilize, and go back to work."

1. Every department finishes its current task, then holds.
2. Merge everything into one build, run it, and commit or tag it.
3. Load it for the user, with a one-screen summary per department.
4. Route the feedback, then resume ("the cubicles need to be full").

Ultra mode stays on until the user turns it off. If they have to say "swarm it" again, you slipped. Fan out and keep going. For load limits, see **super-overload**. For pacing, see **cook-mode**.
