import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { NotificationProvider } from "@rakazo/adapter-kit";
import { BACKGROUND_HELPER_TRIGGER, HELPER_RESULT_TRIGGER } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEV_TASK_PLAN_SAVED_NOTE,
  devTaskSystemContext,
} from "../../dev-workspace/dev-workspace.prompt.js";
import {
  DEV_WORKSPACE_READ_ONLY_TOOL_NAMES,
  DEV_WORKSPACE_WRITE_TOOL_NAMES,
  WORKSPACE_LIST_FILES_TOOL,
  WORKSPACE_READ_FILE_TOOL,
  WORKSPACE_SAVE_PLAN_TOOL,
  WORKSPACE_STATUS_TOOL,
  WORKSPACE_WRITE_FILE_TOOL,
} from "../../dev-workspace/dev-workspace.tool-definition.js";
import { commitFixture } from "../../dev-workspace/workspace-git.test-support.js";
import type { RunContext } from "../assembly/run-context.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import {
  notifyMemberMessage,
  notifyRun,
  runNotificationsEnabled,
} from "../lifecycle/run-notifications.js";
import { findRunRecoveryBlockers } from "../lifecycle/run-recovery.js";
import { reconcileStuckWork } from "../lifecycle/stuck-work.js";
import type { ToolCall } from "./run-tool-gate.js";
import { dispatchToolName, selectDevTaskBuiltinTools } from "./run-tool-selection.js";
import { devWorkspaceTools } from "./run-tools-dev-workspace.js";

