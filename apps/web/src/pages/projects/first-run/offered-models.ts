import type { Bot } from "@rakazo/contracts";
import type { ConnectedModelChoice } from "@rakazo/core";
import { modelOptionKey } from "../../../lib/models/model-catalog";

export function offeredModels(
  connected: ConnectedModelChoice[],
  bot: Pick<Bot, "modelProvider" | "modelId"> | null,
): ConnectedModelChoice[] {
  if (connected.length > 1) return connected;
  if (!bot?.modelProvider || !bot.modelId) return [];
  const own = modelOptionKey(bot.modelProvider, bot.modelId);
  return connected.filter((option) => option.key !== own);
}
