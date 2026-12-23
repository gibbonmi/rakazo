import { ClientError } from "@rakazo/core";
import type { DevTask } from "@rakazo/db";
import { readSpacePolicy } from "@rakazo/db";
import type { BotModelChangeDeps } from "../models/model-selection.js";
import { validateBotModelChange } from "../models/model-selection.js";
import type { DevWorkspaceDeps, WorkspaceActor } from "./workspace-service-shared.js";

export type TaskModelDeps = DevWorkspaceDeps & { modelChange: BotModelChangeDeps };

type TaskModel = Pick<DevTask, "modelProvider" | "modelId" | "thinkingLevel">;

const FOLLOWS_BOT: TaskModel = { modelProvider: null, modelId: null, thinkingLevel: null };

const sameChoice = (a: TaskModel, b: TaskModel) =>
  a.modelProvider === b.modelProvider &&
  a.modelId === b.modelId &&
  a.thinkingLevel === b.thinkingLevel;

export async function assertTaskModelOffered(
  deps: TaskModelDeps,
  actor: WorkspaceActor,
  bot: TaskModel,
  input: Partial<TaskModel>,
  saved: TaskModel = FOLLOWS_BOT,
): Promise<void> {
  const {
    modelProvider = saved.modelProvider,
    modelId = saved.modelId,
    thinkingLevel = saved.thinkingLevel,
  } = input;
  const choice = { modelProvider, modelId, thinkingLevel };
  if (!modelProvider || !modelId || sameChoice(choice, saved) || sameChoice(choice, bot)) return;

  const locked = (await readSpacePolicy(deps.prisma, actor.spaceId)).model;
  const lockReplacesChoice =
    locked && (locked.provider !== modelProvider || locked.modelId !== modelId);
  if (lockReplacesChoice) return;

  const result = await validateBotModelChange(deps.modelChange, {
    userId: actor.userId,
    spaceId: actor.spaceId,
    provider: modelProvider,
    model: modelId,
    thinkingLevel,
    current: locked
      ? { provider: locked.provider, model: locked.modelId }
      : { provider: saved.modelProvider, model: saved.modelId },
  });
  if (!result.ok) throw new ClientError("BAD_REQUEST", result.error);
}