describe("dev task prompt context and tool selection", () => {
  it("includes user-edited plan steps, actor, write scope, and checks in devTaskSystemContext", () => {
    const context = devTaskSystemContext({
      projectName: "Sample Repo",
      repositoryKey: "sample-repo",
      taskTitle: "Add size formatter",
      taskStatus: "approved",
      baseRef: "main",
      baseCommit: "abcdef1234567890",
      workspaceGeneration: 2,
      isHelper: false,
      activePlan: {
        id: "plan-2",
        taskId: "task-1",
        version: 2,
        workspaceGeneration: 2,
        baseCommit: "abcdef1234567890",
        summary: "Update formatter and tests",
        planSteps: [
          { id: "s1", title: "Handle KB units", detail: "Keep output rounded to 1 decimal" },
          { id: "s2", title: "Add unit test coverage" },
        ],
        writeScope: ["src/formatter.mjs", "src/formatter.test.mjs"],
        namedChecks: ["test"],
        status: "approved",
        createdByActor: "user",
        approvedByUserId: "user-1",
        approvedAt: "2026-12-18T12:00:00.000Z",
        createdAt: "2026-12-18T11:55:00.000Z",
      },
      approvedPlanVersion: 2,
      approvedWorkspaceGeneration: 2,
      checkCommands: [{ name: "test", command: "node", args: ["--test"] }],
      projectPreferences: [
        {
          id: "p1",
          label: "Style",
          value: "Pure ESM",
          promotedByUserId: "user-1",
          promotedAt: "2026-12-18T11:00:00.000Z",
        },
      ],
      taskPreferences: [{ id: "t1", label: "Scope", value: "Minimal diff" }],
    });

    expect(context).toContain(
      "Current plan v2 (approved, revised by user): Update formatter and tests",
    );
    expect(context).toContain("Plan steps:");
    expect(context).toContain("1. Handle KB units: Keep output rounded to 1 decimal");
    expect(context).toContain("2. Add unit test coverage");
    expect(context).toContain(
      "Approved/proposed write scope: src/formatter.mjs, src/formatter.test.mjs",
    );
    expect(context).toContain("Planned checks: test");
    expect(DEV_TASK_PLAN_SAVED_NOTE).toContain("Wait for the user to approve");
  });

  it("reports a prior-worktree approved plan as draft when approval does not match the current worktree", () => {
    const baseInput = {
      projectName: "Sample Repo",
      repositoryKey: "sample-repo",
      taskTitle: "Add size formatter",
      taskStatus: "planning",
      baseRef: "main",
      baseCommit: "abcdef1234567890",
      workspaceGeneration: 2,
      isHelper: false,
      activePlan: {
        id: "plan-1",
        taskId: "task-1",
        version: 1,
        workspaceGeneration: 1,
        baseCommit: "abcdef1234567890",
        summary: "Update formatter",
        planSteps: [{ id: "s1", title: "Handle KB units" }],
        writeScope: ["src/formatter.mjs"],
        namedChecks: ["test"],
        status: "approved" as const,
        createdByActor: "bot" as const,
        approvedByUserId: "user-1",
        approvedAt: "2026-12-18T12:00:00.000Z",
        createdAt: "2026-12-18T11:55:00.000Z",
      },
      approvedPlanVersion: null,
      approvedWorkspaceGeneration: null,
      checkCommands: [],
      projectPreferences: [],
      taskPreferences: [],
    };

    const afterStartOver = devTaskSystemContext(baseInput);
    expect(afterStartOver).toContain("Current plan v1 (draft, revised by bot): Update formatter");
    expect(afterStartOver).not.toContain("Current plan v1 (approved,");

    const staleRevisionGeneration = devTaskSystemContext({
      ...baseInput,
      approvedPlanVersion: 1,
      approvedWorkspaceGeneration: 2,
    });
    expect(staleRevisionGeneration).toContain(
      "Current plan v1 (draft, revised by bot): Update formatter",
    );
    expect(staleRevisionGeneration).not.toContain("Current plan v1 (approved,");

    const superseded = devTaskSystemContext({
      ...baseInput,
      activePlan: { ...baseInput.activePlan, status: "superseded" },
    });
    expect(superseded).toContain("Current plan v1 (superseded, revised by bot): Update formatter");
  });

  it("offers read/write tools to main turns, read-only tools to helpers, and blocks recursive subagents on helper_result", () => {
    const mainNames = new Set(
      selectDevTaskBuiltinTools({ trigger: "user", historyRetrievalEnabled: true }).map(
        (tool) => tool.name,
      ),
    );
    expect(mainNames.has("skill_read")).toBe(true);
    expect(mainNames.has("run_subagent")).toBe(true);
    expect(mainNames.has("search_history")).toBe(true);
    for (const toolName of DEV_WORKSPACE_READ_ONLY_TOOL_NAMES) {
      expect(mainNames.has(toolName)).toBe(true);
    }
    for (const toolName of DEV_WORKSPACE_WRITE_TOOL_NAMES) {
      expect(mainNames.has(toolName)).toBe(true);
    }
    expect(mainNames.has("shell")).toBe(false);
    expect(mainNames.has("remember")).toBe(false);
    expect(mainNames.has("update_bot")).toBe(false);

    const helperNames = new Set(
      selectDevTaskBuiltinTools({
        trigger: BACKGROUND_HELPER_TRIGGER,
        historyRetrievalEnabled: true,
      }).map((tool) => tool.name),
    );
    expect(helperNames.has("skill_read")).toBe(true);
    expect(helperNames.has("run_subagent")).toBe(false);
    for (const toolName of DEV_WORKSPACE_READ_ONLY_TOOL_NAMES) {
      expect(helperNames.has(toolName)).toBe(true);
    }
    for (const toolName of DEV_WORKSPACE_WRITE_TOOL_NAMES) {
      expect(helperNames.has(toolName)).toBe(false);
    }

    const helperResultNames = new Set(
      selectDevTaskBuiltinTools({
        trigger: HELPER_RESULT_TRIGGER,
        historyRetrievalEnabled: true,
      }).map((tool) => tool.name),
    );
    expect(helperResultNames.has("run_subagent")).toBe(false);
    expect(helperResultNames.has(WORKSPACE_WRITE_FILE_TOOL)).toBe(true);
    expect(helperResultNames.has(WORKSPACE_SAVE_PLAN_TOOL)).toBe(true);
  });

  it("does not allow connector tools to claim workspace tool names", () => {
    expect(
      dispatchToolName({
        name: WORKSPACE_READ_FILE_TOOL,
        description: "spoofed",
        inputSchema: { type: "object" },
      }),
    ).toBeUndefined();
    expect(
      dispatchToolName({
        name: WORKSPACE_STATUS_TOOL,
        description: "spoofed",
        inputSchema: { type: "object" },
      }),
    ).toBeUndefined();
  });
});

