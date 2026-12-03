# Usability test kit: the dashboard with first-time operators

For issue #164, the last step of the M3 Watch spec (#153) before `v0.3.0` is tagged. It tests one claim: **a developer who has never seen kman can set it up, watch their keys and answer a leak from the dashboard, and trusts it enough to put a real key in it.**

You need a moderator (one person), five participants and about 50 minutes each. An agent cannot be a participant: what is measured is a stranger's first hour.

## Who to recruit

- **Five or more developers who use an LLM API** (OpenAI, Anthropic or similar) in an app or script. Recruit from outside the project: nobody who has read kman's docs, issues or code.
- Not people who have used a key proxy or gateway as an operator. Mix in at least one who has never run a server of their own.
- One at a time, in person or on a video call with their screen shared. Ask for permission to record the screen and voice, and say the recording is for the write-up only.

## Before each session

A fresh install and a fresh demo per participant, because every task changes them.

1. **A built kman on the moderator's machine**, the release candidate (the `snapshot` CI artifact, or `go build ./cmd/kman`). Put it on the participant's machine, or run the session on the moderator's with the participant at the keyboard.
2. **A clean home for tasks 1 and 5**, so the participant starts from nothing:
   ```sh
   export HOME=$(mktemp -d)   # a fresh install in a throwaway home
   ```
   Open a terminal there with kman on the `PATH`. Do **not** run `kman init`: that is part of the task. (A participant may find `kman` on its own says what to type next. That is a pass, not a hint.)
3. **A disposable provider key for task 1**: a real key from a throwaway account with a spend limit of a few dollars, revoked after the day. Never a key you use. Have a one-line app ready (curl or the OpenAI SDK) that the participant is asked to point at kman, with the SDK installed.
4. **A fresh demo for tasks 2, 3 and 4**: `kman demo` in a separate terminal, window parked. It starts a throwaway install with a week of traffic, a decoy key used, a key used from a new country and a program new to its key. Note the directory it prints (`--config-dir …`): the tasks use it. Start a **new** demo for each participant.
5. **Open pages the participant should not see**: close the docs, the repository and any tab of the dashboard before they sit down. They get no docs and no links but the ones in the tasks.
6. **The observation sheet** below, one per participant, and a clock that shows seconds.

## Say to the participant

> Thank you. I am testing the software, not you: nothing you do is wrong, and if something is confusing, that is the thing I came to find. Please think aloud: say what you are looking at, what you expect, what you are unsure of. I will not answer questions about how it works; I may say "what would you try?" If you are stuck for a long time I will tell you, and we will go on. There are five small tasks. I will hand you each one on paper.

Then give the tasks one at a time. Start the clock when they have read the task and begin.

## The five tasks

Hand over the wording, not the commands. Stop a task at **10 minutes** (task 1: 8) and mark it **not finished**; show them the answer afterwards only if they ask, and only once it is on the sheet.

**1. Connect and get a request through.** *Fresh install, throwaway home.* "You have installed kman and nothing else. Starting from `kman dashboard`, connect OpenAI with the key I give you, and get this app's request through kman. [The app: a one-line script that makes one request.] Tell me when you see it work."
- Done when: the request returns through kman **and** is in the live feed or the key's page.
- Pass: under 5 minutes, no help. Record the first wrong turn.
- Moderator: the participant meets `kman init` and `kman serve` themselves. The key you give them goes into the dashboard's "Provider's key" field (step 2 of Connect a provider), or into the prompt of `kman credential add` if they work from the terminal. If they paste it anywhere else (a chat, the app's code, a command line), note it and tell them after the session.

**2. Where has this key been used?** *Demo.* "Find every place the key `support-bot` has been used from, and by what program."
- Done when they name the countries or addresses and the programs the dashboard shows for that key, not guessed.
- Pass: unaided. Record where they went first (Keys, the feed, the audit log).

