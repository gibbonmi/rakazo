import type {
  Bot,
  DevPlanGrant,
  DevPlanRevision,
  DevProject,
  DevTaskCheck,
  DevTaskDetail,
  DevTaskSummary,
  DevWorkspaceCapabilities,
  MessageBlock,
  ModelCatalogEntry,
  ModelCredential,
  Run,
  RunStatus,
  SpacePolicyView,
  ThreadMessage,
  ThreadSnapshot,
} from "@rakazo/contracts";
import { planApprovalKey } from "../../src/pages/projects/plan-state";
import type { TaskPhase } from "../../src/pages/projects/task-phase";

export const now = "2026-12-18T00:00:00.000Z";

export const sampleCatalog: ModelCatalogEntry[] = [
  {
    provider: "openai",
    providerName: "OpenAI",
    id: "gpt-5",
    label: "GPT-5",
    thinking: true,
    thinkingLevels: ["low", "medium", "high"],
  } as unknown as ModelCatalogEntry,
  {
    provider: "anthropic",
    providerName: "Anthropic",
    id: "claude-sonnet-4-6",
    label: "Claude Sonnet 4.6",
    thinking: true,
    thinkingLevels: ["low", "medium", "high"],
  } as unknown as ModelCatalogEntry,
];

export const sampleCredentials: ModelCredential[] = [
  {
    id: "cred-openai",
    provider: "openai",
    authType: "api_key",
    label: "OpenAI",
  } as unknown as ModelCredential,
  {
    id: "cred-anthropic",
    provider: "anthropic",
    authType: "api_key",
    label: "Anthropic",
  } as unknown as ModelCredential,
];

export const openSpacePolicy: SpacePolicyView = {
  model: null,
  membersCreateBots: true,
  allowedTools: null,
  canEdit: true,
};

export const sampleBot: Bot = {
  id: "bot-1",
  name: "Engineer Bot",
  description: "Builds software",
  instructions: "Be careful",
  color: "#3b82f6",
  avatarSet: "rakazo",
  avatarUrl: null,
  modelProvider: "openai",
  modelId: "gpt-5",
  thinkingLevel: "medium",
  computerMode: "off",
  computerStatus: null,
  computerProvider: null,
  disabledBuiltinTools: [],
  fleetManagement: false,
  crossSpaceCommunication: false,
  briefUpdates: false,
  archivedAt: null,
  createdAt: now,
  updatedAt: now,
  ownerUserId: "user-1",
  ownerName: "Owner",
  canEdit: true,
  isOwner: true,
} as unknown as Bot;

const detectedChecks = [
  { name: "patch-whitespace", command: "builtin", args: ["patch-whitespace"] },
  { name: "test", command: "node", args: ["--test", "test/format.test.js"] },
];

export const sampleProject: DevProject = {
  id: "proj-1",
  spaceId: "space-1",
  createdByUserId: "user-1",
  name: "sample-repo",
  repositoryKey: "root0:sample-repo",
  defaultBaseRef: "main",
  defaultBaseCommit: "1111111222222233333334444444555555566666",
  checkCommands: detectedChecks,
  preferences: [
    {
      id: "pref-1",
      label: "Formatting",
      value: "Use pure functions",
      promotedByUserId: "user-1",
      promotedAt: now,
    },
  ],
  requiredSkill: null,
  taskCount: 1,
  archivedAt: null,
  createdAt: now,
  updatedAt: now,
};

export const sampleTaskSummary: DevTaskSummary = {
  id: "task-1",
  spaceId: "space-1",
  projectId: "proj-1",
  projectName: "sample-repo",
  ownerUserId: "user-1",
  botId: "bot-1",
  bot: {
    id: "bot-1",
    name: "Engineer Bot",
    color: "#3b82f6",
    avatarSet: "rakazo",
    modelProvider: "openai",
    modelId: "gpt-5",
  },
  threadId: "thread-1",
  title: "Add petabyte support",
  status: "review",
  executorKind: "native",
  baseRef: "main",
  baseCommit: "1111111222222233333334444444555555566666",
  workspaceGeneration: 1,
  version: 2,
  activePlanVersion: 1,
  approvedPlanVersion: null,
  approvedWorkspaceGeneration: null,
  activeCandidateId: "cand-1",
  modelProvider: "anthropic",
  modelId: "claude-sonnet-4-6",
  thinkingLevel: "high",
  interruptionReason: null,
  hasPendingApproval: false,
  latestCheckStatus: "passed",
  phase: "plan_ready",
  changedFileCount: 1,
  acceptedRef: null,
  archivedAt: null,
  createdAt: now,
  updatedAt: now,
};

