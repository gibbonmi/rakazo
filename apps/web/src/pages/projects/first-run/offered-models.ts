import type { Bot } from "@rakazo/contracts";
import type { ConnectedModelChoice } from "@rakazo/core";
import { modelOptionKey } from "../../../lib/models/model-catalog";

/**
 * The connected models worth offering beside the bot's own: none unless there is a second one to
 * pick, that is, two connected models or one the bot is not set to.
 */
export function offeredModels(
  connected: ConnectedModelChoice[],
  bot: Pick<Bot, "modelProvider" | "modelId"> | null,
): ConnectedModelChoice[] {
  if (connected.length > 1) return connected;
  if (!bot?.modelProvider || !bot.modelId) return [];
  const own = modelOptionKey(bot.modelProvider, bot.modelId);
  return connected.filter((option) => option.key !== own);
}
