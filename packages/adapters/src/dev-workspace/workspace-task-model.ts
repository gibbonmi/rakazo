import { ClientError } from "@rakazo/core";
import type { Bot, DevTask } from "@rakazo/db";
import { readSpacePolicy } from "@rakazo/db";
import type { BotModelChangeDeps } from "../models/model-selection.js";
import { validateBotModelChange } from "../models/model-selection.js";
import type { DevWorkspaceDeps, WorkspaceActor } from "./workspace-service-shared.js";

export type TaskModelDeps = DevWorkspaceDeps & { modelChange: BotModelChangeDeps };

type TaskModel = Pick<DevTask, "modelProvider" | "modelId" | "thinkingLevel">;
type BotModel = Pick<Bot, "modelProvider" | "modelId" | "modelCredentialId">;

const FOLLOWS_BOT: TaskModel = { modelProvider: null, modelId: null, thinkingLevel: null };

/**
 * Refuses a model the person's connections do not offer, or an effort the model does not have.
 * An unchanged choice is not checked again, so a saved one that is no longer offered stays on
 * the task until the person picks another.
 */
export async function assertTaskModelOffered(
  deps: TaskModelDeps,
  actor: WorkspaceActor,
  bot: BotModel,
  input: Partial<TaskModel>,
  saved: TaskModel = FOLLOWS_BOT,
): Promise<void> {
  const {
    modelProvider = saved.modelProvider,
    modelId = saved.modelId,
    thinkingLevel = saved.thinkingLevel,
  } = input;
  if (
    modelProvider === saved.modelProvider &&
    modelId === saved.modelId &&
    thinkingLevel === saved.thinkingLevel
  )
    return;

  const picked = modelProvider && modelId ? { provider: modelProvider, model: modelId } : null;
  const runsOn = picked ?? (await modelWithoutPick(deps, actor, bot));
  const result = await validateBotModelChange(deps.modelChange, {
    userId: actor.userId,
    spaceId: actor.spaceId,
    ...runsOn,
    thinkingLevel,
    current: picked ? { provider: saved.modelProvider, model: saved.modelId } : runsOn,
  });
  if (!result.ok) throw new ClientError("BAD_REQUEST", result.error);
}

async function modelWithoutPick(deps: TaskModelDeps, actor: WorkspaceActor, bot: BotModel) {
  const { model } = await readSpacePolicy(deps.prisma, actor.spaceId);
  return model
    ? { provider: model.provider, model: model.modelId }
    : { provider: bot.modelProvider, model: bot.modelId, credentialId: bot.modelCredentialId };
}