const samplePatch = [
  "diff --git a/src/format.js b/src/format.js",
  "--- a/src/format.js",
  "+++ b/src/format.js",
  "@@ -1,2 +1,3 @@",
  " export function formatBytes(n) {",
  "+  if (n >= 1e15) return '1 PB';",
  "   return n + ' B';",
  " }",
].join("\n");

const sampleCandidate = {
  id: "cand-1",
  taskId: "task-1",
  sequence: 1,
  workspaceGeneration: 1,
  planVersion: 1,
  baseCommit: sampleTaskSummary.baseCommit,
  treeDigest: "digest-1",
  patchText: samplePatch,
  changedFiles: [
    {
      path: "src/format.js",
      status: "modified" as const,
      additions: 1,
      deletions: 0,
      patch: samplePatch,
    },
  ],
  summary: "Add PB branch",
  operationKey: "op-1",
  artifactId: null,
  acceptedRef: null,
  acceptedCommit: null,
  acceptedAt: null,
  acceptedRefState: null,
  createdAt: now,
};

export const sampleTaskDetail: DevTaskDetail = {
  ...sampleTaskSummary,
  project: sampleProject,
  taskPreferences: [],
  pinnedSkills: [],
  effectiveModel: {
    provider: "anthropic",
    modelId: "claude-sonnet-4-6",
    source: "task_override",
  },
  plans: [
    {
      id: "plan-1",
      taskId: "task-1",
      version: 1,
      workspaceGeneration: 1,
      baseCommit: sampleTaskSummary.baseCommit,
      summary: "Add PB formatting branch and unit test",
      planSteps: [{ id: "step-1", title: "Update src/format.js" }],
      writeScope: ["src/format.js"],
      namedChecks: ["test"],
      status: "draft",
      createdByActor: "bot",
      approvedByUserId: null,
      approvedAt: null,
      createdAt: now,
    },
  ],
  grants: [],
  activeCandidate: sampleCandidate,
  candidates: [sampleCandidate],
  feedback: [],
  checks: [
    {
      id: "check-1",
      taskId: "task-1",
      candidateId: "cand-1",
      workspaceGeneration: 1,
      checkName: "test",
      commandSummary: "node --test test/format.test.js",
      operationKey: "chk-1",
      status: "passed",
      exitCode: 0,
      output: "ok 1 - formatBytes PB",
      startedAt: now,
      finishedAt: now,
      createdAt: now,
    },
  ],
  reconciliation: {
    workspaceExists: true,
    driftDetected: false,
    interrupted: false,
    currentTreeDigest: "digest-1",
    expectedTreeDigest: "digest-1",
    interruptionReason: null,
    reconciledAt: now,
  },
};

export const sampleCapabilities: DevWorkspaceCapabilities = {
  enabled: true,
  spaceAllowed: true,
  workspaceConfigured: true,
  authorizedRepositories: [
    {
      repositoryKey: "root0:sample-repo",
      displayName: "sample-repo",
      defaultBaseRef: "main",
      defaultBaseCommit: sampleProject.defaultBaseCommit,
      detectedChecks,
    },
  ],
};

export const sampleSnapshot: ThreadSnapshot = {
  threadId: "thread-1",
  cursor: 1,
  olderCursor: null,
  botId: "bot-1",
  messages: [
    {
      id: "msg-1",
      threadId: "thread-1",
      seq: 1,
      role: "assistant",
      createdAt: now,
      runId: "run-1",
      blocks: [{ kind: "text", text: "Drafted plan v1 for petabyte formatting." }],
    },
  ],
  run: null,
} as unknown as ThreadSnapshot;

