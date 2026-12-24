# Projects

Look for `devWorkspace` in the [RPC contract](../../packages/contracts/src/dev-workspace/dev-workspace-rpc.ts).
[API routes](../../apps/api/src/routes/dev-workspace.ts) and
[agent tools](../../packages/adapters/src/runs/tools/dev-workspace/run-tools-dev-workspace.ts) share the
[workspace services](../../packages/adapters/src/dev-workspace/workspace-service.ts).

## Connections across modules

- **Access.** For missing projects, check [operator setup](../self-host-configuration.md#projects-for-local-git-repositories)
  and the [Labs gate](../../apps/api/src/routes/context.ts). For private task access, compare
  [thread targeting](../../apps/api/src/threads/thread-target.ts),
  [run assembly](../../packages/adapters/src/runs/assembly/run-assembly-records.ts) and
  [`assertAuthorizedDevTask`](../../packages/adapters/src/dev-workspace/workspace-service-shared.ts).
- **Approvals.** [Edits](../../packages/adapters/src/dev-workspace/workspace-execution-service.ts)
  and [checks](../../packages/adapters/src/dev-workspace/workspace-checks-service.ts)
  use the same [grant policy](../../packages/adapters/src/dev-workspace/workspace-plan-grants.ts)
  with distinct operations.
- **Required skill.** Before a bot's plan is saved,
  [`refusePlanWithoutSkill`](../../packages/adapters/src/runs/tools/dev-workspace/run-required-skill.ts) compares the
  project's `requiredSkill` with the skills its own turn loaded. Those names travel in the turn
  checkpoint, beside the messages that hold the skill's text. A plan saved on the page skips this.
  A load counts once the runtime says the model may have read it (`onToolResultsRead`). Pi says so
  as each response starts. An agent CLI hides its responses, so there it is as each call arrives.
- **Candidate history.** Approved edits and drift capture both
  [publish a snapshot](../../packages/adapters/src/dev-workspace/workspace-candidates.ts).
  Drift capture publishes nothing when the files already match the task's current change.
- **Helper permissions.** Compare what [tool selection](../../packages/adapters/src/runs/tools/run-tool-selection.ts)
  offers with what the agent tool handlers allow on direct calls.
- **Interrupted checks.** [Task reconciliation](../../packages/adapters/src/dev-workspace/workspace-tasks-service.ts)
  and the [backup job](../../packages/adapters/src/runs/wakeups/background-job-handlers.ts)
  share [`recoverOrphanedChecks`](../../packages/adapters/src/dev-workspace/workspace-check-recovery.ts).
  Taking the task writer lease also runs `interruptChecksLeftByEarlierWriter`, fenced by
  `assertLeaseHeld`.
- **Task phase.** The task list and the task page carry one `phase` from
  [`taskPhase`](../../packages/adapters/src/dev-workspace/workspace-task-phase.ts).
  [Settling a check](../../packages/adapters/src/dev-workspace/workspace-checks-service.ts) and
  restoring passed checks after a failed read share `everyNamedCheckPassed`.
- **Task model.** What a task's page and `capabilities.newTaskModels` name, and what the turn runs,
  come from the same steps in
  [`run-model-choice.ts`](../../packages/adapters/src/runs/turn/run-model-choice.ts). A task's own
  model is pinned, so its turn fails rather than fall back. The report writes nothing and answers
  within 1.5 seconds; a model it could not check by then is `unconfirmed`, not reported as running.
- **Stale web or desktop state.** Follow the `projects` signal from
  [the Projects screen's reads](../../apps/web/src/pages/projects/screen/use-projects-data.ts) to
  [query invalidation](../../apps/web/src/lib/query/space-changes.ts).

## Focused verification

- Git, checks and tool access — `pnpm exec vitest run packages/adapters/src/dev-workspace run-tools-dev-workspace`.
  For container isolation, follow the [offline image instructions](../../infra/sandboxes/workspace-checks/README.md).
- Approvals, drift and recovery — `pnpm test:integration --spec=dev-workspace.postgres.test.ts`.
- Thread privacy — `pnpm test:integration --spec=dev-task-privacy.postgres.test.ts`.
- Web and desktop — `pnpm exec vitest run apps/web/src/pages/projects`. Leave the
  [two-task restart journey](../../apps/web/e2e/projects/two-task-journey.spec.ts) to CI.
