import type { ConnectedModelChoice } from "@rakazo/core";
import { modelOptionKey } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { offeredModels } from "./offered-models";

const connected = (modelId: string): ConnectedModelChoice =>
  ({
    key: modelOptionKey("anthropic", modelId),
    provider: "anthropic",
    modelId,
    label: modelId,
  }) as ConnectedModelChoice;

const bot = { modelProvider: "anthropic", modelId: "model-a" };

describe("the models offered for a task", () => {
  it("offers none when the one connected model is the bot's own, or the bot names none", () => {
    expect(offeredModels([connected("model-a")], bot)).toEqual([]);
    expect(offeredModels([connected("model-a")], { modelProvider: null, modelId: null })).toEqual(
      [],
    );
  });

  it("offers a second model, whether or not the bot's own is connected", () => {
    expect(offeredModels([connected("model-b")], bot)).toHaveLength(1);
    expect(offeredModels([connected("model-a"), connected("model-b")], bot)).toHaveLength(2);
  });
});