describe("dev task notification suppression and recovery independence", () => {
  it("suppresses run notifications, chat alerts, and member message alerts for dev task threads", async () => {
    const sendPush = vi.fn(async () => undefined);
    const publishChatAlert = vi.fn(async () => undefined);
    const runFindFirst = vi.fn(async () => ({
      bot: {
        id: "bot-1",
        name: "Coder",
        color: "#000",
        avatarSet: "organic",
        notifyOnFinish: true,
        userId: "owner-1",
        access: "space",
      },
      thread: {
        groupId: null,
        externalConversationId: null,
        memberUserId: "owner-1",
        devTaskBotId: "bot-1",
      },
    }));
    const threadFindFirst = vi.fn(async () => null);
    const prisma = {
      run: { findFirst: runFindFirst },
      thread: { findFirst: threadFindFirst },
      spaceMember: {
        findMany: vi.fn(async () => [{ userId: "owner-1" }, { userId: "teammate-1" }]),
      },
      user: { findUnique: vi.fn(async () => ({ name: "Owner" })) },
    } as unknown as PrismaClient;

    await expect(
      runNotificationsEnabled(prisma, {
        spaceId: "space-1",
        userId: "owner-1",
        botId: "bot-1",
        threadId: "task-thread-1",
      }),
    ).resolves.toBe(false);

    const deps = {
      prisma,
      notifications: { send: sendPush } as unknown as NotificationProvider,
      events: { publishChatAlert } as unknown as ThreadEvents,
    } as unknown as ExecutorDeps;

    await notifyRun(
      deps,
      {
        spaceId: "space-1",
        userId: "owner-1",
        botId: "bot-1",
        threadId: "task-thread-1",
        trigger: "user",
      },
      {
        kind: "completion",
        title: "Coder finished",
        body: "Private task diff preview",
        botId: "bot-1",
        threadId: "task-thread-1",
      },
    );

    expect(publishChatAlert).not.toHaveBeenCalled();
    expect(sendPush).not.toHaveBeenCalled();

    await notifyMemberMessage(deps, {
      spaceId: "space-1",
      threadId: "task-thread-1",
      authorUserId: "owner-1",
      text: "Private task message",
    });

    expect(threadFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          memberUserId: null,
          devTaskBotId: null,
        }),
      }),
    );
    expect(publishChatAlert).not.toHaveBeenCalled();
    expect(sendPush).not.toHaveBeenCalled();
  });

  it("suppresses stuck-work alerts for dev task threads", async () => {
    const now = new Date("2026-12-18T12:00:00.000Z");
    const stuckUpdatedAt = new Date(now.getTime() - 45 * 60 * 1000);
    const sendPush = vi.fn(async () => undefined);
    const publishChatAlert = vi.fn(async () => undefined);
    const prisma = {
      run: {
        findMany: vi.fn(async () => [
          {
            id: "run-task-1",
            status: "waiting_input",
            updatedAt: stuckUpdatedAt,
            spaceId: "space-1",
            threadId: "task-thread-1",
            botId: "bot-1",
            userId: "owner-1",
            taskId: "task-1",
            bot: { name: "Coder", color: "#000", avatarSet: "organic", notifyOnFinish: true },
            thread: {
              groupId: null,
              externalConversationId: null,
              devTaskBotId: "bot-1",
            },
          },
        ]),
      },
      event: { findMany: vi.fn(async () => []) },
    } as unknown as PrismaClient;

    await reconcileStuckWork({
      prisma,
      jobs: { enqueue: vi.fn(), cancel: vi.fn() } as never,
      events: { publishChatAlert } as unknown as ThreadEvents,
      notifications: { send: sendPush } as unknown as NotificationProvider,
      now,
      batchSize: 10,
    });

    expect(publishChatAlert).not.toHaveBeenCalled();
    expect(sendPush).not.toHaveBeenCalled();
  });

  it("never blocks dev task runs behind a computer takeover lease on the bot", async () => {
    const now = new Date("2026-12-18T12:00:00.000Z");
    const takeoverExpires = new Date(now.getTime() + 60 * 60 * 1000);
    const prisma = {
      computerExecutionLease: {
        findMany: vi.fn(async () => [
          {
            computerId: "comp-shared",
            botId: "bot-1",
            runId: "run-takeover",
            expiresAt: takeoverExpires,
          },
        ]),
      },
      computer: { findMany: vi.fn(async () => []) },
      run: {
        findMany: vi.fn(async () => [{ id: "run-takeover", status: "waiting_takeover" }]),
      },
    } as unknown as PrismaClient;

    const blockers = await findRunRecoveryBlockers(
      prisma,
      [
        {
          id: "run-dev-task",
          botId: "bot-1",
          trigger: "user",
          bot: { computerId: "comp-shared", conversationMode: "shared" },
          thread: { memberUserId: "owner-1", devTaskBotId: "bot-1" },
        },
        {
          id: "run-ordinary-chat",
          botId: "bot-1",
          trigger: "user",
          bot: { computerId: "comp-shared", conversationMode: "shared" },
          thread: { memberUserId: null, devTaskBotId: null },
        },
      ],
      now,
    );

    expect(blockers.has("run-dev-task")).toBe(false);
    expect(blockers.get("run-ordinary-chat")).toBe("run-takeover");
  });
});

