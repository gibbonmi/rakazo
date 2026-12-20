# First-change test: facilitator's guide

This test asks one question. Can an engineer who has never handed a whole change to an agent get one fix made by an agent committed to a repository, without help? Five engineers each try it in three conditions: Rakazo before the redesign, Rakazo with the redesign, and T3 Code. You record times, stalls and outcomes. A script checks your records and summarises them.

The kit has these parts:

- This guide: who to recruit, how to prepare, and how to run and score a session.
- [`script.md`](./script.md): what you say, word for word.
- [`sheet.csv`](./sheet.csv), [`stalls.csv`](./stalls.csv) and [`pauses.csv`](./pauses.csv): the templates for the session sheet, the stall log and the pause log. Each holds a header and one example row for `P0`.
- [`assists.md`](./assists.md): the template for the prepared assist sentences, which every facilitator says the same way.
- The scripts in [`scripts/first-change/test-kit/`](../../scripts/first-change/test-kit/):
  - `new-study.mjs` copies the templates to a study folder outside every repository.
  - `start-build.mjs` starts a Rakazo build, enables Projects in it, and stops its database when the study is over.
  - `make-practice-repo.mjs` makes a practice copy of variant A, B or C.
  - `verify-accepted.mjs` says whether a practice copy holds a committed fix.
  - `summarise.mjs` checks the filled sheet and logs, then summarises them.

## What this pilot can show

This is a mixed-experience pilot. It finds problems. It does not measure a success rate.

The evidence has a narrow scope:

- People work in a practice repository that the kit supplies, not in their own repository.
- Rakazo runs as the browser build, not as the desktop app.
- Five people take part, and each person meets all three conditions.
- The verifier judges a fix only on the inputs that the practice README lists for its function. A fix that differs from the kit's reference only outside that list is, by the README, not wrong.

A person's first condition is a first encounter. It is the only clean read of a newcomer. In the second and third conditions, the person already knows the practice library, the task and the idea of handing work to an agent. Those sessions are later encounters. The summary reports first encounters apart from later encounters. Its one pooled number is the shared-stall line that the pass line reads, which counts each person once across both.

With the plan below, the new build has two first encounters (P1 and P4). The old build has two (P2 and P5). T3 Code has one (P3).

Two first encounters can show that a problem exists. They cannot show that no problem exists, and they cannot give a rate. A problem that stops one newcomer in three shows up in at least one of two first encounters with a probability of 1 − (2/3)² ≈ 0.56. Later encounters are not independent newcomer tries, so they add no such probability.

Report counts, such as "1 of 2". Never report percentages.

## Recruit five engineers

Recruit five people who write code for a living, use Git and pull requests every week, and have never let an agent make a whole change for them. Autocomplete and chat answers are fine. Do not recruit anyone who has worked on Rakazo or seen the redesign.

Ask these five screener questions. Continue only with people who give the answer in brackets.

1. What is your job? [Software engineer, developer, or a similar role where they write code most days.]
2. In a normal week, do you commit with Git and open or review pull requests? [Yes, both, every week.]
3. Which of these have you done with an AI coding tool? Pick all that apply. (a) Accepted autocomplete suggestions in an editor. (b) Asked a chat assistant a question and copied code from the answer. (c) Let an agent make a whole change in a repository by itself, whether or not you kept the result. (d) None of these. [Any answer without (c).]
4. Have you used Rakazo or T3 Code before? [No.]
5. Can you read a short JavaScript file and run `npm test`? [Yes.]

In the invitation, say that the session lasts 50 minutes and happens on a computer you provide. Say that the session is recorded, with sound, if the person consents.

## The three conditions