export function summaryOf(task: DevTaskDetail): DevTaskSummary {
  const {
    project: _project,
    pinnedSkills: _pinnedSkills,
    taskPreferences: _taskPreferences,
    effectiveModel: _effectiveModel,
    plans: _plans,
    grants: _grants,
    candidates: _candidates,
    activeCandidate: _activeCandidate,
    feedback: _feedback,
    checks: _checks,
    reconciliation: _reconciliation,
    ...summary
  } = task;
  return summary;
}

const after = (minutes: number) => new Date(Date.parse(now) + minutes * 60_000).toISOString();

const draftPlan = { ...sampleTaskDetail.plans[0]!, createdAt: after(1.5) };
const approvedPlan: DevPlanRevision = {
  ...draftPlan,
  status: "approved",
  approvedByUserId: "user-1",
  approvedAt: now,
};

function grant(
  operation: "workspace.write" | "workspace.check",
  status: DevPlanGrant["status"],
): DevPlanGrant {
  return {
    id: `grant-${operation}`,
    taskId: "task-1",
    planRevisionId: draftPlan.id,
    planVersion: 1,
    workspaceGeneration: 1,
    operation,
    operationKey: planApprovalKey(1, 1, operation),
    status,
    grantedAt: now,
    consumedAt: status === "consumed" ? now : null,
    invalidatedAt: null,
    invalidationReason: null,
  };
}

const created: DevTaskDetail = {
  ...sampleTaskDetail,
  status: "planning",
  version: 1,
  activePlanVersion: 0,
  activeCandidateId: null,
  latestCheckStatus: null,
  changedFileCount: 0,
  plans: [],
  grants: [],
  activeCandidate: null,
  candidates: [],
  checks: [],
  reconciliation: {
    workspaceExists: false,
    driftDetected: false,
    interrupted: false,
    currentTreeDigest: null,
    expectedTreeDigest: "digest-base",
    interruptionReason: null,
    reconciledAt: now,
  },
};

const planSaved: DevTaskDetail = {
  ...created,
  version: 2,
  activePlanVersion: 1,
  plans: [draftPlan],
};

const approved: DevTaskDetail = {
  ...planSaved,
  status: "ready",
  version: 3,
  approvedPlanVersion: 1,
  approvedWorkspaceGeneration: 1,
  plans: [approvedPlan],
  grants: [grant("workspace.write", "granted")],
};

const edited: DevTaskDetail = {
  ...approved,
  status: "review",
  version: 4,
  activeCandidateId: sampleCandidate.id,
  changedFileCount: sampleCandidate.changedFiles.length,
  grants: [grant("workspace.write", "consumed")],
  activeCandidate: { ...sampleCandidate, createdAt: after(3.5) },
  candidates: [{ ...sampleCandidate, createdAt: after(3.5) }],
  reconciliation: sampleTaskDetail.reconciliation,
};

function withCheck(
  status: DevTaskCheck["status"],
  exitCode: number | null,
  output: string,
): DevTaskDetail {
  return {
    ...edited,
    status: status === "running" ? "ready" : "review",
    version: edited.version + (status === "running" ? 1 : 2),
    latestCheckStatus: status,
    grants: [grant("workspace.check", "consumed"), ...edited.grants],
    checks: [
      {
        ...sampleTaskDetail.checks[0]!,
        status,
        exitCode,
        output,
        createdAt: after(4.5),
        startedAt: after(4.5),
        finishedAt: status === "running" ? null : after(4.6),
      },
    ],
  };
}

const failedTestOutput = [
  "✖ formatBytes labels petabytes (1.412ms)",
  "  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:",
  "  '1000000000000000 B' !== '1 PB'",
  "      at TestContext.<anonymous> (test/format.test.js:6:10)",
  "ℹ tests 1",
  "ℹ pass 0",
  "ℹ fail 1",
].join("\n");

