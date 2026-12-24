import type { AgentRunModel } from "@rakazo/adapter-kit";
import type { NextRunModel, SpacePolicy } from "@rakazo/contracts";
import { readSpacePolicy } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { approvedModelCreditOffering } from "../../model-credits/offerings.js";
import type { SavedDeploymentModel } from "../../models/deployment-model.js";
import { resolveDeploymentModel } from "../../models/deployment-model.js";
import type { DeploymentModelDefaults, MemberMainModel } from "../../models/model-roles.js";
import {
  configuredModelSource,
  memberHoldsUnspentCreditGrant,
  ORGANIZATION_MODEL_CONNECTION_PREFIX,
  resolveMemberMainModel,
  selectConfiguredModel,
} from "../../models/model-roles.js";
import type { ModelChoice, ModelCredential } from "../../models/model-selection.js";
import {
  findConnectedModelCredential,
  PINNED_PROVIDER_NOT_CONNECTED,
  pinnedModelCredentialError,
  runModelChoice,
} from "../../models/model-selection.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import { modelCreditBillingEnabled, runtimeFallbackModel } from "./run-model.js";
import { runModelBackups, startRunModel } from "./run-model-start.js";

type Scope = { userId: string; spaceId: string };
type PinnedChoice = ModelChoice & { modelPinned: boolean };

/**
 * The model a run asks for. `modelPinned` distinguishes the captured choice from an attempt's
 * recorded model. A model the Space locks wins over both, keeping the thinking level unless it was
 * for another model.
 */
export function requestedRunModel(
  locked: SpacePolicy["model"],
  run: PinnedChoice,
  task: ModelChoice | null | undefined,
  bot: ModelChoice,
): ModelChoice {
  const own = runModelChoice(run, task?.modelProvider && task.modelId ? task : bot);
  if (!locked) return own;
  return {
    modelProvider: locked.provider,
    modelId: locked.modelId,
    thinkingLevel:
      !own.modelProvider ||
      (own.modelProvider === locked.provider && own.modelId === locked.modelId)
        ? own.thinkingLevel
        : null,
  };
}

export async function requestedModelCredential(
  deps: ExecutorDeps,
  scope: Scope,
  choice: ModelChoice,
): Promise<ModelCredential> {
  if (!choice.modelProvider || !choice.modelId) return null;
  return findConnectedModelCredential(
    deps.prisma,
    deps.secretStore,
    scope,
    choice.modelProvider,
    choice.modelId,
    { preferredCredentialId: choice.modelCredentialId },
  );
}

export async function runModelDefaults(
  deps: ExecutorDeps,
  scope: Scope,
  settings: SavedDeploymentModel | null,
): Promise<DeploymentModelDefaults> {
  return {
    settings,
    deployment: deps.deploymentModelConfigured ? resolveDeploymentModel() : null,
    unspentCreditGrant:
      (await modelCreditBillingEnabled(deps)) &&
      (await memberHoldsUnspentCreditGrant(deps.prisma, scope)),
  };
}

export async function selectRunModel(
  deps: ExecutorDeps,
  records: {
    modelChoice: ModelChoice;
    /** The run was pinned to this model, or the Space locks it: nothing else may replace it. */
    fixed: boolean;
    overrideCredential: ModelCredential;
    main: MemberMainModel | null;
  },
  defaults: DeploymentModelDefaults,
) {
  const { modelChoice, fixed, overrideCredential, main } = records;
  const { modelProvider, modelId } = modelChoice;
  const billingEnabled = await modelCreditBillingEnabled(deps);
  const funded =
    billingEnabled &&
    (modelProvider === defaults.deployment?.provider ||
      (modelProvider && modelId && approvedModelCreditOffering(modelProvider, modelId)));
  const error =
    fixed && !funded ? pinnedModelCredentialError(modelChoice, overrideCredential) : undefined;
  if (error)
    return { refusal: { message: error, accountFailure: error === PINNED_PROVIDER_NOT_CONNECTED } };
  const configured = {
    override: modelChoice,
    overrideCredential,
    main,
    hostedProvider: billingEnabled ? resolveDeploymentModel().provider : undefined,
    defaults,
  };
  const selected = selectConfiguredModel(configured);
  if (fixed && (selected.provider !== modelProvider || selected.id !== modelId))
    return { refusal: { message: PINNED_PROVIDER_NOT_CONNECTED, accountFailure: true } };
  return { selected, source: configuredModelSource(configured) };
}

