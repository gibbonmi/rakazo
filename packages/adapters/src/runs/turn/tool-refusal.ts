import { containsSecret } from "@rakazo/core";
import { LOCATION_INPUT_UNAVAILABLE } from "../../personal-calendar/mac-app.prompt.js";
import type { RunContext } from "../assembly/run-context.js";

const codes = new WeakMap<object, string>();

/**
 * A refusal the model reads, tagged with a fixed code for the logs. The sentence can name bots,
 * arguments or sites the run was given, so only the code is ever logged.
 */
export function refusal(code: string, error: string): { error: string } {
  const refused = { error };
  codes.set(refused, code);
  return refused;
}

/**
 * The code a refusal was tagged with, or undefined for any other result. A runtime's result, or
 * one that ends the turn, holds the refusal in its details.
 */
export function refusalCode(result: unknown): string | undefined {
  if (!result || typeof result !== "object") return undefined;
  return codes.get(result) ?? refusalCode((result as { details?: unknown }).details);
}

/** A logged refusal: its code, and the connector tool a catalog call resolved to, if any. */
export type ToolRefusal = { code: string; target?: string };

export function locationInputRefusal(ctx: RunContext, input: unknown) {
  const coordinates = ctx.state.locationSecrets;
  if (coordinates && containsSecret(input, coordinates))
    return refusal("location_disclosure", LOCATION_INPUT_UNAVAILABLE);
}