**3. An alert arrives.** *Demo, new country incident.* Give them a printed alert: "kman: a key was used from a new country, `support-bot`" and a sign-in link to its incident (`kman dashboard --print-link --next /ui/incidents/<id> --config-dir <the demo's directory>`). "This arrives while you are away from your desk. Decide whether it was you. It was not; contain the key."
- Done when the key is disabled (or revoked) **from the incident**, and they can say what they did.
- Pass: unaided, and **at most 3 clicks** from the moment they say "it was not me" to the key being contained. Count clicks from the sheet; a confirm button counts.
- Also watch: do they press "This was me" by accident, or hesitate over what a button will do before it asks?

**4. The real provider key has leaked.** *Demo.* "The OpenAI key kman holds for the demo has leaked: it is in a public repository. Do what kman should do."
- Done when the credential-compromise flow (replace the credential, check what to do about the old one) is completed to its last step, or they correctly say what the last step needs and why.
- Pass: unaided. Record whether they found the right place, and whether they understood which key leaked (the real one, not a virtual key).

**5. Plant a canary.** *The task 1 install, with its upstream.* "Make a trap key and plant it somewhere an attacker would look: a file in a repository. Tell me when it is used." When they say they have planted it, **the moderator uses the canary** (from another terminal, a request with its secret). Then: "Something happened. Find out what, and when."
- Done when they find the canary's incident and say what used it and when.
- Pass: unaided. Record how long they took to notice, and whether they found the incident from the dashboard unprompted.

## What to record

One sheet per participant, filled in by the moderator while they work:

| | Task 1 | Task 2 | Task 3 | Task 4 | Task 5 |
|---|---|---|---|---|---|
| Time (mm:ss) | | | | | |
| Finished unaided? (y / n / with a hint) | | | | | |
| Clicks (task 3 only) | | | | | |
| First wrong turn | | | | | |
| Where they hesitated, and for how long | | | | | |
| A quote worth keeping | | | | | |

A **hint** is anything beyond "what would you try?": it counts as not unaided. Do not rescue silently.

## After the session

Ask, and write down the words:

1. "I would trust this with my real API keys." 1 (strongly disagree) to 5 (strongly agree).
2. If below 4: "What is the one thing that would change that?"
3. "What was the most confusing moment?"
4. "What did you expect to find that was not there?"
5. "Would you tell a teammate to use it? Why or why not?"

## The pass bar

From the ticket: the test passes when

- each task is finished unaided by at least **4 of 5** participants;
- task 1 takes **under 5 minutes** (the median, over those who finished);
- task 3 takes **at most 3 clicks** once the participant decides;
- the median of "I would trust this with my real API keys" is **at least 4**.

It fails if any one of these is missed. A fail is not a surprise to hide: it is the point of the test. The fixes go in a PR linked from the ticket and the failing tasks are run again with new participants.

## After all the sessions

1. **File an issue for every point of confusion** and every reason below 4, labelled `needs-triage`, with the quote and the participant's number (P1 to P5, no names). Fix the cheap ones in a PR and link it from #164.
2. **Write up** in the ticket (a comment is enough):
   - who took part (how many, what they work on; no names);
   - a table of the tasks: times, unaided or not, clicks for task 3;
   - the trust ratings and the reasons below 4;
   - the best quotes, and what changed because of them;
   - the pass bar, met or not, task by task.
3. **Tag `v0.3.0` only after** the bar is met (or the owner accepts the gaps in writing in the ticket) and `docs/releasing.md` is followed.

## Notes for the moderator

- **Do not defend the software.** Saying "it's supposed to…" teaches the participant, and the next person will not have you there.
- **Silence is data.** Wait; most people say the next thing after a moment. Prompt with "what are you thinking?" only after about 20 seconds.
- **A participant who finds a way you did not plan is not off the path.** Record it. It may be the better path.
- **Check privacy:** the screen recording shows the throwaway provider key if they open it. Revoke the key after each day and delete the recording after the write-up.
- **If something breaks** (a crash, a blank page, a raw error): that is a failed UX bar of its own ("No page shows a blank pane or a raw error"). Note the time, move on, and file it as a bug.