export async function startSelectedRunModel(
  deps: ExecutorDeps,
  run: Scope & { id?: string; modelPinned: boolean },
  choice: {
    selected: Omit<Parameters<typeof startRunModel>[2], "adminSettings">;
    modelLocked: boolean;
    restored?: { main: AgentRunModel; computer?: AgentRunModel };
  },
  defaults: DeploymentModelDefaults,
  registerSecrets: (values: string[]) => void,
) {
  const { selected, modelLocked, restored } = choice;
  const runtimeFallback = runtimeFallbackModel(deps.runtime);
  const { scripted } = deps.runtime.describe().capabilities;
  const backups = runModelBackups(
    deps,
    { ...run, modelPinned: run.modelPinned || modelLocked },
    defaults,
    scripted,
    registerSecrets,
    modelLocked ||
      selected.fixedPersonalConnection ||
      selected.connectionId?.startsWith(ORGANIZATION_MODEL_CONNECTION_PREFIX),
  );
  const started = await startRunModel(
    deps,
    run,
    {
      ...selected,
      provider: selected.provider ?? runtimeFallback?.provider,
      id: selected.id ?? runtimeFallback?.id,
      adminSettings: defaults.settings,
    },
    restored,
    backups,
    registerSecrets,
  );
  return { scripted, backups, started };
}

type FollowedChoices = { task?: ModelChoice; bot: ModelChoice };
export type NextRunModels = (scope: Scope, followed: FollowedChoices[]) => Promise<NextRunModel[]>;
const NO_MODEL: NextRunModel = { provider: null, modelId: null, source: "none" };

/**
 * The model the member's next new turn would start on for each task and bot, decided as that run
 * decides it but without refreshing a sign-in; none when the run would fail instead.
 */
export async function nextRunModels(
  deps: ExecutorDeps,
  scope: Scope,
  followed: FollowedChoices[],
): Promise<NextRunModel[]> {
  if (!followed.length) return [];
  const preview: ExecutorDeps = { ...deps, previewModel: true };
  const loaded = Promise.all([
    readSpacePolicy(deps.prisma, scope.spaceId),
    resolveMemberMainModel(preview, scope),
    deps.prisma.deploymentSettings.findUnique({ where: { id: "default" } }),
  ]);
  const resolve = async ({ task, bot }: FollowedChoices): Promise<NextRunModel> => {
    const [policy, main, settings] = await loaded;
    const modelPinned = Boolean(task?.modelProvider && task.modelId);
    const modelLocked = Boolean(policy.model);
    const modelChoice = requestedRunModel(
      policy.model,
      { ...(task ?? bot), modelPinned },
      task,
      bot,
    );
    const defaults = await runModelDefaults(preview, scope, settings);
    const { selected, source } = await selectRunModel(
      preview,
      {
        modelChoice,
        fixed: modelPinned || modelLocked,
        overrideCredential: await requestedModelCredential(preview, scope, modelChoice),
        main,
      },
      defaults,
    );
    if (!selected) return NO_MODEL;
    const { started } = await startSelectedRunModel(
      preview,
      { ...scope, modelPinned },
      { selected, modelLocked },
      defaults,
      () => {},
    );
    if (!started.start) return NO_MODEL;
    const { provider, id, isBackup } = started.start;
    const chosenBy = {
      override: modelLocked ? "space_policy" : modelPinned ? "task_override" : "bot_default",
      main: "member_default",
      deployment: "deployment_default",
    } as const;
    return { provider, modelId: id, source: isBackup ? "member_default" : chosenBy[source] };
  };
  const answers = new Map<string, Promise<NextRunModel>>();
  return Promise.all(
    followed.map((choices) => {
      const key = JSON.stringify(
        [choices.task, choices.bot].map((choice) => [
          choice?.modelProvider,
          choice?.modelId,
          choice?.modelCredentialId,
        ]),
      );
      const answer =
        answers.get(key) ??
        resolve(choices).catch((error: unknown) => {
          // A run that meets this error does not start either. Its text can carry credential details.
          getLogger().warn("The next run's model could not be resolved", {
            "error.type": error instanceof Error ? error.name : typeof error,
          });
          return NO_MODEL;
        });
      answers.set(key, answer);
      return answer;
    }),
  );
}