function message(
  seq: number,
  role: ThreadMessage["role"],
  blocks: MessageBlock[],
  extra: Partial<ThreadMessage> = {},
): ThreadMessage {
  return {
    id: `msg-${seq}`,
    threadId: "thread-1",
    seq,
    role,
    blocks,
    createdAt: after(seq),
    ...(role === "bot" ? { botId: sampleBot.id, runId: "run-1" } : {}),
    ...extra,
  };
}

const say = (seq: number, role: ThreadMessage["role"], text: string) =>
  message(seq, role, [{ kind: "text", text }]);

const request = say(1, "user", "Label petabyte sizes in formatBytes and cover it with a test.");
const planReply = say(2, "bot", "Plan saved for your approval.");
const goAhead = say(3, "user", "Plan v1 is approved. Continue implementing the approved plan.");
const doneReply = say(4, "bot", "Added the petabyte branch to src/format.js. Ready for review.");

function live(seq: number, tool: string, text: string): ThreadMessage {
  return message(
    seq,
    "bot",
    [
      { kind: "steps", steps: [{ label: tool, count: 2 }] },
      { kind: "progress", text },
    ],
    { id: "progress:run-1" },
  );
}

function run(status: RunStatus, extra: Partial<Run> = {}): Run {
  return {
    id: "run-1",
    userId: "user-1",
    botId: sampleBot.id,
    threadId: "thread-1",
    taskId: "run-task-1",
    status,
    trigger: "user",
    routineId: null,
    modelProvider: "anthropic",
    modelId: "claude-sonnet-4-6",
    error: null,
    startedAt: now,
    completedAt: status === "failed" ? now : null,
    createdAt: now,
    ...extra,
  };
}

type TaskFixture = { task: DevTaskDetail; snapshot: ThreadSnapshot };

function fixture(
  phase: TaskPhase,
  task: DevTaskDetail,
  messages: ThreadMessage[],
  latestRun: Run | null = null,
): TaskFixture {
  return {
    task: { ...task, phase },
    snapshot: {
      threadId: "thread-1",
      botId: sampleBot.id,
      cursor: messages.length,
      olderCursor: null,
      messages,
      run: latestRun,
      activeRuns: latestRun && latestRun.status !== "failed" ? [latestRun] : [],
    },
  };
}

const planned = [request, planReply];
const implemented = [...planned, goAhead, doneReply];

