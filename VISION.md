# Vision

Rakazo exists so that an engineer who has never handed a whole change to an agent can do it and get the change accepted into their own repository, unaided.
It serves engineers who know Git, diffs, checks and pull requests but lack the habit of delegating: how to scope a task, what the agent may do without asking, whether it is working or stuck, and how much review a result needs.
It serves them without taking away their choice of models, infrastructure, or where their data lives.
It owns one thing: the place where a person hands work to an agent, sees the agent do it, and decides what to keep.

## Tasks in front, teammates behind

Putting tasks in front is the current [working assumption](docs/context/first-change.md#working-assumptions).
A task is one scoped change with its own thread, plan, diff and checks, from the request to an accepted change.
The agent that does a task is a bot: a continuing identity whose memory, routines and computer persist across tasks.
A bot works in the background, returns with a result, and asks for help only when it needs information, judgment, authorization, or protected input.
A bot remains available for conversation while its work continues.
Useful work lands in the destination where it belongs, such as a branch in the person's repository, instead of ending as an unsupported claim in chat.
Changes that make a bot forget between tasks, or reduce it to a prompt preset, work against the product.

## Ownership includes choice

The complete core product runs on infrastructure controlled by its operator under an open-source license.
No hosted vendor is required for models, computers, memory, voice, integrations, or another core workflow.
External services remain optional choices behind provider-neutral contracts, and new providers reuse shared contracts and deterministic offline conformance tests.
Bot state remains inspectable, exportable, recoverable, and portable across provider failure or replacement.
A managed Rakazo service may improve convenience, but it does not become a hidden dependency of the self-hosted core.

## One product across every surface

Web, Electron, mobile, and messaging surfaces expose the same bots and durable state through shared product contracts.
Core workflows work on every applicable surface or degrade safely for an explicit reason.
The [first-change path](docs/context/first-change.md) runs on web and desktop, where the person's repository is. Mobile does not offer it, and that is a stated gap, not a parity failure.
Shared behavior, orchestration, and reusable interface logic live in shared packages.
Platform-specific code is reserved for native navigation, storage, permissions, and interactions that genuinely differ.

## Computers are durable places

A computer is persistent working state even when its underlying process, container, or virtual machine is suspended or replaced.
Shared working state respects explicit trust boundaries, and simultaneous work does not silently couple control.
Private working state remains available when collaboration would cross those boundaries.
User takeover grants exclusive control of the relevant screen without unnecessarily blocking unrelated work.

## Visible work, rigorous underneath

Chat shows the bot's response, useful progress, results, and genuine requests for help rather than its internal tool lifecycle.
Every screen on the first-change path closes both of Norman's gulfs: the person can tell what to do and how, and can tell what happened and whether it worked.
The task view, unlike a chat, shows the work itself: the plan, the command that is running, its output, the diff and the checks.
The bot's own words do not stand in for the plan, the running command, its output, the diff or the check results. They carry what those cannot: a question or a decision.
The interface removes explanatory copy and persistent chrome unless they change a decision, and advanced capability appears progressively when relevant.
On web and desktop, live state, such as whether the agent is working, waiting for the person, or stuck, is always in view and never behind a disclosure.
Frontends express intent and render state while the backend owns orchestration, authorization, validation, retries, recovery, and provider translation.
Routines remain scheduled prompts rather than becoming a visual workflow language.
Implementation complexity is acceptable only when it protects a real boundary or makes the user experience simpler and more reliable.

## Trust is explicit and verified

Spaces are authorization boundaries across which private chats, files, memory, computers, and integrations do not mix implicitly.
Sharing a bot transfers an intentional configuration, not its computer, credentials, files, private memory, or history.
Consequential actions follow the owner's approval mode and lists, and an automated review that errors or is unsure asks rather than silently acting.
Accepting or undoing a change is explicit and reversible, and never discards the person's work.
Authentication, secret handling, sandbox boundaries, host commands, and integrations are treated as security-sensitive product behavior.
Important effects are verified independently, recovery preserves known-good user state, and core tests remain deterministic and offline by default.

## Scope

Rakazo is not a model provider, a hosted-only service, a general virtual-machine manager, a visual workflow builder, or a CI system.
The checks a task shows are the repository's own checks, run in the task's worktree, not a CI service.
Rakazo does not promise that a trusted host computer or third-party destination is isolated from data deliberately sent to it.
[PRODUCT.md](PRODUCT.md) defines behavior by capability and identifies intended changes that are not yet implemented.
Implementation plans and technical documentation explain mechanics; they follow this vision and the product definition.
A change aligns when it strengthens persistent useful work, work a person can see and check, user ownership, safe autonomy, shared product behavior, or calm interaction without weakening an explicit boundary.
A change should be resisted when it creates mandatory lock-in, fragments the product by surface, makes the person operate internal machinery such as ids, retries or provider settings to get a result, weakens ownership or isolation, or adds capability without a durable place in a bot's work.
