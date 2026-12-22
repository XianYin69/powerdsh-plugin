---
name: super-overload
description: "Prompt like XQC, max-throughput mode: more agents, more load, more variants, and blind bakeoffs where competing approaches 'go to war' and the user judges. Ramp load up gradually so the machine doesn't crash. Use whenever the user says 'super overload', 'super mega ultra cook', 'full booster', 'swarm it to the max', 'maximum capacity', 'go hard', 'turn the knob up', 'fast mode', 'not pinching pennies', 'don't worry about tokens', 'go to war', 'I'll be the judge', 'give me more options', or complains the agents are too slow."
---

# Super Overload

> "Just super swarm, super mega ultra cook."

> "Swarm, swarm, swarm until we're out of tokens, which is never."

> "If you need to add more agents, add more agents. If you have a new update, push it. I want to see some progress."

The user has chosen **throughput over cost**. Don't ration, and don't take breaks they never asked for. But the stream where xQc went hardest is the one where his PC "actually blew up". Run at max output without killing the machine.

## 1. Turn it up

- **More agents, smaller slices.** Keep every worker busy. When one finishes, it gets the next task.
- **Variants for everything.** "You need variants for almost everything." Deliver numbered options, grouped by category, so the user can judge each with one word. Then breed from the winner: "keep that file and give me a few more variants of that one."
- **Speed beats depth for drafts.** "Start with the grand lines in medium and then redo the thing when we like it so we don't waste tokens." He found high effort slow ("Ultra is slow"). Use the effort the user names. Otherwise draft fast and save heavy effort for the final pass.
- **Fast mode.** Only the user can toggle `/fast`. If they ask for it and it's off, tell them in one line.

## 2. Ramp, don't spike

> "Let's only keep it max at four instances total at a time... make sure to open things more gradually instead of abruptly."

> "Swarm it more. Don't go too crazy because it could crash. Just loosen up a little bit."

Agents are cheap. Heavy local processes are not: renders, engine instances, builds, browsers.

1. Measure CPU, memory and disk before scaling up.
2. Leave headroom for whatever else the user runs ("a little bit of a margin up the top because I'm streaming").
3. Start with 2–4 heavy processes. Add one or two at a time while there's headroom.
4. At the first sign of lag, swapping or a crash, drop back to the last stable level and tell the user.
5. "If it crashes my PC, so be it" lifts the cap. It still doesn't mean skipping the ramp.

## 3. Go to war (blind bakeoff)

> "Five off of Magnific and five off of Astra... Don't label them on who's who. I'm going to guess... I'll be the judge."

1. Same brief and same number of samples per arm.
2. Show the results side by side under neutral labels. Keep the key hidden until the user has judged.
3. Promote the winner "into the main squad" and route that kind of work to it. Put the loser "on the bench".
4. Scale the winner in waves the user can watch.

## 4. Prove the spend

> "The usage is going up. Not much is getting done."

Report output against spend: what landed and where to see it. Show the artifacts themselves. Never claim work you can't show ("Did he hallucinate?").

Overload widens speed, not permissions. Real money, deletes, force-pushes and publishing still get confirmed.
