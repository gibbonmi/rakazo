import type {
  DevPlanRevision,
  ProjectCheckCommand,
  ProjectPreference,
  TaskPreference,
} from "@rakazo/contracts";
import type { PlanStanding } from "./workspace-task-phase.js";

export const DEV_TASK_COMPUTER_DISABLED_REASON =
  "Shared computer and host shell tools are disabled inside development tasks. Use the task workspace tools instead.";

export const DEV_TASK_MEMORY_DISABLED_REASON =
  "Cross-task memory writes and recall are disabled inside development tasks. Ask the user to promote a preference explicitly in the project instead.";

export const DEV_TASK_HELPER_WRITE_DISABLED_REASON =
  "Helpers inside a development task have read-only access to the task workspace and candidate snapshot.";

export const DEV_TASK_BOT_SETTINGS_DISABLED_REASON =
  "Bot settings and global defaults cannot be changed from inside a development task.";

export const DEV_TASK_PLAN_SAVED_NOTE =
  "Plan saved as draft. End your turn without asking for approval. The user can approve the plan with its Approve button when the task page offers it. An answer or chat message does not approve the plan. After the user approves it, Rakazo tells you so in a line that starts with Current plan.";

export type RequiredSkillProblem = "not_loaded" | "missing" | "skill_read_off";

const REQUIRED_SKILL_PROBLEMS: Record<RequiredSkillProblem, { reason: string; fix: string }> = {
  not_loaded: {
    reason: "it was not read before this one",
    fix: "Ask me again to load it and save the plan",
  },
  missing: {
    reason: "your skills in this space do not include it",
    fix: "Add it under Skills and ask me again",
  },
  skill_read_off: {
    reason: "the Skill read tool is turned off for this bot",
    fix: "Turn it on under Tools in the bot's settings and ask me again",
  },
};

export function requiredSkillBlock(skill: string, problem: RequiredSkillProblem): string {
  const { reason, fix } = REQUIRED_SKILL_PROBLEMS[problem];
  return `The plan was not saved. This project requires the skill ${JSON.stringify(skill)} for plans, and ${reason}. ${fix}. The person who added this repository or a Space owner can also set "Required skill for plans" to None in the project's Preferences.`;
}

export function requiredSkillRefusal(skill: string, problem: RequiredSkillProblem): string {
  if (problem !== "not_loaded")
    return `${requiredSkillBlock(skill, problem)} Only the person can do this, so do not save again in this turn. Reply with the plan and tell them this.`;
  const name = JSON.stringify(skill);
  return `The plan was not saved. This project requires the skill ${name}, and you had not read it in this turn when you sent the plan. Call skill_read with name ${name} and no file, wait for its text, follow it, then call workspace_save_plan again. You can send the same plan.`;
}

type PromptPlan = DevPlanRevision & { standing: PlanStanding };

function planLine(plan: PromptPlan): string {
  if (plan.standing === "before_reset") {
    return `No current plan. Plan v${plan.version} was for the workspace before it was reset: ${plan.summary}`;
  }
  if (plan.standing === "approved") {
    return `Current plan v${plan.version}: saved as a draft by the ${plan.createdByActor}, then approved by the user with the Approve button. The approval allows edits within its write scope. Saving the plan again withdraws the approval, so do that only when the work goes beyond this plan. Summary: ${plan.summary}`;
  }
  return `Current plan v${plan.version} (${plan.standing}, revised by ${plan.createdByActor}): ${plan.summary}`;
}

export function resumePlanNote(plan: PromptPlan): string {
  return `Task status from Rakazo, separate from the user's answer. ${planLine(plan)}`;
}

export function devTaskSystemContext(input: {
  projectName: string;
  repositoryKey: string;
  taskTitle: string;
  taskStatus: string;
  baseRef: string;
  baseCommit: string;
  workspaceGeneration: number;
  isHelper: boolean;
  latestPlan: PromptPlan | null;
  checkCommands: readonly ProjectCheckCommand[];
  projectPreferences: readonly ProjectPreference[];
  taskPreferences: readonly TaskPreference[];
  requiredSkill?: string | null;
}): string {
  const lines: string[] = [
    "## Development Task Workspace",
    `Project: ${input.projectName} (${input.repositoryKey})`,
    `Task: ${input.taskTitle} (status: ${input.taskStatus})`,
    `Pinned base: ${input.baseRef} @ ${input.baseCommit.slice(0, 12)} (workspace generation ${input.workspaceGeneration})`,
    input.isHelper
      ? "Access mode: read-only helper snapshot for this task only."
      : "Access mode: task-isolated native executor. Propose or revise a plan with workspace_save_plan before editing files. File edits only succeed after the user approves the current plan revision and within its write scope.",
  ];
  if (input.latestPlan) {
    lines.push(planLine(input.latestPlan));
    if (input.latestPlan.planSteps.length > 0) {
      lines.push("Plan steps:");
      for (const [index, step] of input.latestPlan.planSteps.entries()) {
        lines.push(
          step.detail
            ? `${index + 1}. ${step.title}: ${step.detail}`
            : `${index + 1}. ${step.title}`,
        );
      }
    }
    if (input.latestPlan.writeScope.length > 0) {
      lines.push(`Approved/proposed write scope: ${input.latestPlan.writeScope.join(", ")}`);
    }
    if (input.latestPlan.namedChecks.length > 0) {
      lines.push(`Planned checks: ${input.latestPlan.namedChecks.join(", ")}`);
    }
  } else {
    lines.push(
      "No plan saved yet. Inspect the repository first, then save a plan with workspace_save_plan.",
    );
  }
  if (input.checkCommands.length > 0) {
    lines.push(
      `Available project checks: ${input.checkCommands.map((check) => check.name).join(", ")}`,
    );
  }
  if (input.requiredSkill && !input.isHelper) {
    lines.push(
      `Required skill for plans: ${input.requiredSkill}. In each turn that saves a plan, load it with skill_read in an earlier step than workspace_save_plan and follow it. Its text in a message or an earlier turn does not count.`,
    );
  }
  if (input.projectPreferences.length > 0) {
    lines.push("Project preferences (explicitly promoted by user):");
    for (const preference of input.projectPreferences) {
      lines.push(`- ${preference.label}: ${preference.value}`);
    }
  }
  if (input.taskPreferences.length > 0) {
    lines.push("Task-local preference overrides:");
    for (const preference of input.taskPreferences) {
      lines.push(`- ${preference.label}: ${preference.value}`);
    }
  }
  lines.push(
    "Stay strictly within this task's thread and workspace. Do not reference or attempt to read other tasks, direct chats, or shared computers.",
  );
  return lines.join("\n");
}