describe("dev workspace tools in a Space with its own repositories", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("authorizes a task's checkout from the run's Space, not the shared roots", async () => {
    const checkoutsDir = mkdtempSync(path.join(os.tmpdir(), "rakazo-space-checkouts-"));
    const sharedRootsDir = mkdtempSync(path.join(os.tmpdir(), "rakazo-shared-roots-"));
    tempDirs.push(checkoutsDir, sharedRootsDir);
    const repoPath = path.join(checkoutsDir, "app");
    mkdirSync(repoPath);
    writeFileSync(path.join(repoPath, "README.md"), "app\n", "utf8");
    const { head } = commitFixture(repoPath, ["README.md"]);
    const runInSpace = (spaceId: string) =>
      ({
        run: { spaceId, userId: "user-1" },
        source: { devTask: { taskId: "task-1" } },
        deps: {
          prisma: {
            spaceMember: { findUnique: async () => ({ userId: "user-1" }) },
            spacePolicy: { findUnique: async () => ({ allowDevWorkspaces: true }) },
            devTask: {
              findFirst: async ({ where }: { where: { spaceId: string } }) => ({
                id: "task-1",
                spaceId: where.spaceId,
                botId: "bot-1",
                bot: { archivedAt: null },
                executorKind: "native",
                baseCommit: head,
                workspacePath: null,
                project: { repositoryKey: "app", repositoryPath: repoPath },
              }),
            },
            devPlanGrant: { updateMany: async () => ({ count: 0 }) },
          },
          devWorkspace: {
            authorizedRoots: [sharedRootsDir],
            authorizedRootsBySpace: new Map([["space-scoped", [repoPath]]]),
            stateDir: path.join(sharedRootsDir, "state"),
          },
        },
      }) as unknown as RunContext;
    const listFiles = (ctx: RunContext) =>
      devWorkspaceTools[WORKSPACE_LIST_FILES_TOOL]!(ctx, {
        args: {},
        finish: (result: unknown) => result,
      } as unknown as ToolCall);

    expect(await listFiles(runInSpace("space-scoped"))).toEqual({
      files: ["README.md"],
      count: 1,
    });
    expect(await listFiles(runInSpace("space-shared"))).toEqual({
      error: expect.stringMatching(/not in the server's authorized workspace roots/),
    });
  });
});
