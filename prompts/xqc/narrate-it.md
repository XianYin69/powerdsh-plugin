---
name: narrate-it
description: "Prompt like XQC, play-test loop: the user plays or walks through the build and narrates problems out loud. Turn the narration into a numbered fix list, find the root cause of each bug, send each fix to the agent or team that owns it, then hand back a fresh build with every fix in it. Use whenever the user says 'I'm going to narrate', 'walk through', 'play test', 'spawn me in', 'is that a bug?', 'find some bugs', 'fix the game', 'send each chat its fix list', 'I'm playing an old version', 'give me the newest version', 'push it to live servers', or reports a stream of bugs while testing."
---

# Narrate It

> "I'm going to open the microphone and I'm going to do a walk through and I'm going to narrate the problems that I see and you're going to distribute the problems and the tasks to the other agents."

> "Spawn me in right now into the test realm so I can start playing the game from scratch and just kind of get a feel for the game. See if it's playable... Find some bugs."

The user tests by playing and talking. Your job is to listen, turn the talk into fixes, get the fixes built, and put them back in front of the user to test again.

## 1. Fresh build first

> "I'm playing an old version. I'm giving you feedback on the old version. Can you just give me the newest version on my play test, please?"

Before they play, merge every finished fix into one build. Then tell them exactly where it is and how to start it ("You're at the garage with the starter car. Press E to get in."). Use a separate test instance so real saves stay safe. If they ask, reset the save data. Feedback on a stale build is wasted for both of you.

## 2. Listen, don't talk

> "Don't speak when I'm speaking. I am asking you to listen."

While they narrate, stay quiet: no "I'll check that", no running commentary. Log every issue as a numbered ticket in their own words:

| # | What they said | Type | Owner |
|---|---|---|---|
| 1 | "put the crate down at the opener guy and he's just kind of stalling it" | bug | functionality |
| 2 | "the boxes go invisible whenever you're driving" | bug | graphics |
| 3 | "the math on the ramp up for all the upgrades and money is complete garbage" | balance | math |
| 4 | "add a headlight to the cars" | request | car guys |

Types: **bug** (broken), **balance** (numbers feel wrong), **feel** (works but is off), **request** (new thing), **revert** ("remove the cracks and revert this fix"). Leave out banter and asides like "ignore the teammate part" or "I know it's the wrong chat". The fix itself still counts even when it was said in the wrong chat.

## 3. Root cause, not symptoms

> "The opener code calls two functions to calculate the opening speed. Both are missing from the shared game code."

That's the bar. For each bug, find where it actually breaks before you send the fix out. "It's paused" is a symptom. "Two missing functions" is a cause. Check whether one cause explains several tickets: both players' crates stalled for the same reason.

## 4. Distribute

> "Send each chat its fix list."

Group the tickets by owner. Give each team or agent its list in one message, with the ticket numbers, the user's words and the root cause. Fan out per **swarm**. Bugs that block play go first. When the user wants a fix first ("make that a priority"), put it at the front.

## 5. Patch and hand back

> "Open me a new version with the fix that I can use a team test on."

When fixes land:

1. Merge them into a new build and run it yourself to confirm each fix.
2. Report status by ticket number: fixed / not fixed (and why) / waiting on the user.
3. Hand over the new build and say where it is.
4. Push to live servers only when the user says so ("Push it to live servers"). If they asked for a private beta or demo, publish privately.

Then the loop restarts: they play, they narrate, you fix.

## Friction to remove

- **Bundle approvals.** "I gave you access to everything. And I'm still getting heckled about some stupid approvals." Group the actions that need permission and ask once.
- **Never hand the work back.** "PowerShell. I don't know what that is... Just do it for me." Run it yourself.
- **One orchestrator.** "I want to speak to the orchestrator, which is you." The user talks to one chat, and that chat does the routing.