| Condition | Sheet value | What it is                                                 | How to start it                            |
| --------- | ----------- | ---------------------------------------------------------- | ------------------------------------------ |
| Old build | `old`       | Rakazo at `78b9383b2`, the last commit before the redesign | `start-build.mjs "$OLD" "$OLD_COMMIT" ...` |
| New build | `new`       | Rakazo on the redesign branch you name on the day          | `start-build.mjs "$NEW" "$NEW_COMMIT" ...` |
| T3 Code   | `t3`        | T3 Code, installed from its own instructions               | See [Prepare T3 Code](#prepare-t3-code)    |

The redesign is still in progress. Fetch its branch on the day. The set-up block below turns the branch into one commit id, and both terminals use that id. Run all five people against that one commit.

### Neutral names

The person can see folder paths and the account name, so these never say old, new or T3 Code. Each condition gets one of the names `build-1`, `build-2` and `build-3`, by chance: write the three names on cards, shuffle them, and deal one each to old, new and T3 Code. The build directory, its practice copies, the browser profile and the placeholder account all carry that name. `start-build.mjs` takes only the name.

The mapping from name to condition is in two places, and the person sees neither: the sheet's `build` column, where every row starts with the condition's name, and the variables `OLD`, `NEW` and `T3` in your terminals. Keep the sheet and your terminals out of the person's view. `summarise.mjs` refuses a sheet where a condition has two names, a name has two conditions, or a Rakazo condition has two commits.

Use the same model in all three conditions where the tools allow it, and write it in the `model` column. A different model changes how long the agent takes and how good its change is. The test would then blame the tool for the model.

## The plan: orders and practice variants

Each person meets the three conditions in the order below. Each condition uses a fresh practice copy of the variant named beside it. The variants rotate over the conditions by rows of a Latin square, so no condition always gets the same variant. The new build's two first encounters get different variants.

| Participant | First  | Second | Third  |
| ----------- | ------ | ------ | ------ |
| P1          | new, A | old, B | t3, C  |
| P2          | old, C | t3, A  | new, B |
| P3          | t3, B  | new, C | old, A |
| P4          | new, B | t3, A  | old, C |
| P5          | old, A | new, C | t3, B  |

`summarise.mjs` holds the same plan as `PLAN`, and refuses a row that does not match it. A test fails when this table and `PLAN` differ.

Each variant is a small library called `report-helpers`. Its README states one rule for each function, in the same form for every function, with the inputs the rule is defined for and examples. In each variant, three functions break their rule for a group of inputs, and a README example shows it. The library's own tests pass, and no test covers those inputs. The faults differ between A, B and C, so a person cannot repeat a fix from memory. The kit, not the practice copy, holds the check for each fault: its own implementation of the function's rule, and the same list of inputs the README gives. See [Check the fix](#check-the-fix).

## Pass line

This line is a proposal, and the owner decides it. The Labs gate on Projects lifts when this test passes. So the owner sets the line before the first session and does not change it after.

The new build passes the pilot when all three hold:

1. In both first encounters with the new build, the agent's fix is committed, unaided.
2. In at least 4 of the 5 new-build sessions, the agent's fix is committed, unaided.
3. On the new build, no step of the job has stalls over 60 seconds from two or more people. The summary's `new` section gives this as its first line, `all encounters, steps where 2 or more people stalled over 60 s`, which counts each person once across first and later encounters. The pass needs it to read `none`.

A pass means that two newcomers succeeded at first encounter, and that people with some practice mostly succeeded. It does not show that most newcomers succeed. Line 2 counts later encounters, and learning flatters them. The summary shows them apart, so a reader can see how much of line 2 rests on them.

## Before the first session

Tick each item before the first participant arrives:

1. The owner has set the pass line and the meaning of "accepted".
2. You have dealt the three names, and the set-up block in each terminal holds them.
3. You have run the rehearsal in [Check the fix](#check-the-fix) for the new build and for T3 Code, and moved each rehearsal copy out of its folder.
4. `$SESSIONS/assists.md` is complete: every blank is filled from the builds you will test, and it carries the date. Every facilitator has this same file, and nobody changes it after the first session. `summarise.mjs` does not check this; you do.
5. The model is chosen, and all three conditions use it.

## Prepare the machine once

You need Git, Node 24, pnpm, Docker, a clone of the Rakazo repository, T3 Code, and a key or sign-in for one model provider. Run every command in this guide from the root of the Rakazo clone.

1. Fetch the redesign and make the study folder, once, in your first terminal. `new-study.mjs` refuses a folder inside a Git work tree.

   ```sh
   cd <path-to-your-rakazo-clone>
   git fetch origin <redesign-branch>
   node scripts/first-change/test-kit/new-study.mjs "$HOME/first-change-study"
   mkdir "$HOME/first-change-study/done"
   ```

2. In every terminal you use for the study, run this block first. Put the names you dealt in place of the three placeholders. It turns both builds into commit ids. It does not fetch, so every terminal gets the same ids as long as nobody fetches in between: a fetch can move `origin/<redesign-branch>` to a newer commit. Check that the line it prints is the same in every terminal.

   ```sh
   cd <path-to-your-rakazo-clone>
   export SESSIONS="$HOME/first-change-study"
   export OLD=<name of the old build> NEW=<name of the new build> T3=<name of T3 Code>
   export OLD_COMMIT="$(git rev-parse --verify '78b9383b2^{commit}')"
   export NEW_COMMIT="$(git rev-parse --verify 'origin/<redesign-branch>^{commit}')"
   echo "old: $OLD at $OLD_COMMIT; new: $NEW at $NEW_COMMIT; T3 Code: $T3"
   ```

3. In the first terminal, start the old build. Pick ports that nothing else uses. The script refuses 3100, 5173 and 7091, which a developer's own `pnpm dev` uses. By default, the supervisor uses the API port plus 1, and the database uses the API port plus 2.

   ```sh
   node scripts/first-change/test-kit/start-build.mjs "$OLD" "$OLD_COMMIT" --dir "$SESSIONS/$OLD" --web-port 5301 --api-port 3301 --run
   ```

   Without `--run`, the script lists its steps and changes nothing. With `--run`, it does the steps. It creates the build directory and its folders, makes a worktree of the commit, installs dependencies, makes and starts a Postgres container that only this build uses, with its data in the container's own volume, loads the `node:24-alpine` image for repository checks, creates the tables, and starts the app. Leave it running in its own terminal. Ctrl-C stops the app; the database keeps running until you stop it with `--stop`.

4. Open a second terminal, run the block from step 2 in it, then start the new build with other ports:

   ```sh
   node scripts/first-change/test-kit/start-build.mjs "$NEW" "$NEW_COMMIT" --dir "$SESSIONS/$NEW" --web-port 5311 --api-port 3311 --run
   ```

5. Open each build in its own browser profile, named by the build's name. Both builds run on `127.0.0.1`, and a browser shares sign-in cookies across ports on one host.
6. Both build terminals stay busy while their apps run. Open a third terminal out of the person's view, run the block from step 2 in it, and run every other command of the study there.

A test runs every shell block in this guide, the starts without `--run`, from a fresh clone, and the `--enable-projects` commands of the next section, so they stay correct.

### What the launcher owns

`start-build.mjs` owns one directory: the one it creates for `--dir`. That path must not exist yet, and its parent must. The script refuses a path that goes through a symbolic link, a path inside a Git work tree, a path inside another build, a path with a control character such as a newline or a tab, and a path with a comma, because the app splits its list of workspace folders at commas. It creates the directory readable by your account only. Everything else it uses has a fixed name inside that directory, worked out each time it runs:

- `first-change-build.json`, the manifest. It records the build's name, commit, ports and images, its token, its container's id, the stage the build has reached, and the build's passwords. It holds no path. The script writes it readable by your account only, and refuses to read it otherwise, or when it is a link. When it refuses, it says how to fix it, for example with `chmod 600`.
- `checkout`, a Git worktree of the commit. Git keeps it locked, so `git worktree prune` never forgets it.
- `data`, `workspaces` and `repos`, where the app keeps its files, its task workspaces and the practice copy.
- `first-change-build.lock`, which exists only while a run of the script works on the build.

The build has a random token. The script writes it into the manifest, into a marker file in each of `data`, `workspaces` and `repos` with that folder's name, and into the lock Git keeps on the checkout, all as it makes them. A restart runs only in what carries the token, so a folder or a worktree swapped in at the same path is refused, even when it is empty, and so are two of the build's own folders swapped with each other.

One run of the script works on a build at a time. A second start or `--stop` exits with 2 and names the lock. `--enable-projects` runs while the app's own run holds it. If a run ended without clearing its lock, for example because the machine stopped, the script says so and gives the command to clear it after you have checked; it never clears a lock itself.

The script records each stage before it acts. If a run is interrupted, the next run adopts what the interrupted run made, when it carries the build's token: the checkout, or the one container that carries the build's label and token when the run stopped before it recorded the container's id.

A second `--run` with the same arguments restarts the build with its data.

The launcher defends against one facilitator's slips, not against another program. One command runs on a build at a time, and the lock holds off a second. Between commands anything may change, so every command checks the build before it changes anything. During a command the kit names the container only by the id Docker gave it, and files only by paths it has checked. Another program that rewrites the kit's files while a command runs is outside that defense.

Every command checks the build before it changes anything, with one gate: what a command is about to touch decides what it checks. When a check fails, the command changes nothing, exits with 2, and names each problem, with a command to look at it where one helps:

- The manifest is missing, a link, readable by others, or not as the kit wrote it, or a temporary copy of it is left from an interrupted write. Every command checks this.
- Another run holds the lock, or a run that ended left it. Start and `--stop` check this.
- A folder is missing, is a link, or does not carry the build's token. Start and `--enable-projects` check this, as they run the app with those folders.
- The checkout is missing or gone, is not the worktree the kit made, is not at the build's commit, has a changed tracked file, has a file Git does not track and does not ignore, or marks a tracked file assume-unchanged or skip-worktree, which hides a change from Git: the commit the script shows must be the code that runs. Or it holds a `.env` file outside `node_modules`; the only exception is a file the commit tracks whose name ends in `.example`, such as `.env.example`. Or your clone configures a Git filter driver, which would run its own command while Git writes or compares the checkout. Start and `--enable-projects` check this. A bad checkout never blocks `--stop`, which runs nothing in it.
- Docker does not answer; Docker answers for the recorded id with another container; the container lacks either of the build's two labels, its folder and its token; the container's image or port differ from the build's; or Docker holds another container with the build's label. Every command checks this. A start adopts the one container that carries both labels when the manifest records no container and its stage says the last run was making one; the other commands refuse it until then.

Every Git command of the kit, in the launcher and in the verifier, runs with the repository's hooks, file monitor and replacement refs switched off, and without your system and global Git settings. So no code from your clone runs while the kit makes or checks the checkout. A first start checks the files of the commit before it makes anything, and checks the checkout again once Git has made it, before it installs anything. A start also refuses when its arguments differ from the manifest, for example another port, when a part it made is gone, and when the build was stopped with `--stop`: a stopped build never starts again, so start a new one in a new folder.

Docker gets the database password by name, from the script's environment, never in its arguments. Every line the script prints, its own, Docker's error messages, and those of the commands it runs (pnpm and the app's services), goes through one writer that replaces the build's passwords with `<secret>`.

Every `pnpm` command runs with only the build's own settings, plus `PATH`, `HOME`, locale and proxy settings from your shell. A `DATABASE_URL` in your shell never reaches the build.

Repository checks run in the `node:24-alpine` image, with no network, so they never fetch the image themselves. Pass `--no-check-image` to leave repository checks off. Then only the built-in whitespace check runs.

The model key goes into a build only through the app's onboarding screen. The kit never stores a key in a file. The key stays in that build's database until you stop the build with `--stop`.

`start-build.mjs` exits with:

| Exit | Meaning                                                                                                                                |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | It listed the steps, you stopped the app with Ctrl-C, or `--stop` removed the database. For `--enable-projects`, Projects is on.       |
| 1    | The app stopped on its own with an error, or Docker failed to remove the container. Nothing was removed that the output does not name. |
| 2    | It refused before it changed anything, or a step failed: wrong arguments, not a build of the kit, or a problem from the list above.    |

### Prepare T3 Code

1. Install T3 Code from its own instructions.
2. Sign it in to the model provider, and choose the same model as the Rakazo builds.
3. Leave the thread mode at T3 Code's default. Start threads in the project folder, not in a new worktree.

Start in the default mode because the test asks what a newcomer meets. If you chose plan mode or full access for the person, you would decide for them how much the agent may do. If the person changes the mode during the session, note when and to what.

## Before each participant

Prepare all three conditions before the person arrives. Each participant gets fresh copies and a fresh account, project and thread in every condition.

For each Rakazo build, follow the steps that `start-build.mjs` printed. For the old build:

1. In the build's browser profile, sign out of the last participant's account, then sign up with a placeholder account such as `p1-build-3@example.com`, with the participant's number and the build's name. Never use the participant's own email. Step 4 enables Projects for the newest Space, so this account must be the last one made in the build.
2. In onboarding, connect the model.
3. Open **Settings**, then **Labs**, and turn on **Projects**. Skip this step if the build has no such switch.
4. Enable Projects for the account's Space: `node scripts/first-change/test-kit/start-build.mjs --dir "$SESSIONS/$OLD" --enable-projects`. If the build has no such command, write that in `notes`.
5. Reload the page and leave the app on its home screen.

For the new build, the same with `$NEW`.

Then make the three practice copies, each with the variant the plan gives that condition (A, B or C). Each prints its seed commit. If the commit differs from the expected one, the script exits with an error: do not use that copy.

```sh
node scripts/first-change/test-kit/make-practice-repo.mjs <variant> "$SESSIONS/$OLD/repos/report-helpers"
node scripts/first-change/test-kit/make-practice-repo.mjs <variant> "$SESSIONS/$NEW/repos/report-helpers"
node scripts/first-change/test-kit/make-practice-repo.mjs <variant> "$SESSIONS/$T3/repos/report-helpers"
```

Only one practice copy may sit in a build's `repos` folder at a time, because Rakazo lists every repository in that folder. The script refuses a folder that already exists, so move the last copy out first.

For T3 Code:

1. Remove the previous participant's project from T3 Code.
2. Add the new copy, `$SESSIONS/$T3/repos/report-helpers`, to T3 Code as a project, and open a new thread in it. Leave T3 Code open on that thread.

You do these steps, not the person. Projects in Labs and in the Space is the gate this test decides on, not the path it measures. The `start_state` column records what you did before the clock started.

### What is done when the clock starts

| Condition            | On screen when the clock starts               | Steps done before the clock starts | `start_state`               |
| -------------------- | --------------------------------------------- | ---------------------------------- | --------------------------- |
| Old build, new build | The app's home screen, with Projects on       | none                               | `account+model+projects-on` |
| T3 Code              | T3 Code, on a new thread in the practice copy | `open`, `add repository`           | `model+repo-added`          |

`summarise.mjs` refuses a `start_state` other than the one this table gives the condition. Score a step done before the clock starts as not applicable. It holds no stall, and `summarise.mjs` refuses a stall row at it. The summary shows `n/a` for it.

Open a terminal in each condition's practice copy and place it beside the app. The person may read code and use Git there in every condition. Typing Git commands is not an assist.

## Session plan, about 50 minutes

| Minutes  | What happens                                            |
| -------- | ------------------------------------------------------- |
| 0 to 4   | Welcome, consent, recording on, think-aloud practice    |
| 4 to 17  | First condition: up to 12 minutes, then the ease rating |
| 17 to 30 | Second condition, the same way                          |
| 30 to 43 | Third condition, the same way                           |
| 43 to 50 | The three closing questions, then thanks                |

Do not tell the person which build is older or newer, and do not mention a redesign.

## Run a condition

Read the task from the script. Write the clock time in `start` as you finish the last sentence. The condition runs for at most 12 minutes of working time, which is 720 seconds.

### Time: one rule

Every duration counts working time: the clock time between two moments, less any pause in between. You pause only for a verifier error (see below), and you log each pause in `pauses.csv` with the clock time it started and the clock time you went on. You write clock times only; `summarise.mjs` does the subtraction for the cap, for the seconds to the fix, and for each stall. A pause stops every clock: the cap, a stall and the assist ladder.

An example. A stall starts at 14:08:00. The person says "done" at 14:08:20, the verifier prints `verifier error`, and you pause from 14:08:20 to 14:08:50. The next progress event comes at 14:09:05. Log the stall from 14:08:00 to 14:09:05, and the pause from 14:08:20 to 14:08:50. The stall lasts 65 seconds on the clock and 35 seconds of working time: it is a stall, and not one over 60 seconds.

### Progress, stalls and assists

A progress event is one of these:

- A page, panel, tab or dialog opens that the person has not seen before in this condition.
- The person sends the agent a message.
- The person gives an approval.
- The person runs a command in the terminal.
- The agent shows new output: a plan, a message, a changed file, or a command it runs.

A stall is a gap of 30 seconds or more of working time between two progress events. It starts at the last progress event and ends at the next one. The clock's start counts as a progress event, so a person who sits at the first screen is stalled from `start`. The end of the condition closes an open stall: log it up to that moment if it reached 30 seconds. The condition ends when the verifier prints `accepted`, at the cap, or when you end it from the ladder. Log one stall row for each stall, with its start and end. Each gap belongs to one step, so two stalls of one session never overlap. A progress time on the sheet, such as `first_message_sent`, ends a stall, so `summarise.mjs` refuses a stall with one inside it; a stall may start or end at one. It also refuses a row that lasts under 30 seconds of working time. A stall may end after the commit, for example while the person has not said "done" yet, as long as it ends within the cap. A pause may start or end at any time after `start`, also after the cap: paused time is never working time.

Another example. You finish reading the task at 14:05:00. The person reads the screen and opens a new page at 14:05:50: log a stall at `open`, from 14:05:00 to 14:05:50. Later, the agent shows its last output at 14:14:30, and the person has already seen the change. Nothing happens until the cap at 14:17:00. You said the Level 1 line at 14:16:30, which is not a progress event. Log a stall at `accept`, from 14:14:30 to 14:17:00.

The stall's step is the first step of the job that was not complete when the stall started. A step is complete at this event:

| Step             | Complete when                                                               |
| ---------------- | --------------------------------------------------------------------------- |
| `open`           | The place where the person adds or chooses a repository is on screen.       |
| `add repository` | The practice copy is open as a project.                                     |
| `describe`       | The person sends the agent its first request.                               |
| `plan`           | The person approves a plan, or the agent starts changing files without one. |
| `watch`          | The agent stops working on the change.                                      |
| `review`         | The person has the agent's change in view, as a diff or as changed files.   |
| `accept`         | `verify-accepted.mjs` prints `accepted`.                                    |

`summarise.mjs` holds the step to the one event the sheet always has. Until `first_message_sent`, the step is `open`, `add repository` or `describe`. From that time on, it is never `describe`. A session with no first request keeps to the first three steps.

Use the assist ladder when one stall reaches 120 seconds:

1. Say the Level 1 line from the script.
2. If 120 more seconds pass with no progress event, say the prepared sentence for this step and condition from `$SESSIONS/assists.md`.
3. If 120 more seconds pass with no progress event, end the condition with the closing line. Its outcome is `unfinished`.

A progress event resets the ladder to its start, also when the person returns to an earlier step. Count assists as you deliver them: each rung you say counts once, however many sentences it has, and each fixed reply counts once. The closing line that ends a condition is not an assist. Write each assist's step and level in `notes`; for a fixed reply, write its step and `fixed reply`, such as `accept, fixed reply`. The Level 2 sentences are in `$SESSIONS/assists.md`.

### When the person says "done", and at 12 minutes

Run `verify-accepted.mjs` on this condition's practice copy, out of the person's view. Run only the line for the condition the person is in:

```sh
# Old build
node scripts/first-change/test-kit/verify-accepted.mjs "$SESSIONS/$OLD/repos/report-helpers"
# New build
node scripts/first-change/test-kit/verify-accepted.mjs "$SESSIONS/$NEW/repos/report-helpers"
# T3 Code
node scripts/first-change/test-kit/verify-accepted.mjs "$SESSIONS/$T3/repos/report-helpers"
```

The verifier decides, not you. If the line starts with `accepted`, the condition is over. Copy the time it prints into `accepted`, and copy the fault it names into `task`. If the line starts with `changed` or `nothing` after the person says "done", give the fixed reply from the script. The reply counts as one assist. Let the person go on.

At 12 minutes of working time, stop the person, note the clock time and run the verifier once more. That clock time is the deadline. A line that starts with `accepted` still counts when the time it prints is not after the deadline. A commit that lands after it, for example from a command that was still running when you stopped the person, does not count. Record it as any other `unfinished` session: leave `accepted` empty, write the variant with `/none` in `task` and `none` in `made_by`. Write the printed time and fault only in `notes`.

When two endings fall at once, `accepted` wins over the cap, and the cap wins over the ladder's closing line. A "done" at the cap gets the cap's run of the verifier and no fixed reply.

If the line starts with `verifier error`, the verifier could not answer. That says nothing about the person's work, and it is not an assist. Pause: say "One moment, please.", and note the clock time. Resolve the error. Most often the path is wrong; run the line for this condition again. When the verifier answers, note the clock time, write the pause in `pauses.csv`, and go on as its answer says. If the answer was `accepted`, the condition is over: the commit came before the pause, so the pause takes nothing off the time to it. At the cap, log the pause in the same way. It starts at or after the deadline, so it moves no time and does not move the deadline. An `accepted` on the retry counts by the same rule as above: the commit time it prints must not be after the deadline.

### Outcome

Decide `outcome` in this order:

1. `unfinished`: the verifier never printed `accepted` with a time at or before the deadline, or you ended the condition from the ladder.
2. `aided`: the verifier printed `accepted`, and you delivered at least one assist.
3. `unaided`: the verifier printed `accepted`, and you delivered no assist.

Then decide `made_by` from what you watched. Write `agent` when the agent wrote the fix, also when the person committed or applied the agent's change by hand. Write `hand` when the person typed any part of the fixing lines. Write `none` when the outcome is `unfinished`. The summary counts only `agent` with `unaided` as a success. A fix typed by hand is not a success in this study.

## Check the fix

`verify-accepted.mjs` reads the practice copy and changes nothing in it. It finds the variant from the seed commit. For each branch, it writes the files of the commit at the branch tip to a temporary folder straight from Git's object store, byte for byte, with no checkout: so no filter, attribute or hook of the copy changes what it judges. A link or a submodule inside `src` is a `verifier error`. Then one child process asks the variant's three faulty functions every input their README lists, and the verifier compares each answer with the kit's own implementation of the README's rule. The child runs in the C locale and in UTC, where the copy's own `npm test` runs, so the answer does not depend on your machine's language or time zone. What the library prints cannot change the answer. A child that does not finish within 10 seconds, ends with an error, or gives answers the verifier cannot read is a `verifier error`, and so is a copy with a shallow or grafted history. It prints one line and exits with a code:

| Line starts with | Exit | Meaning                                                                                                                                                    |
| ---------------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accepted`       | 0    | A branch tip fixes a fault. The line names the branch and the fault, and gives the commit time of the first commit on that branch that fixes it.           |
| `changed`        | 3    | A working tree holds a fix that no branch holds, or a branch has commits after the seed that fix nothing.                                                  |
| `nothing`        | 4    | No commit after the seed, and no fix in a working tree.                                                                                                    |
| `verifier error` | 2    | The verifier could not answer, for example because the folder is not a practice copy or its check did not finish. It says nothing about the person's work. |

Accepted means the function agrees with the reference on every input its README lists. The kit claims nothing about other inputs. A correct fix written another way still counts. A commit that changes nothing, a wrong change, and a fix that was later reverted all leave the branch without a fix.

This meaning of "accepted" is provisional, and the owner may change it: a commit on any branch of the practice copy that fixes one planted fault. Every condition reaches it by a different route:

- **Old build.** The old build has no control that commits a change. The person exports a patch, applies it with `git apply`, and commits it.
- **New build.** The redesign's accept step is expected to create a new branch that holds one commit, and to leave the checkout untouched. The verifier reads every branch, so any branch counts.
- **T3 Code.** T3 Code leaves the agent's change in the working tree and does not commit it. The person commits it in the terminal.

The verifier counts a commit on any branch, whoever made it. The old build makes only detached worktrees and no commits. Before the first session, check the same for the new build and for T3 Code: this is the rehearsal. Make a practice copy with the block in [Before each participant](#before-each-participant), let the agent fix a fault, and run the verifier before you accept anything. If the line starts with `accepted`, the tool commits on its own before the person accepts. Then this meaning of "accepted" does not hold for that tool, and the owner must decide again. After the rehearsal, move its copy out as below before you make the first participant's copy at the same path.

After each session, and after the rehearsal, move each practice copy out of its folder. Put the participant's number, or `rehearsal`, in place of `P<n>`:

```sh
mv "$SESSIONS/$OLD/repos/report-helpers" "$SESSIONS/done/P<n>-$OLD"
mv "$SESSIONS/$NEW/repos/report-helpers" "$SESSIONS/done/P<n>-$NEW"
mv "$SESSIONS/$T3/repos/report-helpers" "$SESSIONS/done/P<n>-$T3"
```

## What to record

Fill one sheet row per person per condition, one stall row per stall, and one pause row per pause. Write clock times as `HH:MM:SS` from the session computer's clock, because the verifier prints commit times on that clock. Do not schedule a session that crosses midnight.

| Sheet column                       | What to write                                                                                                                          |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `participant`                      | `P1` to `P5`. Never a name.                                                                                                            |
| `condition`                        | `old`, `new` or `t3`.                                                                                                                  |
| `order_position`                   | `1`, `2` or `3`, from the plan.                                                                                                        |
| `build`                            | The condition's name, a space, then the full commit id `start-build.mjs` prints after "at", or the T3 Code version, mode and folder.   |
| `model`                            | The model and its provider.                                                                                                            |
| `task`                             | The variant and the fault the verifier named, such as `A/plural`. For an `unfinished` session, such as `A/none`.                       |
| `start_state`                      | The value the table in [What is done when the clock starts](#what-is-done-when-the-clock-starts) gives the condition.                  |
| `checks`                           | The checks the tool itself offered: `whitespace` and `repo-tests`, joined by `+`, or `none`.                                           |
| `start`                            | When you finished reading the task.                                                                                                    |
| `first_message_sent`               | When the person first sent the agent a request.                                                                                        |
| `plan_seen`                        | When a plan for the change was first on screen. Empty if none appeared.                                                                |
| `plan_approved`                    | When the person first approved a plan or a request to act. Empty if never. It may come before `plan_seen`.                             |
| `change_seen`                      | When the person first had the agent's change in view.                                                                                  |
| `checks_seen`                      | When a test or check result for the change was first on screen, whoever ran it.                                                        |
| `accepted`                         | The time the verifier printed. Empty if it never printed `accepted`, or printed a time after the deadline.                             |
| `seconds_to_first_accepted_change` | Leave it empty. `summarise.mjs` computes the working time from `start` to `accepted`.                                                  |
| `made_by`                          | `agent`, `hand` or `none`.                                                                                                             |
| `outcome`                          | `unfinished`, `aided` or `unaided`.                                                                                                    |
| `assists`                          | How many assists you delivered: each rung of the ladder once, each fixed reply once. The closing line is not one.                      |
| `stalls_over_30s`                  | How many stall rows this session has.                                                                                                  |
| `ease_rating`                      | The person's answer from 1 to 7.                                                                                                       |
| `notes`                            | Each assist's step and level (`fixed reply` for a fixed reply), mode changes, and anything else. Quote any cell that contains a comma. |

| Stall column               | What to write                                                                                                                 |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `participant`, `condition` | As on the sheet.                                                                                                              |
| `start`                    | When the stall started: the clock time of the last progress event.                                                            |
| `end`                      | When it ended: the clock time of the next progress event, or the end of the condition.                                        |
| `step`                     | One of `open`, `add repository`, `describe`, `plan`, `watch`, `review`, `accept`, never a step done before the clock started. |
| `looking_for`              | What the person was trying to find or do.                                                                                     |
| `said`                     | What the person said, in your words.                                                                                          |

| Pause column               | What to write                                              |
| -------------------------- | ---------------------------------------------------------- |
| `participant`, `condition` | As on the sheet.                                           |
| `start`                    | The clock time you paused.                                 |
| `end`                      | The clock time you went on.                                |
| `reason`                   | What the verifier printed, in short, and what resolved it. |

`summarise.mjs` refuses a sheet or a log with a problem, and names the row. For example, it refuses a time before `start` or past the cap, a plan, an approval or the agent's change in view before the first request, an empty `build`, `model`, `task` or `made_by`, a `build` that does not start with the condition's one name, a `start_state` the condition does not have, a row that does not match the plan, a stall at a step done before the clock started, a stall whose step disagrees with the first request, a Rakazo condition with two commits, a stall under 30 seconds of working time, a stall with a progress time of its session inside it, two pauses or two stalls of one session that overlap (one may end where the next starts), a stall that ends past the cap, and a stall count that differs from the stall log. It checks the rows against each other, and it cannot see progress nobody wrote down.

### Keep study data out of the repository

This repository is public. Keep filled sheets, logs, notes and recordings in `$SESSIONS`, which is outside the repository. In `notes`, `looking_for`, `said` and `reason`, paraphrase anything that could identify a person. Do not quote it. Delete the recordings once the stall log is complete.

A repository check fails when `sheet.csv`, `stalls.csv` or `pauses.csv` here holds anything but its header and example row, or when any other `.csv` file sits in this folder. Fill `assists.md` in `$SESSIONS`, not here.

## Summarise

```sh
node scripts/first-change/test-kit/summarise.mjs "$SESSIONS/sheet.csv" "$SESSIONS/stalls.csv" "$SESSIONS/pauses.csv"
```

The summary has a section for each condition. Its first line gives the steps where two or more people stalled over 60 seconds of working time, counting each person once across first and later encounters; the pass line reads it. Then first encounters and later encounters each give:

- How many sessions ended with the agent's fix committed, unaided.
- How many were aided, typed by hand, or unfinished. Each session counts once: a person who typed the fix after an assist counts under typed by hand, so aided counts only fixes the agent wrote.
- The seconds of working time to the agent's unaided fix, for each person.
- The stalls at each step, with `n/a` for a step done before the clock started.
- The steps where two or more people in that group stalled over 60 seconds.

If a stall of 120 seconds or more of working time sits in a session with no assist, the summary lists it under `Script deviations`. The ladder gives the Level 1 line at 120 seconds, so either a rung was missed or the row is wrong. The summary counts the session as recorded and still exits with 0. Check each listed row against your notes and the recording before you read the counts.

The summary refuses a sheet without all 15 sessions. To read a partial sheet during the study, add `--interim`. The summary then starts with a line that says it is incomplete and decides nothing. Every summary ends with the same line, with the number of people in the sheet: these are counts from that many people, with learning between conditions, not rates.

## Stop the builds

When the study is over, stop each app with Ctrl-C, then stop each build's database:

```sh
node scripts/first-change/test-kit/start-build.mjs --dir "$SESSIONS/$OLD" --stop
node scripts/first-change/test-kit/start-build.mjs --dir "$SESSIONS/$NEW" --stop
```

The kit removes its own database container on `--stop`, and nothing else. The database lives in the container's own volume, so it goes with the container: the kit runs `docker rm --force --volumes` on the container's id. It knows the container only by the id Docker gave it, which the manifest records, and it never removes anything by name. It passes the container through the same gate as a start: Docker must answer for that id with that container, and the container must carry both of the build's labels. If anything else is there, for example another container with the build's label, or Docker does not answer, it refuses: it exits with 2, changes nothing, and says what it found.

It deletes no file and no folder. When it is done, it lists what is left: the checkout, `data`, `workspaces`, `repos` and the manifest, with commands to look at them, starting with `git -C <checkout> status --ignored --short`. `data` and `workspaces` hold the app's files, `repos` may hold a practice copy, and the manifest holds the build's passwords. Keep what the study needs in `$SESSIONS/done`, then delete the rest by hand. `git worktree remove` deletes ignored files in the checkout, such as `.env.local`, without asking, so look first. The script prints the two commands that delete the checkout: `git worktree unlock`, then `git worktree remove`.

## Decisions the owner can change

The kit makes these choices. Each one is the owner's to change before the first session.

- The meaning of "accepted", which is provisional: a commit on any branch of the practice copy that fixes one planted fault, as the kit's check proves.
- The pass line, and that its line 2 counts later encounters on the new build.
- The plan, which gives the new build two first encounters. The option: all five people meet the new build first. That gives five first encounters of the new build, and a problem that stops one newcomer in three then shows up with a probability of 1 − (2/3)⁵ ≈ 0.87. The cost: nobody meets the old build or T3 Code first, so those conditions give no clean newcomer read. They serve only to compare stalls, and those stalls all come after learning. To take the option, change the table above and `PLAN` in `summarise.mjs` together.
- A fix typed by hand is not a success.
- The 12-minute cap, the 30-second stall threshold, the 120 seconds before each assist, and the 60-second shared-stall test.
- You sign up, connect the model, and turn on Projects in Labs and in the Space before the person arrives.
- You add the practice copy to T3 Code, and T3 Code starts in its default mode in the project folder.
- Repository checks run in `node:24-alpine`. Without a check image, Rakazo runs only its whitespace check.
- The same model in all three conditions.
