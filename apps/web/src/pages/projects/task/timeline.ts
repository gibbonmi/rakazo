import type {
  DevPlanRevision,
  DevTaskDetail,
  MessageBlock,
  ThreadMessage,
  ThreadSnapshot,
} from "@rakazo/contracts";
import { isRunWorking } from "@rakazo/core";
import { approvedCurrentPlan, hasActiveGrant, latestPlanRevision } from "../inspector-helpers";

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

function planItems(task: DevTaskDetail): TimelineItem[] {
  const plan = latestPlanRevision(task);
  if (!plan) return [];
  const approved =
    approvedCurrentPlan(task)?.id === plan.id && hasActiveGrant(task, plan, "workspace.write");
  return [
    {
      kind: "plan",
      // One card for the task's plan: a revision replaces its content, not the row.
      key: "plan",
      at: plan.createdAt,
      plan,
      revision: plan.version > 1 ? plan.version : null,
      standing: approved ? "approved" : "draft",
    },
  ];
}

export function timelineItems(
  task: DevTaskDetail,
  snapshot: ThreadSnapshot | null,
): TimelineItem[] {
  // A stable sort keeps what was said ahead of what it led to when both carry one instant.
  return [...saidItems(snapshot), ...planItems(task)].sort(
    (a, b) => Date.parse(a.at) - Date.parse(b.at),
  );
}