export const TASK_PHASE_FIXTURES: Record<TaskPhase, TaskFixture> = {
  new: fixture("new", created, [
    request,
    say(2, "bot", "formatBytes stops at terabytes today. Tell me when you want a plan."),
  ]),
  planning: fixture(
    "planning",
    created,
    [request, live(2, "Read file", "Reading the formatter before I draft a plan.")],
    run("running"),
  ),
  plan_ready: fixture("plan_ready", planSaved, planned),
  working: fixture(
    "working",
    approved,
    [...planned, goAhead, live(4, "Read file", "Reading src/format.js before I change it.")],
    run("running"),
  ),
  asking: fixture(
    "asking",
    { ...created, hasPendingApproval: true },
    [
      request,
      message(2, "bot", [
        {
          kind: "ask",
          text: "Should a petabyte be 1000^5 or 1024^5 bytes?",
          status: "pending",
          actions: [
            { id: "decimal", label: "1000^5" },
            { id: "binary", label: "1024^5" },
          ],
        },
      ]),
    ],
    run("waiting_input"),
  ),
  stopped: fixture("stopped", approved, [...planned, goAhead]),
  changed: fixture("changed", edited, implemented),
  checking: fixture("checking", withCheck("running", null, ""), implemented),
  check_failed: fixture("check_failed", withCheck("failed", 1, failedTestOutput), implemented),
  check_interrupted: fixture(
    "check_interrupted",
    withCheck("interrupted", null, "Isolated check timed out or was aborted."),
    implemented,
  ),
  verified: fixture(
    "verified",
    { ...withCheck("passed", 0, "ok 1 - formatBytes PB"), status: "verified" },
    implemented,
  ),
  accepted: fixture(
    "accepted",
    (() => {
      const base = withCheck("passed", 0, "ok 1 - formatBytes PB");
      const acceptedRef = "refs/heads/rakazo/add-petabyte-support-a1b2c3d4";
      const acceptedCommit = "abcdef1234567890abcdef1234567890abcdef12";
      const acceptedAt = after(5);
      const acceptedCandidate = {
        ...base.activeCandidate!,
        acceptedRef,
        acceptedCommit,
        acceptedAt,
        acceptedRefState: "present" as const,
      };
      return {
        ...base,
        status: "verified" as const,
        acceptedRef,
        activeCandidate: acceptedCandidate,
        candidates: [acceptedCandidate],
      };
    })(),
    implemented,
  ),
  failed: fixture(
    "failed",
    approved,
    [...planned, goAhead],
    run("failed", {
      error: "The model provider is overloaded. Try again in a moment.",
      retryable: true,
    }),
  ),
  interrupted: fixture(
    "interrupted",
    {
      ...edited,
      status: "interrupted",
      interruptionReason:
        "Previous workspace operation (write:run-1:2) ended before completion. Reconcile before writing again.",
      reconciliation: {
        ...edited.reconciliation,
        interrupted: true,
        interruptionReason:
          "Previous workspace operation (write:run-1:2) ended before completion. Reconcile before writing again.",
      },
    },
    [...planned, goAhead],
  ),
  drifted: fixture(
    "drifted",
    {
      ...edited,
      status: "drifted",
      interruptionReason:
        "Workspace files changed outside recorded task edits. Capture drift or reset before continuing.",
      reconciliation: {
        ...edited.reconciliation,
        driftDetected: true,
        currentTreeDigest: "digest-2",
        interruptionReason:
          "Workspace files changed outside recorded task edits. Capture drift or reset before continuing.",
      },
    },
    implemented,
  ),
  archived: fixture(
    "archived",
    {
      ...edited,
      status: "archived",
      version: edited.version + 1,
      archivedAt: now,
      grants: edited.grants.map((item) => ({
        ...item,
        status: "invalidated",
        invalidatedAt: now,
        invalidationReason: "Task archived.",
      })),
    },
    implemented,
  ),
};

const besideQuestion = (task: DevTaskDetail) =>
  fixture(
    "asking",
    { ...task, hasPendingApproval: true },
    [
      request,
      planReply,
      message(3, "bot", [
        {
          kind: "ask",
          text: "Approve plan v1?",
          status: "pending",
          actions: [
            { id: "approve", label: "Approve plan v1" },
            { id: "revise", label: "Revise the plan" },
          ],
        },
      ]),
    ],
    run("waiting_input"),
  );

export const ASKING_BESIDE_PLAN = {
  draft: besideQuestion({ ...planSaved, planApprovableWhileAsking: true }),
  approved: besideQuestion({ ...approved, plans: [{ ...approvedPlan, approvedAt: after(4) }] }),
};

export type SetupState =
  | "space-not-enabled"
  | "no-workspace-roots"
  | "no-repository"
  | "no-project"
  | "no-tasks-unopened-repository";

const noRepositories: DevWorkspaceCapabilities = {
  ...sampleCapabilities,
  authorizedRepositories: [],
};

export const SETUP_FIXTURES: Record<
  SetupState,
  { capabilities: DevWorkspaceCapabilities; projects: DevProject[] }
> = {
  "space-not-enabled": {
    capabilities: { ...noRepositories, enabled: false, spaceAllowed: false },
    projects: [],
  },
  "no-workspace-roots": {
    capabilities: { ...noRepositories, workspaceConfigured: false },
    projects: [],
  },
  "no-repository": { capabilities: noRepositories, projects: [] },
  "no-project": { capabilities: sampleCapabilities, projects: [] },
  "no-tasks-unopened-repository": {
    capabilities: {
      ...sampleCapabilities,
      authorizedRepositories: [
        ...sampleCapabilities.authorizedRepositories,
        {
          repositoryKey: "root0:docs-site",
          displayName: "docs-site",
          defaultBaseRef: "trunk",
          defaultBaseCommit: sampleProject.defaultBaseCommit,
          detectedChecks: [],
        },
      ],
    },
    projects: [{ ...sampleProject, taskCount: 0 }],
  },
};
