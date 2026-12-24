import type { AgentRunModel } from "@rakazo/adapter-kit";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type { ModelRoleSettings, NextRunModel, SpacePolicy } from "@rakazo/contracts";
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
    mainRole?: ModelRoleSettings;
  },
  defaults: DeploymentModelDefaults,
  registerSecrets: (values: string[]) => void,
) {
  const { selected, modelLocked, restored, mainRole } = choice;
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
    mainRole,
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
const NO_MODEL = { provider: null, modelId: null, source: "none" } as const;
const PREVIEW_DEADLINE_MS = 1_500;

/**
 * The model the member's next new turn would start on for each task and bot, decided as that run
 * decides it but writing nothing; none when the run would fail instead, and unconfirmed when a
 * service the decision needs does not answer by the deadline.
 */
export async function nextRunModels(
  deps: ExecutorDeps,
  scope: Scope,
  followed: FollowedChoices[],
): Promise<NextRunModel[]> {
  if (!followed.length) return [];
  const loaded = Promise.all([
    readSpacePolicy(deps.prisma, scope.spaceId),
    resolveMemberMainModel(deps, scope),
    deps.prisma.deploymentSettings.findUnique({ where: { id: "default" } }),
  ]);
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
      const answer = answers.get(key) ?? previewRunModel(deps, scope, choices, loaded);
      answers.set(key, answer);
      return answer;
    }),
  );
}

type LoadedChoices = [SpacePolicy, MemberMainModel | null, SavedDeploymentModel | null];

function previewRunModel(
  deps: ExecutorDeps,
  scope: Scope,
  { task, bot }: FollowedChoices,
  loaded: Promise<LoadedChoices>,
): Promise<NextRunModel> {
  return new Promise((resolve) => {
    let trying: Omit<NextRunModel, "unconfirmed"> = NO_MODEL;
    // The first answer stands, so an undecided model is never passed over for a backup.
    const onUndecided = () => resolve({ ...NO_MODEL, unconfirmed: trying });
    const preview: ExecutorDeps = {
      ...deps,
      previewModel: {
        onUndecided,
        onBackup: ({ provider, modelId }) => {
          trying = { provider, modelId, source: "member_default" };
        },
      },
    };
    const decide = async (): Promise<NextRunModel> => {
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
      const chosenBy = {
        override: modelLocked ? "space_policy" : modelPinned ? "task_override" : "bot_default",
        main: "member_default",
        deployment: "deployment_default",
      } as const;
      if (selected.provider && selected.id)
        trying = { provider: selected.provider, modelId: selected.id, source: chosenBy[source] };
      const { started } = await startSelectedRunModel(
        preview,
        { ...scope, modelPinned },
        { selected, modelLocked },
        defaults,
        () => {},
      );
      if (!started.start) return NO_MODEL;
      const { provider, id, isBackup } = started.start;
      return { provider, modelId: id, source: isBackup ? "member_default" : chosenBy[source] };
    };
    const deadline = setTimeout(onUndecided, PREVIEW_DEADLINE_MS);
    void decide()
      .then(resolve, (error: unknown) => {
        if (error instanceof SecretStoreUnavailableError) return onUndecided();
        // A run that meets this error does not start either. Its text can carry credential details.
        getLogger().warn("The next run's model could not be resolved", {
          "error.type": error instanceof Error ? error.name : typeof error,
        });
        resolve(NO_MODEL);
      })
      .finally(() => clearTimeout(deadline));
  });
}
