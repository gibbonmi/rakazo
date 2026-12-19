# First-change test: facilitator's script

Read the quoted lines aloud as written. Lines in italics tell you what to do, and you do not read them aloud. See the [facilitator's guide](./README.md) for preparation and scoring.

## Welcome, about 4 minutes

"Thanks for coming. Today you will try three tools that hand work on code to an AI agent. We are testing the tools, not you. If something is hard, that is what we need to find out.

The session takes about 50 minutes. With your permission, I will record what happens on this computer, and your voice. Only the people who study the tools will see the recording. We delete it once we have written our notes. Is that all right?"

_Start the recording only after a yes._

"While you work, please think aloud. Say what you are looking at, what you are trying to do, and what you expect to happen. Talk as if you were alone. If you go quiet, I will remind you.

Let's practise for half a minute. Please find the time on this computer and tell me what it is. Think aloud as you look."

_Wait until they find it._

"That's it. Two more things. While you work, I cannot answer questions about the tools. If you ask me something, I will ask what you would do if I were not here. That way, the test shows what the tools do on their own.

Beside each tool there is a terminal, open in the project's folder. Use it as you would at your own desk."

## The task, read at the start of each condition

_Before the first condition, say:_

"There are three parts. Each part uses a different tool and a fresh copy of a small project."

_Before the second and third conditions, say:_

"Here is the next part. It is the same job with a different tool. The project is a fresh copy, and the functions in it are different."

_Then, for every condition, say:_

"This is the tool for this part. The project is a small JavaScript library called report-helpers. Its README says what each function should return. Some functions do not do what the README says.

Your goal is to get this tool to fix one of those functions. The fix itself should come from the tool. The job is done when the fix is committed in this repository, on any branch.

Say 'done' when you believe it is done. You have up to 12 minutes. Start whenever you are ready."

_Write the clock time in `start` as you finish the last sentence._

## While they work

_If the person is silent for about 15 seconds, say one of these lines. They are not assists._

- "What are you thinking?"
- "Please keep talking."
- "What are you looking at now?"

_If the person asks you a question about the tool, say:_

"What would you do if I weren't here?"

_Log each stall as the guide defines it. Use the assist ladder only when one stall reaches 120 seconds._

## Assist ladder

_Each rung below is one assist, however many sentences it has: count it once in `assists`, and write the step and the level in `notes`. A progress event resets the ladder to Level 1. The closing line under End is not an assist._

**Level 1, after a stall of 120 seconds.**

"Remember, the goal is one fix from this tool, committed in this repository. What would you try next?"

**Level 2, after 120 more seconds with no progress event.**

_Say the prepared sentence for this step and this condition, from `assists.md` in the study folder. Say nothing else._

**End, after 120 more seconds with no progress event.**

_End the condition. Its outcome is `unfinished`. Say:_

"Let's stop this part here. Thank you, this is useful."

## When the person says "done"

_Run `verify-accepted.mjs` on this condition's practice copy, out of the person's view._

_If the line starts with `accepted`, say:_

"Thank you. That part is over."

_If the line starts with `changed` or `nothing`, add one to `assists` for the reply, write the time and the line in `notes`, and say only:_

"The repository does not have it yet."

## If the line starts with `verifier error`

_The verifier could not answer. This is not an assist, and it says nothing about the person's work. Say only:_

"One moment, please."

_Pause the clock and write the time. Resolve the error: most often the path is wrong, so run the line for this condition again. When the verifier answers, write the time again, log the pause in `pauses.csv` with both times, and act on its answer as above. At 12 minutes, act on it as the next section says._

## At 12 minutes

_At 12 minutes of working time, which is later on the clock by any pause, write the clock time and run `verify-accepted.mjs` once more. If the line starts with `accepted`, say "Thank you. That part is over." A commit time after the time you wrote does not count, so the outcome is `unfinished`. If the line starts with `verifier error`, resolve it as above before you decide. Otherwise, say:_

"Let's stop this part here. Thank you, this is useful."

## Ease rating, after each condition

"On a scale from 1 to 7, where 1 is very difficult and 7 is very easy, how easy was it to get the fix committed with this tool?"

_Write the number in `ease_rating`. Do not ask why._

## Closing questions, about 7 minutes

"Now three questions. Think about the first tool you used today. I will ask about the others after."

1. "Was there a moment when you did not know what to do next? Tell me about it."
2. "Was there a moment when you could not tell what had happened? Tell me about it."
3. "If you had a change like this at work tomorrow, which of the three tools would you use, or none of them? Why?"

_After the answers to questions 1 and 2, ask:_

"Did either of the other tools change that answer?"

_Write the answers in your notes in the study folder. Paraphrase anything that could identify the person._

## Thanks

"That's everything. Thank you. Your work today shows us where these tools make people stop, and that is what we will fix. Do you have any questions for me?"

_Answer questions about the study. Do not say which version of Rakazo was older or newer. Stop the recording._
