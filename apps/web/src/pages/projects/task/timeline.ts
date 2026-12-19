import type {
  DevCandidateFile,
  DevPlanRevision,
  DevTaskCheck,
  DevTaskDetail,
  MessageBlock,
  ThreadMessage,
  ThreadSnapshot,
} from "@rakazo/contracts";
import { isRunWorking } from "@rakazo/core";
import {
  approvedCurrentPlan,
  hasActiveGrant,
  latestPlanRevision,
  planBeforeStartOver,
} from "../plan-state";

type Block<Kind extends MessageBlock["kind"]> = Extract<MessageBlock, { kind: Kind }>;

type SaidBlock = Block<"text" | "progress" | "thinking" | "subagent" | "ask" | "tool_question">;

/** One row of the thread, in time order. Nothing in the thread renders from the raw snapshot. */
export type TimelineItem = { key: string; at: string } & (
  | { kind: "message"; message: ThreadMessage; block: SaidBlock; live: boolean }
  | {
      kind: "activity";
      steps: Block<"steps">["steps"];
      durationMs: number | undefined;
      live: boolean;
    }
  | {
      kind: "plan";
      plan: DevPlanRevision;
      /** Numbered only once the plan has been revised. */
      revision: number | null;
      standing: "draft" | "approved";
    }
  | { kind: "edit"; file: DevCandidateFile }
  | { kind: "check"; run: DevTaskCheck }
  /** The agent has the turn; `since` is when anything last arrived. */
  | { kind: "tail"; since: number }
);

function blockItem(
  message: ThreadMessage,
  block: MessageBlock,
  index: number,
  live: boolean,
): TimelineItem | null {
  const base = { key: `${message.id}:${index}`, at: message.createdAt, live };
  switch (block.kind) {
    case "steps":
      return { ...base, kind: "activity", steps: block.steps, durationMs: block.durationMs };
    case "text":
    case "progress":
    case "thinking":
    case "subagent":
    case "ask":
    case "tool_question":
      return { ...base, kind: "message", message, block };
    default:
      return null;
  }
}

function saidItems(snapshot: ThreadSnapshot | null): TimelineItem[] {
  if (!snapshot) return [];
  const run = snapshot.run && isRunWorking(snapshot.run.status) ? snapshot.run : null;
  return snapshot.messages.flatMap((message) => {
    const live = run !== null && (message.id.startsWith("progress:") || message.runId === run.id);
    return message.blocks.flatMap((block, index) => blockItem(message, block, index, live) ?? []);
  });
}

function planItem(plan: DevPlanRevision, approved: boolean): TimelineItem {
  return {
    kind: "plan",
    // One card for the task's plan: a revision replaces its content, not the row.
    key: "plan",
    at: plan.createdAt,
    plan,
    revision: plan.version > 1 ? plan.version : null,
    standing: approved ? "approved" : "draft",
  };
}

function planItems(task: DevTaskDetail): TimelineItem[] {
  const plan = latestPlanRevision(task);
  if (!plan) return [];
  const approved =
    approvedCurrentPlan(task)?.id === plan.id && hasActiveGrant(task, plan, "workspace.write");
  return [planItem(plan, approved)];
}

/** A candidate holds the whole change so far, so an edit is what differs from the one before. */
function editItems(task: DevTaskDetail): TimelineItem[] {
  const written = new Map<string, string>();
  return task.candidates
    .filter((candidate) => candidate.workspaceGeneration === task.workspaceGeneration)
    .toSorted((a, b) => a.sequence - b.sequence)
    .flatMap((candidate) =>
      candidate.changedFiles
        .filter((file) => written.get(file.path) !== file.patch)
        .map((file) => {
          written.set(file.path, file.patch);
          const key = `edit:${candidate.id}:${file.path}`;
          return { key, at: candidate.createdAt, kind: "edit" as const, file };
        }),
    );
}

function checkItems(task: DevTaskDetail): TimelineItem[] {
  return task.checks
    .filter((run) => run.workspaceGeneration === task.workspaceGeneration)
    .map((run) => ({
      // A row that fails must mount afresh to arrive open.
      key: `check:${run.id}:${run.status}`,
      at: run.startedAt ?? run.createdAt,
      kind: "check",
      run,
    }));
}

/** When anything last arrived about the task: what a quiet spell is counted from. */
export function lastEventAt(
  task: DevTaskDetail,
  snapshot: ThreadSnapshot | null,
  heardAt: number,
): number {
  const stamps = [
    task.updatedAt,
    snapshot?.run?.createdAt,
    ...(snapshot?.messages.map((message) => message.createdAt) ?? []),
    ...task.candidates.map((candidate) => candidate.createdAt),
    ...task.checks.flatMap((run) => [run.createdAt, run.startedAt, run.finishedAt]),
  ];
  return Math.max(heardAt, ...stamps.flatMap((at) => (at ? [Date.parse(at)] : [])));
}

export function timelineItems(
  task: DevTaskDetail,
  snapshot: ThreadSnapshot | null,
  quietSince: number | null,
): TimelineItem[] {
  // A stable sort keeps what was said ahead of what it led to when both carry one instant.
  const items = [
    ...saidItems(snapshot),
    ...planItems(task),
    ...editItems(task),
    ...checkItems(task),
  ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  // Waiting for a yes again, it goes where the next move is made rather than where it was written.
  const again = planBeforeStartOver(task);
  if (again) items.push(planItem(again, false));
  if (quietSince === null) return items;
  const at = new Date(quietSince).toISOString();
  return [...items, { key: "tail", at, kind: "tail", since: quietSince }];
}
