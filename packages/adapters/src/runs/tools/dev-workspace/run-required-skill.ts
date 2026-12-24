import { terminatingToolResult } from "../../../approvals/approval-effect.js";
import type { RequiredSkillProblem } from "../../../dev-workspace/dev-workspace.prompt.js";
import {
  requiredSkillBlock,
  requiredSkillRefusal,
} from "../../../dev-workspace/dev-workspace.prompt.js";
import { skillNameInNfc, skillReadFromTool } from "../../../tools/skill-tools.js";
import type { RunContext } from "../../assembly/run-context.js";
import { refusal } from "../../turn/tool-refusal.js";

const MAX_PLAN_REFUSALS = 3;

export function noteLoadedSkill(ctx: RunContext, read: Record<string, unknown>): void {
  if (typeof read.name !== "string" || read.file !== undefined) return;
  const name = skillNameInNfc(read.name);
  ctx.state.loadedSkills ??= new Map();
  if (!ctx.state.loadedSkills.has(name)) ctx.state.loadedSkills.set(name, false);
}

export function markSkillsRead(ctx: RunContext): void {
  const { loadedSkills } = ctx.state;
  if (!loadedSkills) return;
  for (const name of loadedSkills.keys()) loadedSkills.set(name, true);
}

export async function refusePlanWithoutSkill(ctx: RunContext, taskId: string) {
  const { deps, run, state } = ctx;
  const task = await deps.prisma.devTask.findUnique({
    where: { id: taskId },
    select: { project: { select: { requiredSkill: true } } },
  });
  const skill = task?.project.requiredSkill;
  if (!skill || state.loadedSkills?.get(skillNameInNfc(skill))) return undefined;

  let problem: RequiredSkillProblem = "not_loaded";
  if (!ctx.tools.offered.some((tool) => tool.name === "skill_read")) problem = "skill_read_off";
  else if ("error" in (await skillReadFromTool(deps.prisma, run, { name: skill })))
    problem = "missing";
  state.planRefusals = (state.planRefusals ?? 0) + 1;
  const code = "dev_task_required_skill";
  if (state.planRefusals < MAX_PLAN_REFUSALS)
    return refusal(code, requiredSkillRefusal(skill, problem));
  const block = requiredSkillBlock(skill, problem);
  return terminatingToolResult(block, refusal(code, block));
}
