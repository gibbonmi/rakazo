import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRouterClient } from "@orpc/server";
import type { AgentRunRequest, AgentRuntime, AgentRuntimeEvent } from "@rakazo/adapter-kit";
import {
  applyApprovedTaskEdit,
  createArtifactStore,
  createRunExecutor,
  createWorkspaceCheckRecoveryHandler,
  GraphileJobPublisher,
  InMemoryJobQueue,
  readThreadTurns,
  returnHelperOutcome,
  runDevTaskCheck,
  SpaceMemoryProviderResolver,
  saveDevPlanRevision,
} from "@rakazo/adapters";
import type { Actor, DevRecoveryAction, DevTaskPhase } from "@rakazo/contracts";
import { RunStatus } from "@rakazo/contracts";
import {
  BACKGROUND_HELPER_TRIGGER,
  HELPER_RESULT_TRIGGER,
  isRunWaitingOnUser,
  isRunWorking,
  isTerminal,
  pollUntil,
} from "@rakazo/core";
import {
  asSystem,
  createDb,
  createThreadEvents,
  createThreadMessage,
  readHistory,
  runAsSystem,
  runAsTenant,
  searchHistory,
  withLease,
} from "@rakazo/db";
import { MarkdownMemoryStore } from "@rakazo/memory";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;
const LOCAL_CHECK_IMAGE = "rakazo/computer:local";
const LINT_IMAGE = "rakazo/projects-checks:local";

function hasLocalDockerImage(image: string): boolean {
  try {
    execFileSync("docker", ["image", "inspect", "--format", "{{.Id}}", image], {
      stdio: "ignore",
      timeout: 5_000,
    });
    return true;
  } catch (cause) {
    if (process.env.REQUIRE_WORKSPACE_CHECK_DOCKER === "1") {
      throw new Error(`Required local Docker image ${image} is unavailable`, { cause });
    }
    return false;
  }
}

const gitEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Workspace Test",
  GIT_AUTHOR_EMAIL: "workspace@example.test",
  GIT_COMMITTER_NAME: "Workspace Test",
  GIT_COMMITTER_EMAIL: "workspace@example.test",
};

function createTempRepo(parentDir: string, name: string) {
  const repoPath = path.join(parentDir, name);
  mkdirSync(path.join(repoPath, "src"), { recursive: true });
  writeFileSync(path.join(repoPath, ".gitignore"), "dist/\n*.log\n", "utf8");
  writeFileSync(
    path.join(repoPath, "package.json"),
    JSON.stringify({
      name,
      scripts: {
        test: "node --test src/formatter.test.mjs",
      },
    }),
    "utf8",
  );
  writeFileSync(
    path.join(repoPath, "src/formatter.mjs"),
    `export function formatSize(bytes) {\n  if (bytes >= 1024 ** 4) return \`\${bytes / 1024 ** 4} TB\`;\n  return \`\${bytes} B\`;\n}\n`,
    "utf8",
  );
  writeFileSync(
    path.join(repoPath, "src/formatter.test.mjs"),
    `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { formatSize } from "./formatter.mjs";\ntest("formats bytes", () => {\n  assert.equal(formatSize(512), "512 B");\n});\n`,
    "utf8",
  );
  execFileSync("git", ["init", "-b", "main"], { cwd: repoPath, env: gitEnv });
  execFileSync("git", ["add", "."], { cwd: repoPath, env: gitEnv });
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: repoPath, env: gitEnv });
  const head = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoPath,
    env: gitEnv,
    encoding: "utf8",
  }).trim();
  return { repoPath, head };
}

describePostgres(
  "Hybrid development workspace end-to-end isolation and lifecycle (PostgreSQL)",
  () => {
    const rootTmp = mkdtempSync(path.join(os.tmpdir(), "rakazo-dev-workspace-pg-"));
    const rootsDir = path.join(rootTmp, "roots");
    const stateDir = path.join(rootTmp, "state");
    const dataDir = path.join(rootTmp, "data");
    mkdirSync(rootsDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const db = createDb(databaseUrl!);
    const system = asSystem(db.prisma);
    const events = createThreadEvents(db.prisma);
    const jobs = new InMemoryJobQueue();
    const artifacts = createArtifactStore(dataDir, db.prisma, {});
    const memory = new MarkdownMemoryStore(db.prisma);
    const secretStore = {
      load: async () => "test-offline-openai-key",
      put: async () => ({ ref: "fixture" }),
      delete: async () => undefined,
      isRemote: () => false,
      redact: (value: string) => value,
    } as never;
    const memoryProviders = new SpaceMemoryProviderResolver(db.prisma, secretStore);

    const { repoPath, head } = createTempRepo(rootsDir, "rakazo-sample");

    afterAll(async () => {
      await db.pool.end();
      rmSync(rootTmp, { recursive: true, force: true });
    });

    async function seedSpaceAndBot() {
      const suffix = randomUUID().slice(0, 8);
      return runAsSystem("dev workspace pg test seed", async () => {
        const owner = await system.user.create({
          data: {
            id: `u-owner-${suffix}`,
            email: `owner-${suffix}@example.test`,
            name: "Owner Dev",
            emailVerified: true,
            labs: ["projects"],
          },
        });
        const teammate = await system.user.create({
          data: {
            id: `u-mate-${suffix}`,
            email: `mate-${suffix}@example.test`,
            name: "Teammate Dev",
            emailVerified: true,
            labs: ["projects"],
          },
        });
        const org = await system.organization.create({
          data: {
            id: `org-${suffix}`,
            name: `Org ${suffix}`,
            slug: `org-${suffix}`,
            createdAt: new Date(),
          },
        });
        const space = await system.space.create({
          data: {
            id: `space-${suffix}`,
            organizationId: org.id,
            name: `Space ${suffix}`,
            createdByUserId: owner.id,
          },
        });
        await system.spacePolicy.create({ data: { spaceId: space.id, allowDevWorkspaces: true } });
        await system.member.createMany({
          data: [
            {
              id: `m-owner-${suffix}`,
              organizationId: org.id,
              userId: owner.id,
              role: "owner",
              createdAt: new Date(),
            },
            {
              id: `m-mate-${suffix}`,
              organizationId: org.id,
              userId: teammate.id,
              role: "member",
              createdAt: new Date(),
            },
          ],
        });
        await system.spaceMember.createMany({
          data: [
            {
              id: `sm-owner-${suffix}`,
              organizationId: org.id,
              spaceId: space.id,
              userId: owner.id,
              role: "owner",
              createdAt: new Date(),
            },
            {
              id: `sm-mate-${suffix}`,
              organizationId: org.id,
              spaceId: space.id,
              userId: teammate.id,
              role: "member",
              createdAt: new Date(),
            },
          ],
        });
        const computer = await system.computer.create({
          data: {
            id: `comp-${suffix}`,
            spaceId: space.id,
            userId: owner.id,
            scopeKey: `shared:${space.id}`,
            kind: "fake",
            scope: "team",
            homeKey: `home-${suffix}`,
            state: "stopped",
          },
        });
        const savedSecret = await system.secret.create({
          data: {
            userId: owner.id,
            kind: "model",
            ciphertext: "fixture",
          },
        });
        const cred = await system.userModelCredential.create({
          data: {
            id: `cred-${suffix}`,
            userId: owner.id,
            provider: "openai",
            label: "OpenAI Test",
            secretId: savedSecret.id,
          },
        });
        const bot = await system.bot.create({
          data: {
            id: `bot-${suffix}`,
            spaceId: space.id,
            userId: owner.id,
            name: "Engineer",
            color: "blue",
            instructions: "Keep code clean and verified.",
            computerId: computer.id,
            modelProvider: "openai",
            modelId: "gpt-default-base",
            modelCredentialId: cred.id,
          },
        });
        const directThread = await system.thread.create({
          data: {
            spaceId: space.id,
            botId: bot.id,
            userId: owner.id,
          },
        });
        return {
          ownerActor: {
            spaceId: space.id,
            userId: owner.id,
            email: owner.email,
            isDeploymentOwner: false,
          } satisfies Actor,
          teammateActor: {
            spaceId: space.id,
            userId: teammate.id,
            email: teammate.email,
            isDeploymentOwner: false,
          } satisfies Actor,
          bot,
          directThread,
          space,
        };
      });
    }

    function makeClient(
      actor: Actor,
      overrides: { workspaceRoots?: string[]; workspaceCheckImage?: string; prisma?: unknown } = {},
    ) {
      const deps = {
        prisma: overrides.prisma ?? db.prisma,
        events,
        jobs,
        artifacts,
        memory,
        memoryProviders,
        dataDir,
        sandbox: {
          describe: () => ({ id: "fake", capabilities: { graphical: false, unavailable: true } }),
        },
        secrets: secretStore,
        connectors: { list: () => [] },
        pushTokens: { list: async () => [] },
        env: {
          agentRuntime: "scripted",
          defaultProvider: "openai",
          defaultModel: "gpt-default-base",
          deploymentModelConfigured: true,
          webOrigin: "http://127.0.0.1:5173",
          screenProxySecret: "test-screen-secret",
          invitationRecipientKey: "test-invite-key",
          sandboxProvider: "fake",
          deploymentLabs: ["projects"],
          workspaceRoots: overrides.workspaceRoots ?? [rootsDir],
          workspaceStateDir: stateDir,
          workspaceCheckImage: overrides.workspaceCheckImage,
        },
      } as unknown as RouterDeps;
      const router = createRouter(deps);
      const raw = createRouterClient(router, {
        context: { actor, userLabs: ["projects"] },
      });
      const wrap = <T extends object>(target: T): T =>
        new Proxy(target, {
          get(obj, prop, receiver) {
            const val = Reflect.get(obj, prop, receiver);
            if (typeof val === "function") {
              return (...args: unknown[]) => runAsTenant(actor, () => val.apply(obj, args));
            }
            if (val && typeof val === "object") return wrap(val);
            return val;
          },
        });
      return wrap(raw);
    }

    it("round-trips an existing oversized-lockfile npm check without authorizing a new one", async () => {
      const { ownerActor } = await seedSpaceAndBot();
      const { repoPath } = createTempRepo(rootTmp, "legacy-check");
      writeFileSync(path.join(repoPath, "pnpm-lock.yaml"), "x".repeat(1024 * 1024 + 1));
      writeFileSync(
        path.join(repoPath, "package.json"),
        JSON.stringify({ scripts: { lint: "biome check ." } }),
      );
      const options = { cwd: repoPath, env: gitEnv };
      execFileSync("git", ["add", "package.json", "pnpm-lock.yaml"], options);
      execFileSync("git", ["commit", "-qm", "add pnpm"], options);
      const client = makeClient(ownerActor, { workspaceRoots: [repoPath] });
      const [repository] = (await client.devWorkspace.capabilities()).authorizedRepositories;
      const project = await client.devWorkspace.projects.create({
        name: "Legacy checks",
        repositoryKey: repository!.repositoryKey,
      });
      const checkCommands = [{ name: "lint", command: "npm", args: ["run", "lint"] }];
      const update = { projectId: project.id, checkCommands };
      await expect(client.devWorkspace.projects.update(update)).rejects.toThrow();
      await system.devProject.update({ where: { id: project.id }, data: { checkCommands } });
      expect((await client.devWorkspace.projects.update(update)).checkCommands).toEqual(
        checkCommands,
      );
      await client.devWorkspace.projects.update({
        projectId: project.id,
        checkCommands: project.checkCommands,
      });
      await expect(client.devWorkspace.projects.update(update)).rejects.toThrow();
    });

    it("reuses the stored task and its original message on retries from the same owner", async () => {
      const { ownerActor, bot } = await seedSpaceAndBot();
      const client = makeClient(ownerActor);
      const [repo] = (await client.devWorkspace.capabilities()).authorizedRepositories;
      const project = await client.devWorkspace.projects.create({
        name: "Retry example",
        repositoryKey: repo!.repositoryKey,
      });
      const request = {
        projectId: project.id,
        botId: bot.id,
        title: "Start one task",
        initialPrompt: "Read the source before planning.",
        clientNonce: randomUUID(),
      };
      const first = await client.devWorkspace.tasks.create(request);
      const retry = await client.devWorkspace.tasks.create(request);
      expect(retry.id).toBe(first.id);
      expect(retry.threadId).toBe(first.threadId);
      expect(await client.devWorkspace.tasks.list({ projectId: project.id })).toHaveLength(1);
      expect((await client.threads.get({ devTaskId: first.id })).messages).toHaveLength(1);
      const another = await client.devWorkspace.tasks.create({
        ...request,
        clientNonce: randomUUID(),
      });
      expect(another.id).not.toBe(first.id);
      await client.threads.clear({ devTaskId: first.id });
      expect((await client.threads.get({ devTaskId: first.id })).messages).toHaveLength(0);
      expect((await client.threads.get({ devTaskId: another.id })).messages).toHaveLength(1);
    });

    async function seedTaskList(overrides: Parameters<typeof makeClient>[1] = {}) {
      const seeded = await seedSpaceAndBot();
      const { ownerActor } = seeded;
      const client = makeClient(ownerActor, overrides);
      const [repo] = (await client.devWorkspace.capabilities()).authorizedRepositories;
      const project = await client.devWorkspace.projects.create({
        name: "Task rows",
        repositoryKey: repo!.repositoryKey,
      });
      const createTask = async (title: string) =>
        (
          await client.devWorkspace.tasks.create({
            projectId: project.id,
            botId: seeded.bot.id,
            title,
          })
        ).id;
      const listed = async (taskId: string) =>
        (
          await client.devWorkspace.tasks.list({ projectId: project.id, includeArchived: true })
        ).find((task) => task.id === taskId)?.phase;
      const phases = async (taskId: string) => {
        const { phase: detail } = await client.devWorkspace.tasks.get({ taskId });
        return { list: await listed(taskId), detail };
      };
      const expectPhase = async (taskId: string, phase: DevTaskPhase) =>
        expect(await phases(taskId)).toEqual({ list: phase, detail: phase });
      const savePlan = (taskId: string, namedChecks = ["patch-whitespace"]) =>
        client.devWorkspace.plans.save({
          taskId,
          summary: "Change the formatter",
          planSteps: [{ id: "s1", title: "Edit the formatter" }],
          writeScope: ["src/"],
          namedChecks,
        });
      const approve = (
        taskId: string,
        operation: "workspace.write" | "workspace.check",
        planVersion = 1,
      ) =>
        client.devWorkspace.plans.approve({
          taskId,
          planVersion,
          workspaceGeneration: 1,
          operation,
          operationKey: `${operation}:${planVersion}:${randomUUID()}`,
        });
      const edit = (taskId: string, planVersion: number, content: string, file = "formatter.mjs") =>
        client.devWorkspace.workspace.applyEdit({
          taskId,
          planVersion,
          workspaceGeneration: 1,
          operationKey: `edit:${randomUUID()}`,
          path: `src/${file}`,
          content,
        });
      const check = (taskId: string, candidateId: string, checkName = "patch-whitespace") =>
        client.devWorkspace.checks.run({
          taskId,
          candidateId,
          checkName,
          operationKey: `check:${randomUUID()}`,
        });
      const send = (taskId: string, text: string) =>
        client.threads.send({ devTaskId: taskId, text });
      const taskRow = (taskId: string) =>
        runAsSystem("read the task row", () =>
          system.devTask.findUniqueOrThrow({ where: { id: taskId } }),
        );
      const settleRun = async (taskId: string, status: RunStatus) => {
        const { threadId } = await taskRow(taskId);
        await runAsSystem("move the task's newest run", async () => {
          const run = await system.run.findFirstOrThrow({
            where: { threadId },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          });
          await system.run.update({
            where: { id: run.id },
            data: { status, completedAt: isTerminal(status) ? new Date() : null },
          });
        });
      };
      const recordCheck = (
        taskId: string,
        candidateId: string,
        checkName: string,
        status: string,
      ) =>
        runAsSystem("record a check run in the isolated runner", () =>
          system.devTaskCheck.create({
            data: {
              spaceId: ownerActor.spaceId,
              taskId,
              ownerUserId: ownerActor.userId,
              candidateId,
              workspaceGeneration: 1,
              checkName,
              commandSummary: "node --test src/formatter.test.mjs",
              operationKey: `recorded:${randomUUID()}`,
              status,
              output: "",
              startedAt: new Date(),
              finishedAt: status === "running" ? null : new Date(),
            },
          }),
        );
      const editOnDisk = async (taskId: string) => {
        const { workspacePath } = await taskRow(taskId);
        writeFileSync(path.join(workspacePath!, "src/formatter.mjs"), "// changed by hand\n");
      };
      const signalsDuring = async (taskId: string, work: () => Promise<unknown>) => {
        const sent: [string, string][] = [];
        const changes = vi
          .spyOn(events, "publishSpaceChange")
          .mockImplementation(async (_spaceId, kind) => {
            sent.push([kind, (await taskRow(taskId)).status]);
          });
        try {
          await work();
        } finally {
          changes.mockRestore();
        }
        return sent;
      };
      return {
        ...seeded,
        project,
        client,
        listed,
        taskRow,
        signalsDuring,
        createTask,
        phases,
        expectPhase,
        savePlan,
        approve,
        edit,
        check,
        send,
        settleRun,
        recordCheck,
        editOnDisk,
      };
    }

    const cleanEdit = 'export const formatSize = (bytes) => bytes + " B";\n';

    it("names a task's phase the same in its list row and on its page through a first change", async () => {
      const { createTask, phases, expectPhase, savePlan, approve, edit, check, send, settleRun } =
        await seedTaskList();
      const task = await createTask("First change");
      await expectPhase(task, "new");
      await send(task, "Label petabyte sizes.");
      await expectPhase(task, "planning");
      await savePlan(task);
      await settleRun(task, "completed");
      await expectPhase(task, "plan_ready");
      await approve(task, "workspace.write");
      await expectPhase(task, "stopped");
      await send(task, "Plan v1 is approved. Continue implementing the approved plan.");
      await expectPhase(task, "working");
      const candidate = await edit(task, 1, cleanEdit);
      await settleRun(task, "completed");
      await expectPhase(task, "changed");
      await approve(task, "workspace.check");

      const signalled: unknown[] = [];
      const changes = vi
        .spyOn(events, "publishSpaceChange")
        .mockImplementation(async (_spaceId, kind) => {
          signalled.push([kind, await phases(task)]);
        });
      await check(task, candidate.id);
      changes.mockRestore();
      expect(signalled).toEqual([
        ["projects", { list: "checking", detail: "checking" }],
        ["projects", { list: "verified", detail: "verified" }],
      ]);

      await send(task, "Also label exabytes.");
      await settleRun(task, "failed");
      await expectPhase(task, "failed");
      await check(task, candidate.id);
      await expectPhase(task, "verified");
    });

    it("names the phase of states a task's own fields used to misread", async () => {
      const ctx = await seedTaskList();
      const { client, createTask, expectPhase, savePlan, approve, edit, check, send, settleRun } =
        ctx;

      const reset = await createTask("Reset after approval");
      await savePlan(reset);
      await approve(reset, "workspace.write");
      await client.devWorkspace.workspace.recover({
        taskId: reset,
        action: "reset_to_base",
        operationKey: "reset-phase",
      });
      await expectPhase(reset, "new");

      const checksOnly = await createTask("Checks approved alone");
      await savePlan(checksOnly);
      await approve(checksOnly, "workspace.check");
      await expectPhase(checksOnly, "plan_ready");
      await send(checksOnly, "Go on.");
      await expectPhase(checksOnly, "planning");

      const archived = await createTask("Archived while asking");
      await savePlan(archived);
      await approve(archived, "workspace.write");
      await send(archived, "Go on.");
      await settleRun(archived, "waiting_input");
      await expectPhase(archived, "asking");
      await client.devWorkspace.tasks.archive({ taskId: archived, archived: true });
      await expectPhase(archived, "archived");
      await settleRun(archived, "cancelled");
      await client.devWorkspace.tasks.archive({ taskId: archived, archived: false });
      await expectPhase(archived, "plan_ready");

      const unchecked = await createTask("Second plan over an unchecked change");
      await savePlan(unchecked);
      await approve(unchecked, "workspace.write");
      const uncheckedCandidate = await edit(unchecked, 1, cleanEdit);
      await expectPhase(unchecked, "changed");
      await savePlan(unchecked);
      await expectPhase(unchecked, "plan_ready");
      await approve(unchecked, "workspace.check", 2);
      await check(unchecked, uncheckedCandidate.id);
      await expectPhase(unchecked, "verified");

      const passedOnOldChange = await createTask(
        "Plan v2 may write, a check passes on v1's change",
      );
      await savePlan(passedOnOldChange);
      await approve(passedOnOldChange, "workspace.write");
      const oldChange = await edit(passedOnOldChange, 1, cleanEdit);
      await savePlan(passedOnOldChange);
      await approve(passedOnOldChange, "workspace.write", 2);
      await approve(passedOnOldChange, "workspace.check", 2);
      expect((await check(passedOnOldChange, oldChange.id)).status).toBe("passed");
      await expectPhase(passedOnOldChange, "stopped");

      const failedThenRevised = async (operation: "workspace.write" | "workspace.check") => {
        const taskId = await createTask(`Failed check, then v2 for ${operation}`);
        await savePlan(taskId);
        await approve(taskId, "workspace.write");
        await approve(taskId, "workspace.check");
        const candidate = await edit(taskId, 1, cleanEdit.replace(";", ";   "));
        expect((await check(taskId, candidate.id)).status).toBe("failed");
        await expectPhase(taskId, "check_failed");
        await savePlan(taskId);
        await expectPhase(taskId, "plan_ready");
        await approve(taskId, operation, 2);
        return taskId;
      };
      await expectPhase(await failedThenRevised("workspace.check"), "changed");
      const revisedToWrite = await failedThenRevised("workspace.write");
      await expectPhase(revisedToWrite, "stopped");
      await expect(edit(revisedToWrite, 2, "x\n", "ignored.log")).rejects.toThrow(
        /ignored by Git/i,
      );
      const { grants } = await client.devWorkspace.tasks.get({ taskId: revisedToWrite });
      expect(grants.find((grant) => grant.planVersion === 2)?.status).toBe("consumed");
      await expectPhase(revisedToWrite, "stopped");

      for (const [status, phase] of [
        ["failed", "check_failed"],
        ["running", "check_interrupted"],
      ] as const) {
        const twoChecks = await createTask(`test ${status}, then patch-whitespace passes`);
        await savePlan(twoChecks, ["patch-whitespace", "test"]);
        await approve(twoChecks, "workspace.write");
        await approve(twoChecks, "workspace.check");
        const candidate = await edit(twoChecks, 1, cleanEdit);
        await ctx.recordCheck(twoChecks, candidate.id, "test", status);
        await expectPhase(twoChecks, phase);
        await check(twoChecks, candidate.id);
        await expectPhase(twoChecks, phase);
      }

      const drifted = await createTask("Archived, then edited on disk");
      await savePlan(drifted);
      await approve(drifted, "workspace.write");
      await edit(drifted, 1, cleanEdit);
      await client.devWorkspace.tasks.archive({ taskId: drifted, archived: true });
      await ctx.editOnDisk(drifted);
      await expectPhase(drifted, "archived");
      expect((await client.devWorkspace.tasks.get({ taskId: drifted })).status).toBe("drifted");

      const approvedAfterFailure = await createTask("Approved after a failed run");
      await send(approvedAfterFailure, "Plan it.");
      await savePlan(approvedAfterFailure);
      await settleRun(approvedAfterFailure, "failed");
      await expectPhase(approvedAfterFailure, "failed");
      await approve(approvedAfterFailure, "workspace.write");
      await expectPhase(approvedAfterFailure, "stopped");
    });

    async function seedChangedTask(overrides: Parameters<typeof makeClient>[1] = {}) {
      const ctx = await seedTaskList(overrides);
      const taskId = await ctx.createTask("A change");
      await ctx.savePlan(taskId, ["patch-whitespace", "test"]);
      await ctx.approve(taskId, "workspace.write");
      await ctx.approve(taskId, "workspace.check");
      const candidate = await ctx.edit(taskId, 1, cleanEdit);
      return { ...ctx, taskId, candidate };
    }

    it("tells task lists once when an edit is refused for drift", async () => {
      const { taskId, edit, editOnDisk, signalsDuring } = await seedChangedTask();
      await editOnDisk(taskId);
      const sent = await signalsDuring(taskId, () =>
        expect(edit(taskId, 1, cleanEdit)).rejects.toThrow(/drift/i),
      );
      expect(sent).toEqual([["projects", "drifted"]]);
    });

    it("tells task lists once when a check is refused for drift", async () => {
      const { taskId, candidate, check, editOnDisk, signalsDuring } = await seedChangedTask();
      await editOnDisk(taskId);
      const sent = await signalsDuring(taskId, () =>
        expect(check(taskId, candidate.id)).rejects.toThrow(/drift/i),
      );
      expect(sent).toEqual([["projects", "drifted"]]);
    });

    it("tells task lists when reading a task first finds it drifted, and not again", async () => {
      const { taskId, client, editOnDisk, signalsDuring } = await seedChangedTask();
      await editOnDisk(taskId);
      const read = () => client.devWorkspace.tasks.get({ taskId });
      expect(await signalsDuring(taskId, read)).toEqual([["projects", "drifted"]]);
      expect(await signalsDuring(taskId, read)).toEqual([]);
    });

    it("tells task lists when a failed edit leaves the task interrupted, and not when it is undone", async () => {
      const { taskId, edit, signalsDuring, ownerActor, taskRow } = await seedChangedTask();
      const undone = await signalsDuring(taskId, () =>
        expect(edit(taskId, 1, "x\n", "ignored.log")).rejects.toThrow(/ignored by Git/i),
      );
      expect(undone).toEqual([]);

      const { workspacePath } = await taskRow(taskId);
      const prismaThatWritesDuringTheEdit = db.prisma.$extends({
        query: {
          devTask: {
            async update({ args, query }) {
              const result = await query(args);
              if (typeof args.data.activeOperationKey === "string") {
                writeFileSync(path.join(workspacePath!, "src/formatter.mjs"), "// concurrent\n");
              }
              return result;
            },
          },
        },
      });
      const racing = makeClient(ownerActor, { prisma: prismaThatWritesDuringTheEdit });
      const interrupted = await signalsDuring(taskId, () =>
        expect(
          racing.devWorkspace.workspace.applyEdit({
            taskId,
            planVersion: 1,
            workspaceGeneration: 1,
            operationKey: `edit:${randomUUID()}`,
            path: "src/ignored.log",
            content: "x\n",
          }),
        ).rejects.toThrow(/ignored by Git/i),
      );
      expect(interrupted).toEqual([["projects", "interrupted"]]);
    });

    it("tells task lists when the check runner fails after the check started", async (test) => {
      if (!hasLocalDockerImage(LOCAL_CHECK_IMAGE)) test.skip();
      const { taskId, candidate, check, editOnDisk } = await seedChangedTask({
        workspaceCheckImage: LOCAL_CHECK_IMAGE,
      });
      const sent: string[] = [];
      const changes = vi.spyOn(events, "publishSpaceChange").mockImplementation(async () => {
        if (sent.length === 0) await editOnDisk(taskId);
        const checks = await runAsSystem("read the task's checks", () =>
          system.devTaskCheck.findMany({ where: { taskId }, select: { status: true } }),
        );
        sent.push(checks.map((row) => row.status).join());
      });
      try {
        await expect(check(taskId, candidate.id, "test")).rejects.toThrow();
      } finally {
        changes.mockRestore();
      }
      expect(sent).toEqual(["running", "interrupted"]);
    });

    it("tells task lists when a read refused for its repository or bot withdraws an approval", async () => {
      const { client, createTask, savePlan, approve, signalsDuring, ownerActor, bot, expectPhase } =
        await seedTaskList();
      const taskId = await createTask("Approved, then its repository is no longer allowed");
      await savePlan(taskId);
      await approve(taskId, "workspace.write");
      await expectPhase(taskId, "stopped");
      const elsewhere = makeClient(ownerActor, {
        workspaceRoots: [mkdtempSync(path.join(rootTmp, "none-"))],
      });
      const refusedRead = () =>
        expect(elsewhere.devWorkspace.tasks.get({ taskId })).rejects.toThrow();
      expect(await signalsDuring(taskId, refusedRead)).toEqual([["projects", "ready"]]);
      expect(await signalsDuring(taskId, refusedRead)).toEqual([]);
      await expectPhase(taskId, "plan_ready");

      await approve(taskId, "workspace.write");
      await expectPhase(taskId, "stopped");
      const archiveBot = (archivedAt: Date | null) =>
        runAsSystem("archive the task's bot", () =>
          system.bot.update({ where: { id: bot.id }, data: { archivedAt } }),
        );
      await archiveBot(new Date());
      const botGone = () => expect(client.devWorkspace.tasks.get({ taskId })).rejects.toThrow();
      expect(await signalsDuring(taskId, botGone)).toEqual([["projects", "ready"]]);
      expect(await signalsDuring(taskId, botGone)).toEqual([]);
      await archiveBot(null);
      await expectPhase(taskId, "plan_ready");
    });

    it("answers a restore with the phase the task's workspace is in, before anyone opens it", async () => {
      const ctx = await seedTaskList();
      const { client, createTask, savePlan, approve, edit, listed } = ctx;
      const archivedChange = async (title: string) => {
        const taskId = await createTask(title);
        await savePlan(taskId);
        await approve(taskId, "workspace.write");
        await edit(taskId, 1, cleanEdit);
        await client.devWorkspace.tasks.archive({ taskId, archived: true });
        return taskId;
      };
      const restored = async (taskId: string) => ({
        restore: (await client.devWorkspace.tasks.archive({ taskId, archived: false })).phase,
        list: await listed(taskId),
      });

      const drifted = await archivedChange("Edited on disk while archived");
      await ctx.editOnDisk(drifted);
      expect(await restored(drifted)).toEqual({ restore: "drifted", list: "drifted" });

      const abandoned = await archivedChange("An edit abandoned while archived");
      await runAsSystem("leave an edit unfinished", () =>
        system.devTask.update({
          where: { id: abandoned },
          data: { activeOperationKey: "edit:abandoned" },
        }),
      );
      expect(await restored(abandoned)).toEqual({ restore: "interrupted", list: "interrupted" });
    });

    it("names a verified task whose check fails on a second run check_failed", async (test) => {
      if (!hasLocalDockerImage(LOCAL_CHECK_IMAGE) || !hasLocalDockerImage(LINT_IMAGE)) test.skip();
      const { taskId, edit, check, ownerActor, expectPhase } = await seedChangedTask({
        workspaceCheckImage: LINT_IMAGE,
      });
      const candidate = await edit(
        taskId,
        1,
        'import { execFileSync } from "node:child_process";\nimport { test } from "node:test";\ntest("requires biome", () => {\n  execFileSync("biome", ["--version"]);\n});\n',
        "formatter.test.mjs",
      );
      expect((await check(taskId, candidate.id)).status).toBe("passed");
      expect((await check(taskId, candidate.id, "test")).status).toBe("passed");
      await expectPhase(taskId, "verified");
      const withoutBiome = makeClient(ownerActor, { workspaceCheckImage: LOCAL_CHECK_IMAGE });
      const rerun = await withoutBiome.devWorkspace.checks.run({
        taskId,
        candidateId: candidate.id,
        checkName: "test",
        operationKey: `check:${randomUUID()}`,
      });
      expect(rerun.status).toBe("failed");
      await expectPhase(taskId, "check_failed");
    });

    it("tells task lists about a restore whose workspace read then fails", async () => {
      const { taskId, client, ownerActor, signalsDuring, taskRow } = await seedChangedTask();
      await client.devWorkspace.tasks.archive({ taskId, archived: true });
      let restored = false;
      const failingRead = db.prisma.$extends({
        query: {
          devTask: {
            async update({ args, query }) {
              const result = await query(args);
              if (args.data.archivedAt === null) restored = true;
              return result;
            },
            async findFirst({ args, query }) {
              if (!restored) return query(args);
              restored = false;
              throw new Error("The database went away");
            },
          },
        },
      });
      const restoring = makeClient(ownerActor, { prisma: failingRead });
      const sent = await signalsDuring(taskId, () =>
        expect(restoring.devWorkspace.tasks.archive({ taskId, archived: false })).rejects.toThrow(),
      );
      expect(sent).toEqual([["projects", "planning"]]);
      expect((await taskRow(taskId)).archivedAt).toBeNull();
    });

    it("tells task lists about a recovery whose receipt cannot be written after it committed", async () => {
      const { taskId, client, editOnDisk, signalsDuring, taskRow } = await seedChangedTask();
      await editOnDisk(taskId);
      expect((await client.devWorkspace.tasks.get({ taskId })).status).toBe("drifted");
      const { workspacePath } = await taskRow(taskId);
      mkdirSync(path.join(path.dirname(workspacePath!), ".recovery-ops.json"));
      const sent = await signalsDuring(taskId, () =>
        expect(
          client.devWorkspace.workspace.recover({
            taskId,
            action: "capture_drift",
            operationKey: `capture:${randomUUID()}`,
          }),
        ).rejects.toThrow(),
      );
      expect(sent).toEqual([["projects", "review"]]);
    });

    it.each<{
      action: DevRecoveryAction;
      before: string;
      writes: (data: Record<string, unknown>) => boolean;
    }>([
      {
        action: "capture_drift",
        before: "drifted",
        writes: (data) => typeof data.activeCandidateId === "string",
      },
      {
        action: "clear_interruption",
        before: "interrupted",
        writes: (data) => data.activeOperationKey === null,
      },
      {
        action: "reset_to_base",
        before: "review",
        writes: (data) => "workspaceGeneration" in data,
      },
    ])(
      "does not tell task lists about a $action recovery that was rolled back",
      async ({ action, before, writes }) => {
        const { taskId, client, editOnDisk, ownerActor, signalsDuring, taskRow } =
          await seedChangedTask();
        if (action === "capture_drift") {
          await editOnDisk(taskId);
          await client.devWorkspace.tasks.get({ taskId });
        }
        if (action === "clear_interruption") {
          await runAsSystem("an edit ended mid-write", () =>
            system.devTask.update({ where: { id: taskId }, data: { status: "interrupted" } }),
          );
        }
        let rolledBack = false;
        const rollback = db.prisma.$extends({
          query: {
            devTask: {
              async update({ args, query }) {
                const result = await query(args);
                if (!rolledBack && writes(args.data as Record<string, unknown>)) {
                  rolledBack = true;
                  throw new Error("The commit failed");
                }
                return result;
              },
            },
          },
        });
        const failing = makeClient(ownerActor, { prisma: rollback });
        const sent = await signalsDuring(taskId, () =>
          expect(
            failing.devWorkspace.workspace.recover({
              taskId,
              action,
              operationKey: `${action}:${randomUUID()}`,
            }),
          ).rejects.toThrow("The commit failed"),
        );
        expect(rolledBack).toBe(true);
        expect(sent).toEqual([]);
        expect((await taskRow(taskId)).status).toBe(before);
      },
    );

    it("does not tell task lists about a recovery refused for another Space's task", async () => {
      const { taskId, signalsDuring } = await seedChangedTask();
      const stranger = await seedTaskList();
      const sent = await signalsDuring(taskId, () =>
        expect(
          stranger.client.devWorkspace.workspace.recover({
            taskId,
            action: "reset_to_base",
            operationKey: `reset:${randomUUID()}`,
          }),
        ).rejects.toThrow(),
      );
      expect(sent).toEqual([]);
    });

    it("does not tell task lists about a check interruption that was rolled back", async (test) => {
      if (!hasLocalDockerImage(LOCAL_CHECK_IMAGE)) test.skip();
      const { taskId, candidate, editOnDisk, ownerActor } = await seedChangedTask({
        workspaceCheckImage: LOCAL_CHECK_IMAGE,
      });
      let failCommit = true;
      const rollback = db.prisma.$extends({
        query: {
          devTaskCheck: {
            async updateMany({ args, query }) {
              const result = await query(args);
              if (failCommit && args.data.status === "interrupted") {
                failCommit = false;
                throw new Error("The commit failed");
              }
              return result;
            },
          },
        },
      });
      const failing = makeClient(ownerActor, {
        workspaceCheckImage: LOCAL_CHECK_IMAGE,
        prisma: rollback,
      });
      const sent: string[] = [];
      const changes = vi.spyOn(events, "publishSpaceChange").mockImplementation(async () => {
        if (sent.length === 0) await editOnDisk(taskId);
        const checks = await runAsSystem("read the task's checks", () =>
          system.devTaskCheck.findMany({ where: { taskId }, select: { status: true } }),
        );
        sent.push(checks.map((row) => row.status).join());
      });
      try {
        await expect(
          failing.devWorkspace.checks.run({
            taskId,
            candidateId: candidate.id,
            checkName: "test",
            operationKey: `check:${randomUUID()}`,
          }),
        ).rejects.toThrow();
      } finally {
        changes.mockRestore();
      }
      expect(failCommit).toBe(false);
      expect(sent).toEqual(["running"]);
    });

    const workerLease = { leaseOwner: "test-worker", leaseFence: 1 };

    const takeRunAsWorker = (runId: string) =>
      runAsSystem("a worker takes the run", async () => {
        await system.run.update({
          where: { id: runId },
          data: {
            status: "running",
            ...workerLease,
            leaseExpiresAt: new Date(Date.now() + 60_000),
          },
        });
        return system.attempt.create({ data: { runId, fence: 1, status: "running" } });
      });

    const askPerson = async (
      run: { id: string; spaceId: string; botId: string; threadId: string },
      requestThreadId?: string,
    ) => {
      const attempt = await takeRunAsWorker(run.id);
      const paused = await runAsSystem("the agent asks the person", () =>
        events.pauseRunForInput({
          spaceId: run.spaceId,
          threadId: run.threadId,
          ...(requestThreadId ? { requestThreadId } : {}),
          botId: run.botId,
          runId: run.id,
          attemptId: attempt.id,
          ...workerLease,
          blocks: [{ kind: "ask", text: "Which file should change?", status: "pending" }],
        }),
      );
      expect(paused).not.toBe(false);
    };

    const startHelper = (
      ctx: Awaited<ReturnType<typeof seedSpaceAndBot>>,
      cardThreadId: string,
      status: RunStatus,
      delegatedFromRunId?: string,
    ) =>
      runAsSystem("start a background helper", async () => {
        const card = await createThreadMessage(db.prisma, {
          threadId: cardThreadId,
          botId: ctx.bot.id,
          role: "bot",
          blocks: [
            {
              kind: "subagent",
              agentId: `helper-${randomUUID()}`,
              name: "Reviewer",
              task: "Review formatter.mjs",
              status: "running",
            },
          ],
        });
        const thread = await system.thread.create({
          data: { spaceId: ctx.space.id, userId: ctx.ownerActor.userId, helperBotId: ctx.bot.id },
        });
        const task = await system.task.create({
          data: {
            spaceId: ctx.space.id,
            botId: ctx.bot.id,
            userId: ctx.ownerActor.userId,
            threadId: thread.id,
            prompt: "Review formatter.mjs",
            status: "queued",
          },
        });
        return system.run.create({
          data: {
            spaceId: ctx.space.id,
            botId: ctx.bot.id,
            userId: ctx.ownerActor.userId,
            threadId: thread.id,
            taskId: task.id,
            status,
            trigger: BACKGROUND_HELPER_TRIGGER,
            sourceMessageId: card.id,
            delegatedFromRunId,
          },
        });
      });

    const newestRun = (threadId: string) =>
      runAsSystem("read the thread's newest run", () =>
        system.run.findFirstOrThrow({
          where: { threadId },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        }),
      );

    it("keeps the turn with an answered run while a newer helper result has finished", async () => {
      const ctx = await seedChangedTask();
      const { taskId, client, send, taskRow, expectPhase } = ctx;
      await send(taskId, "Also label exabytes.");
      const { threadId } = await taskRow(taskId);
      const parent = await newestRun(threadId);
      const helper = await startHelper(ctx, threadId, "completed", parent.id);
      await askPerson(parent);
      await expectPhase(taskId, "asking");

      await runAsSystem("the helper's result comes back to the task chat", () =>
        returnHelperOutcome({ prisma: db.prisma, events }, helper, {
          status: "completed",
          text: "Reviewed.",
        }),
      );
      const result = await newestRun(threadId);
      expect(result.trigger).toBe(HELPER_RESULT_TRIGGER);
      await runAsSystem("the result turn finishes", () =>
        system.run.update({
          where: { id: result.id },
          data: { status: "completed", completedAt: new Date() },
        }),
      );
      await expectPhase(taskId, "asking");

      const question = await runAsSystem("read the question card", () =>
        system.message.findFirstOrThrow({ where: { threadId, runId: parent.id, role: "bot" } }),
      );
      await client.threads.answer({
        devTaskId: taskId,
        runId: parent.id,
        messageId: question.id,
        answer: "formatter",
      });
      expect((await client.threads.get({ devTaskId: taskId })).run?.status).toBe("queued");
      await expectPhase(taskId, "working");
      await runAsSystem("a worker starts the answered run", () =>
        system.run.update({ where: { id: parent.id }, data: { status: "running" } }),
      );
      expect((await client.threads.get({ devTaskId: taskId })).run?.status).toBe("running");
      await expectPhase(taskId, "working");
    });

    it("hands the turn to the person when a helper asks in the task chat", async () => {
      const ctx = await seedChangedTask();
      const { taskId, client, send, settleRun, taskRow, expectPhase, project } = ctx;
      await send(taskId, "Have a helper review the change.");
      await settleRun(taskId, "completed");
      const { threadId } = await taskRow(taskId);
      const helper = await startHelper(ctx, threadId, "queued");
      await askPerson(helper, threadId);
      expect((await client.threads.get({ devTaskId: taskId })).run?.status).toBe("waiting_input");
      await expectPhase(taskId, "asking");
      const listed = await client.devWorkspace.tasks.list({ projectId: project.id });
      expect({
        list: listed.find((task) => task.id === taskId)?.hasPendingApproval,
        detail: (await client.devWorkspace.tasks.get({ taskId })).hasPendingApproval,
      }).toEqual({ list: true, detail: true });
    });

    const statusAndPending = async (ctx: Awaited<ReturnType<typeof seedChangedTask>>) => {
      const detail = await ctx.client.devWorkspace.tasks.get({ taskId: ctx.taskId });
      const listed = await ctx.client.devWorkspace.tasks.list({ projectId: ctx.project.id });
      return {
        status: detail.status,
        list: listed.find((task) => task.id === ctx.taskId)?.hasPendingApproval,
        detail: detail.hasPendingApproval,
      };
    };

    it("hands the turn to the person when the agent asks on a drifted task, and back on the answer", async () => {
      const ctx = await seedChangedTask();
      const { taskId, client, send, settleRun, taskRow, editOnDisk, expectPhase } = ctx;
      await send(taskId, "Also label exabytes.");
      const { threadId } = await taskRow(taskId);
      const parent = await newestRun(threadId);
      await askPerson(parent);
      await editOnDisk(taskId);
      await expectPhase(taskId, "asking");
      expect(await statusAndPending(ctx)).toEqual({ status: "drifted", list: true, detail: true });

      const question = await runAsSystem("read the question card", () =>
        system.message.findFirstOrThrow({ where: { threadId, runId: parent.id, role: "bot" } }),
      );
      await client.threads.answer({
        devTaskId: taskId,
        runId: parent.id,
        messageId: question.id,
        answer: "formatter",
      });
      await expectPhase(taskId, "working");
      await settleRun(taskId, "completed");
      await expectPhase(taskId, "drifted");
    });

    it("keeps the turn with the agent while it works on a drifted task", async () => {
      const ctx = await seedChangedTask();
      const { taskId, send, settleRun, editOnDisk, expectPhase } = ctx;
      await editOnDisk(taskId);
      await expectPhase(taskId, "drifted");
      await send(taskId, "Read the formatter again.");
      await expectPhase(taskId, "working");
      await settleRun(taskId, "running");
      await expectPhase(taskId, "working");
      expect(await statusAndPending(ctx)).toEqual({
        status: "drifted",
        list: false,
        detail: false,
      });
      await settleRun(taskId, "completed");
      await expectPhase(taskId, "drifted");
    });

    it("keeps the turn with the agent while a check runs on a task still marked drifted", async () => {
      const ctx = await seedChangedTask();
      const { taskId, candidate, editOnDisk, check, taskRow, phases, expectPhase } = ctx;
      await editOnDisk(taskId);
      await expectPhase(taskId, "drifted");
      const { workspacePath } = await taskRow(taskId);
      writeFileSync(path.join(workspacePath!, "src/formatter.mjs"), cleanEdit);

      const whenTold: Awaited<ReturnType<typeof phases>>[] = [];
      const changes = vi.spyOn(events, "publishSpaceChange").mockImplementation(async () => {
        whenTold.push(await phases(taskId));
      });
      try {
        await check(taskId, candidate.id);
      } finally {
        changes.mockRestore();
      }
      expect(whenTold).toEqual([
        { list: "checking", detail: "checking" },
        { list: "changed", detail: "changed" },
      ]);
    });

    it("gives the person the turn in the task list for a check left running with no writer", async () => {
      const { taskId, candidate, client, project, recordCheck, expectPhase } =
        await seedChangedTask();
      await recordCheck(taskId, candidate.id, "test", "running");
      const [listed] = await client.devWorkspace.tasks.list({ projectId: project.id });
      expect({ phase: listed?.phase, latestCheckStatus: listed?.latestCheckStatus }).toEqual({
        phase: "check_interrupted",
        latestCheckStatus: "interrupted",
      });
      await expectPhase(taskId, "check_interrupted");
    });

    it("settles a check an earlier writer left running when the next writer takes the task, and says so", async () => {
      const { taskId, candidate, client, project, recordCheck, check } = await seedChangedTask();
      await recordCheck(taskId, candidate.id, "patch-whitespace", "running");

      const whenTold: { phase?: string; latestCheckStatus?: string | null }[] = [];
      const changes = vi.spyOn(events, "publishSpaceChange").mockImplementation(async () => {
        const [listed] = await client.devWorkspace.tasks.list({ projectId: project.id });
        whenTold.push({ phase: listed?.phase, latestCheckStatus: listed?.latestCheckStatus });
      });
      try {
        await check(taskId, candidate.id);
      } finally {
        changes.mockRestore();
      }
      expect(whenTold).toEqual([
        { phase: "check_interrupted", latestCheckStatus: "interrupted" },
        { phase: "checking", latestCheckStatus: "running" },
        { phase: "changed", latestCheckStatus: "passed" },
      ]);
    });

    it("settles a check an earlier writer left running on a refused ignored edit, and says so", async () => {
      const { taskId, candidate, client, project, recordCheck, edit } = await seedChangedTask();
      const staleCheck = await recordCheck(taskId, candidate.id, "test", "running");

      const whenTold: { phase?: string; latestCheckStatus?: string | null }[] = [];
      const changes = vi.spyOn(events, "publishSpaceChange").mockImplementation(async () => {
        const [listed] = await client.devWorkspace.tasks.list({ projectId: project.id });
        whenTold.push({ phase: listed?.phase, latestCheckStatus: listed?.latestCheckStatus });
      });
      try {
        await expect(edit(taskId, 1, "x\n", "ignored.log")).rejects.toThrow(/ignored by Git/i);
      } finally {
        changes.mockRestore();
      }
      expect(whenTold).toEqual([{ phase: "check_interrupted", latestCheckStatus: "interrupted" }]);
      const row = await runAsSystem("read check status after ignored edit", () =>
        system.devTaskCheck.findUniqueOrThrow({ where: { id: staleCheck.id } }),
      );
      expect(row.status).toBe("interrupted");
    });

    it("does not interrupt a live check when a writer loses its lease before repairing", async () => {
      const { taskId, candidate, ownerActor, recordCheck } = await seedChangedTask();
      const liveCheck = await recordCheck(taskId, candidate.id, "test", "running");
      const leaseKey = `dev-task-writer:${taskId}`;
      let revoked = false;
      const prismaWithStaleLease = new Proxy(db.prisma, {
        get(target, prop, receiver) {
          if (prop === "devTaskCheck") {
            const model = Reflect.get(target, prop, receiver);
            return new Proxy(model, {
              get(modelTarget, modelProp, modelReceiver) {
                if (modelProp === "findMany" && !revoked) {
                  return async (...args: Parameters<typeof model.findMany>) => {
                    revoked = true;
                    await runAsSystem(
                      "revoke writer lease before the repair transaction",
                      () => system.$executeRaw`DELETE FROM "leases" WHERE "key" = ${leaseKey}`,
                    );
                    return model.findMany(...args);
                  };
                }
                return Reflect.get(modelTarget, modelProp, modelReceiver);
              },
            });
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      await expect(
        runAsTenant(ownerActor, () =>
          saveDevPlanRevision(
            {
              prisma: prismaWithStaleLease,
              events,
              config: { authorizedRoots: [rootsDir], stateDir },
            },
            ownerActor,
            {
              taskId,
              summary: "Late plan change",
              planSteps: [{ id: "s1", title: "Should fail lease fence" }],
              writeScope: ["src/"],
              namedChecks: ["patch-whitespace"],
            },
          ),
        ),
      ).rejects.toThrow(/lease expired/i);
      expect(revoked).toBe(true);
      const row = await runAsSystem("read check status after fenced repair", () =>
        system.devTaskCheck.findUniqueOrThrow({ where: { id: liveCheck.id } }),
      );
      expect(row.status).toBe("running");
    });

    it("hands the turn to the same side as the task chat for every mix of runs", async () => {
      const ctx = await seedTaskList();
      const { client, createTask, taskRow, ownerActor, bot, space } = ctx;
      type Seed = {
        runs: { status: RunStatus; trigger?: string; id?: string }[];
        helper?: { status: RunStatus; cardInTaskChat: boolean };
        sameInstant?: boolean;
      };
      const one = (status: RunStatus, trigger?: string) => ({ status, trigger });
      const tied = (first: RunStatus, second: RunStatus): Seed => {
        const id = randomUUID();
        return {
          runs: [
            { status: first, id: `${id}-a` },
            { status: second, id: `${id}-b` },
          ],
          sameInstant: true,
        };
      };
      const seeds: Record<string, Seed> = {
        "no runs": { runs: [] },
        ...Object.fromEntries(RunStatus.options.map((status) => [status, { runs: [one(status)] }])),
        ...Object.fromEntries(
          RunStatus.options.flatMap((older) =>
            RunStatus.options.map((newer) => [
              `${older}, then ${newer}`,
              { runs: [one(older), one(newer)] },
            ]),
          ),
        ),
        "a helper asks in the task chat": {
          runs: [one("completed")],
          helper: { status: "waiting_input", cardInTaskChat: true },
        },
        "a helper asks in another chat": {
          runs: [one("completed")],
          helper: { status: "waiting_input", cardInTaskChat: false },
        },
        "a helper works for the task chat": {
          runs: [one("failed")],
          helper: { status: "running", cardInTaskChat: true },
        },
        "ticket work on the task chat": { runs: [one("failed"), one("running", "tickets")] },
        "ticket work waits on the person": { runs: [one("waiting_input", "tickets")] },
        "completed and failed at one instant, failed with the later id": tied(
          "completed",
          "failed",
        ),
        "failed and completed at one instant, completed with the later id": tied(
          "failed",
          "completed",
        ),
      };

      const threads: Record<string, string> = {};
      const tasks: Record<string, string> = {};
      const start = Date.now() - 60_000;
      for (const [name, seed] of Object.entries(seeds)) {
        const taskId = await createTask(name);
        const { threadId } = await taskRow(taskId);
        tasks[name] = taskId;
        threads[name] = threadId;
        await runAsSystem("seed the task chat's runs", async () => {
          const turn = await system.task.create({
            data: {
              spaceId: space.id,
              botId: bot.id,
              userId: ownerActor.userId,
              threadId,
              prompt: name,
              status: "queued",
            },
          });
          for (const [index, run] of seed.runs.entries()) {
            const at = start + (seed.sameInstant ? 0 : index) * 1_000;
            await system.run.create({
              data: {
                ...(run.id ? { id: run.id } : {}),
                spaceId: space.id,
                botId: bot.id,
                userId: ownerActor.userId,
                threadId,
                taskId: turn.id,
                status: run.status,
                trigger: run.trigger ?? "user",
                createdAt: new Date(at),
                completedAt: isTerminal(run.status) ? new Date(at + 500) : null,
              },
            });
          }
        });
        if (seed.helper) {
          await startHelper(
            ctx,
            seed.helper.cardInTaskChat ? threadId : ctx.directThread.id,
            seed.helper.status,
          );
        }
      }

      const chatTurn = (chat: Awaited<ReturnType<typeof client.threads.get>>, threadId: string) => {
        if (chat.activeRuns?.some((run) => isRunWaitingOnUser(run.status))) return "asking";
        if (chat.activeRuns?.some((run) => run.threadId === threadId && isRunWorking(run.status)))
          return "working";
        return chat.run?.status === "failed" ? "failed" : "idle";
      };
      const turns = await runAsTenant(ownerActor, () =>
        readThreadTurns(
          db.prisma,
          Object.values(threads).map((threadId) => ({ threadId, botId: bot.id })),
        ),
      );
      const chat: Record<string, string> = {};
      const phase: Record<string, string | undefined> = {};
      for (const [name, threadId] of Object.entries(threads)) {
        chat[name] = chatTurn(await client.threads.get({ devTaskId: tasks[name]! }), threadId);
        phase[name] = turns.get(threadId)?.kind;
      }
      expect(phase).toEqual(chat);
      expect([
        phase["completed and failed at one instant, failed with the later id"],
        phase["failed and completed at one instant, completed with the later id"],
      ]).toEqual(["failed", "idle"]);
      expect(new Set(Object.values(chat))).toEqual(
        new Set(["asking", "working", "failed", "idle"]),
      );
    }, 180_000);

    it("retains a shared repository and the other member's task when a creator leaves", async () => {
      const { ownerActor, teammateActor, bot } = await seedSpaceAndBot();
      const client = makeClient(ownerActor);
      const [repo] = (await client.devWorkspace.capabilities()).authorizedRepositories;
      const project = await client.devWorkspace.projects.create({
        name: "Continuity",
        repositoryKey: repo!.repositoryKey,
      });
      const task = await client.devWorkspace.tasks.create({
        projectId: project.id,
        botId: bot.id,
        title: "Continue after handover",
      });
      await runAsSystem("remove former project creator", async () => {
        await system.devProject.update({
          where: { id: project.id },
          data: { createdByUserId: teammateActor.userId },
        });
        await system.user.delete({ where: { id: teammateActor.userId } });
      });
      const resumed = await client.devWorkspace.tasks.get({ taskId: task.id });
      expect(resumed.project.createdByUserId).toBeNull();
      expect(resumed.threadId).toBe(task.threadId);
    });

    it("isolates two tasks for one bot across reads, sends, search, context assembly, tools, helpers, approvals, diffs, checks, patch export, drift recovery, and negative access", async () => {
      const { ownerActor, teammateActor, bot, directThread, space } = await seedSpaceAndBot();
      const ownerClient = makeClient(ownerActor);
      const dockerEnabledClient = hasLocalDockerImage(LOCAL_CHECK_IMAGE)
        ? makeClient(ownerActor, { workspaceCheckImage: LOCAL_CHECK_IMAGE })
        : null;
      const teammateClient = makeClient(teammateActor);

      const caps = await ownerClient.devWorkspace.capabilities();
      expect(caps.enabled).toBe(true);
      expect(caps.workspaceConfigured).toBe(true);
      expect(caps.authorizedRepositories).toHaveLength(1);
      const authorizedRepo = caps.authorizedRepositories[0]!;
      expect(authorizedRepo.defaultBaseCommit).toBe(head);
      expect(authorizedRepo.detectedChecks.map((check) => check.name)).toEqual([
        "patch-whitespace",
        "test",
      ]);

      await expect(
        ownerClient.devWorkspace.projects.create({
          name: "Escape",
          repositoryKey: "/etc",
        }),
      ).rejects.toThrow(/authorized/i);

      await expect(
        ownerClient.devWorkspace.projects.create({
          name: "Custom Check Attempt",
          repositoryKey: authorizedRepo.repositoryKey,
          checkCommands: [
            { name: "custom", command: "node", args: ["--test", "src/formatter.test.mjs"] },
          ],
        }),
      ).rejects.toThrow(/Custom check definition/i);

      const project = await ownerClient.devWorkspace.projects.create({
        name: "Rakazo Sample",
        repositoryKey: authorizedRepo.repositoryKey,
      });
      expect(project.defaultBaseCommit).toBe(head);
      expect(project.checkCommands.map((check) => check.name)).toEqual([
        "patch-whitespace",
        "test",
      ]);

      await expect(
        teammateClient.devWorkspace.projects.update({ projectId: project.id, name: "Changed" }),
      ).rejects.toThrow();
      await expect(
        teammateClient.devWorkspace.projects.archive({ projectId: project.id, archived: true }),
      ).rejects.toThrow();

      const taskA = await ownerClient.devWorkspace.tasks.create({
        projectId: project.id,
        botId: bot.id,
        title: "Add petabyte formatting",
        modelProvider: "openai",
        modelId: "gpt-task-a-override",
        initialPrompt: "Task A secret marker: MARKER_ALPHA_91",
      });
      const taskB = await ownerClient.devWorkspace.tasks.create({
        projectId: project.id,
        botId: bot.id,
        title: "Add unit test coverage",
        initialPrompt: "Task B secret marker: MARKER_BETA_42",
      });

      await ownerClient.threads.send({
        botId: bot.id,
        text: "Direct chat control marker: MARKER_DIRECT_77",
      });

      const botAfterTasks = await runAsSystem("check bot defaults unchanged", () =>
        system.bot.findUniqueOrThrow({ where: { id: bot.id } }),
      );
      expect(botAfterTasks.modelProvider).toBe("openai");
      expect(botAfterTasks.modelId).toBe("gpt-default-base");
      expect(taskA.threadId).not.toBe(taskB.threadId);
      expect(taskA.threadId).not.toBe(directThread.id);
      expect(taskB.threadId).not.toBe(directThread.id);
      expect(taskA.effectiveModel).toEqual({
        provider: "openai",
        modelId: "gpt-task-a-override",
        source: "task_override",
      });
      expect(taskB.effectiveModel).toEqual({
        provider: "openai",
        modelId: "gpt-default-base",
        source: "bot_default",
      });

      const [snapA, snapB, snapDirect] = await Promise.all([
        ownerClient.threads.get({ devTaskId: taskA.id }),
        ownerClient.threads.get({ devTaskId: taskB.id }),
        ownerClient.threads.get({ botId: bot.id }),
      ]);
      const textOf = (snap: Awaited<ReturnType<typeof ownerClient.threads.get>>) =>
        JSON.stringify(snap.messages);
      expect(textOf(snapA)).toContain("MARKER_ALPHA_91");
      expect(textOf(snapA)).not.toContain("MARKER_BETA_42");
      expect(textOf(snapA)).not.toContain("MARKER_DIRECT_77");
      expect(textOf(snapB)).toContain("MARKER_BETA_42");
      expect(textOf(snapB)).not.toContain("MARKER_ALPHA_91");
      expect(textOf(snapB)).not.toContain("MARKER_DIRECT_77");
      expect(textOf(snapDirect)).toContain("MARKER_DIRECT_77");
      expect(textOf(snapDirect)).not.toContain("MARKER_ALPHA_91");
      expect(textOf(snapDirect)).not.toContain("MARKER_BETA_42");

      await runAsTenant(ownerActor, async () => {
        const searchA = await searchHistory(
          db.prisma,
          {
            spaceId: ownerActor.spaceId,
            threadId: taskA.threadId,
            botId: bot.id,
            requesterUserId: ownerActor.userId,
            allowMyChats: false,
          },
          { query: "MARKER_ALPHA_91", scope: "this_chat" },
        );
        expect(searchA.messages.length).toBe(1);

        const crossSearchA = await searchHistory(
          db.prisma,
          {
            spaceId: ownerActor.spaceId,
            threadId: taskA.threadId,
            botId: bot.id,
            requesterUserId: ownerActor.userId,
            allowMyChats: false,
          },
          { query: "MARKER_BETA_42", scope: "this_chat" },
        );
        expect(crossSearchA.messages).toHaveLength(0);

        const directSearch = await searchHistory(
          db.prisma,
          {
            spaceId: ownerActor.spaceId,
            threadId: directThread.id,
            botId: bot.id,
            requesterUserId: ownerActor.userId,
            allowMyChats: true,
          },
          { query: "MARKER_ALPHA_91", scope: "my_chats" },
        );
        expect(directSearch.messages).toHaveLength(0);

        const taskBMessageId = snapB.messages[0]!.id;
        const crossRead = await readHistory(
          db.prisma,
          {
            spaceId: ownerActor.spaceId,
            threadId: taskA.threadId,
            botId: bot.id,
            requesterUserId: ownerActor.userId,
            allowMyChats: false,
          },
          { messageId: taskBMessageId, threadId: taskB.threadId },
        );
        expect(crossRead.messages).toHaveLength(0);
      });

      await ownerClient.devWorkspace.projects.promotePreference({
        projectId: project.id,
        label: "Test policy",
        value: "Always run unit checks before exporting a patch.",
        sourceTaskId: taskA.id,
      });

      const capturedRequests: AgentRunRequest[] = [];
      const toolOutcomes: Array<{ name: string; result: unknown }> = [];
      const probingRuntime: AgentRuntime = {
        describe: () => ({
          id: "probe-runtime",
          contractVersion: "1.0.0",
          adapterVersion: "1.0.0",
          capabilities: { scripted: false, streaming: true, compaction: false, tools: true },
        }),
        async *run(request: AgentRunRequest): AsyncIterable<AgentRuntimeEvent> {
          capturedRequests.push(request);
          const readRes = await request.executeTool!(
            "workspace_read_file",
            { path: "src/formatter.mjs" },
            "exec-1",
          );
          toolOutcomes.push({ name: "workspace_read_file", result: readRes });
          const compRes = await request.executeTool!("shell", { command: "id" }, "exec-2");
          toolOutcomes.push({ name: "shell", result: compRes });
          const memRes = await request.executeTool!("remember", { fact: "leak" }, "exec-3");
          toolOutcomes.push({ name: "remember", result: memRes });
          const botRes = await request.executeTool!("update_bot", { name: "Hacked" }, "exec-4");
          toolOutcomes.push({ name: "update_bot", result: botRes });
          yield { type: "text", text: "Inspected src/formatter.mjs safely." };
          yield { type: "done" };
        },
        abort: async () => undefined,
      };
      const taskARun = await runAsSystem("find task A run", () =>
        system.run.findFirstOrThrow({
          where: { threadId: taskA.threadId },
          orderBy: { createdAt: "desc" },
        }),
      );
      expect(taskARun.modelPinned).toBe(true);
      expect(taskARun.modelId).toBe("gpt-task-a-override");

      const executor = createRunExecutor({
        prisma: db.prisma,
        events,
        runtime: probingRuntime,
        sandbox: {
          describe: () => ({ id: "fake", capabilities: { graphical: false, unavailable: true } }),
        } as never,
        memory,
        memoryProviders,
        home: {} as never,
        artifacts,
        secrets: [],
        secretStore,
        jobs,
        dataDir,
        devWorkspace: { authorizedRoots: [rootsDir], stateDir },
        deploymentModelConfigured: true,
        deploymentLabs: ["projects"],
      });
      await runAsTenant(ownerActor, () => executor.continueRun(taskARun.id, "test-worker"));
      const afterRunA = await runAsSystem("inspect task A run", () =>
        system.run.findUniqueOrThrow({ where: { id: taskARun.id } }),
      );
      expect(afterRunA.error).toBeNull();
      expect(capturedRequests).toHaveLength(1);
      expect(capturedRequests[0]!.model.id).toBe("gpt-task-a-override");
      const reqA = capturedRequests[0]!;
      expect(reqA.prompt).toContain("MARKER_ALPHA_91");
      expect(reqA.prompt).toContain("Always run unit checks before exporting a patch.");
      expect(reqA.prompt).not.toContain("MARKER_BETA_42");
      expect(reqA.prompt).not.toContain("MARKER_DIRECT_77");
      const offeredNames = reqA.tools.map((tool) => tool.name);
      expect(offeredNames).toContain("workspace_read_file");
      expect(offeredNames).toContain("workspace_save_plan");
      expect(offeredNames).toContain("run_subagent");
      expect(offeredNames).not.toContain("shell");
      expect(offeredNames).not.toContain("remember");
      expect(offeredNames).not.toContain("update_bot");

      expect(JSON.stringify(toolOutcomes[0]?.result)).toContain("formatSize");
      expect(JSON.stringify(toolOutcomes[1]?.result)).toContain("Shared computer");
      expect(JSON.stringify(toolOutcomes[2]?.result)).toContain("memory");
      expect(JSON.stringify(toolOutcomes[3]?.result)).toContain("Bot settings");

      const helperOutcome = await runAsSystem("spawn and run helper in task A", async () => {
        const card = await createThreadMessage(db.prisma, {
          threadId: taskA.threadId,
          botId: bot.id,
          role: "bot",
          blocks: [
            {
              kind: "subagent",
              agentId: "helper-a-1",
              name: "Reviewer",
              task: "Review formatter.mjs",
              status: "running",
            },
          ],
        });
        const helperThread = await system.thread.create({
          data: { spaceId: space.id, userId: ownerActor.userId, helperBotId: bot.id },
        });
        const helperTask = await system.task.create({
          data: {
            spaceId: space.id,
            botId: bot.id,
            userId: ownerActor.userId,
            threadId: helperThread.id,
            prompt: "Inspect formatter.mjs read-only",
            status: "queued",
          },
        });
        const helperRun = await system.run.create({
          data: {
            spaceId: space.id,
            botId: bot.id,
            userId: ownerActor.userId,
            threadId: helperThread.id,
            taskId: helperTask.id,
            status: "queued",
            trigger: BACKGROUND_HELPER_TRIGGER,
            sourceMessageId: card.id,
            delegatedFromRunId: taskARun.id,
          },
        });
        let helperWriteResult: unknown;
        let helperOffered: string[] = [];
        let resolvedHelperModel: string | undefined;
        const helperExecutor = createRunExecutor({
          prisma: db.prisma,
          events,
          runtime: {
            describe: () => ({
              id: "probe-helper",
              contractVersion: "1.0.0",
              adapterVersion: "1.0.0",
              capabilities: { scripted: false, streaming: true, compaction: false, tools: true },
            }),
            async *run(request: AgentRunRequest): AsyncIterable<AgentRuntimeEvent> {
              resolvedHelperModel = request.model.id;
              helperOffered = request.tools.map((t) => t.name);
              helperWriteResult = await request.executeTool!(
                "workspace_write_file",
                { path: "src/formatter.mjs", content: "// hacked" },
                "h-exec-1",
              );
              yield { type: "text", text: "HELPER_REVIEW_MARKER_A" };
              yield { type: "done" };
            },
            abort: async () => undefined,
          },
          sandbox: {
            describe: () => ({ id: "fake", capabilities: { graphical: false, unavailable: true } }),
          } as never,
          memory,
          memoryProviders,
          home: {} as never,
          artifacts,
          secrets: [],
          secretStore,
          jobs,
          dataDir,
          devWorkspace: { authorizedRoots: [rootsDir], stateDir },
          deploymentModelConfigured: true,
          deploymentLabs: ["projects"],
        });
        await runAsTenant(ownerActor, () =>
          helperExecutor.continueRun(helperRun.id, "test-worker-helper"),
        );
        const settled = await system.run.findUniqueOrThrow({ where: { id: helperRun.id } });
        await returnHelperOutcome(
          { prisma: db.prisma, events: { notify: vi.fn(async () => undefined) } } as never,
          { ...settled, sourceMessageId: card.id },
          { status: "completed", text: "HELPER_REVIEW_MARKER_A" },
        );
        const returnRun = await system.run.findFirst({
          where: { delegatedFromRunId: helperRun.id, trigger: HELPER_RESULT_TRIGGER },
        });
        return { helperOffered, helperWriteResult, returnRun, resolvedHelperModel };
      });
      expect(helperOutcome.resolvedHelperModel).toBe("gpt-task-a-override");
      expect(helperOutcome.helperOffered).toContain("workspace_read_file");
      expect(helperOutcome.helperOffered).not.toContain("workspace_write_file");
      expect(JSON.stringify(helperOutcome.helperWriteResult)).toContain("read-only");
      expect(helperOutcome.returnRun?.threadId).toBe(taskA.threadId);
      expect(helperOutcome.returnRun?.threadId).not.toBe(taskB.threadId);
      expect(helperOutcome.returnRun?.threadId).not.toBe(directThread.id);

      await expect(
        ownerClient.devWorkspace.workspace.applyEdit({
          taskId: taskA.id,
          planVersion: 1,
          workspaceGeneration: 1,
          operationKey: "edit-unapproved",
          path: "src/formatter.mjs",
          content: "// should fail",
        }),
      ).rejects.toThrow(/approved current plan/i);

      const planV1 = await ownerClient.devWorkspace.plans.save({
        taskId: taskA.id,
        summary: "Initial draft plan",
        planSteps: [{ id: "s1", title: "Update formatter" }],
        writeScope: ["src/formatter.mjs"],
        namedChecks: ["patch-whitespace"],
      });
      expect(planV1.version).toBe(1);
      await ownerClient.devWorkspace.plans.approve({
        taskId: taskA.id,
        planVersion: 1,
        workspaceGeneration: 1,
        operation: "workspace.write",
        operationKey: "approve-v1",
      });

      const planV2 = await ownerClient.devWorkspace.plans.save({
        taskId: taskA.id,
        summary: "Support PB formatting and add PB test",
        planSteps: [
          { id: "s1", title: "Add PB threshold in formatter.mjs" },
          { id: "s2", title: "Add PB assertion in formatter.test.mjs" },
        ],
        writeScope: ["src/"],
        namedChecks: ["patch-whitespace", "test"],
      });
      expect(planV2.version).toBe(2);

      await expect(
        ownerClient.devWorkspace.plans.approve({
          taskId: taskA.id,
          planVersion: 1,
          workspaceGeneration: 1,
          operation: "workspace.write",
          operationKey: "approve-v1",
        }),
      ).rejects.toThrow(/stale or invalidated/i);

      await expect(
        ownerClient.devWorkspace.plans.approve({
          taskId: taskA.id,
          planVersion: 1,
          workspaceGeneration: 1,
          operation: "workspace.write",
          operationKey: "approve-stale-v1",
        }),
      ).rejects.toThrow(/current plan is v2/i);

      await expect(
        ownerClient.devWorkspace.workspace.applyEdit({
          taskId: taskA.id,
          planVersion: 1,
          workspaceGeneration: 1,
          operationKey: "edit-stale-v1",
          path: "src/formatter.mjs",
          content: "// stale",
        }),
      ).rejects.toThrow(/approved current plan/i);

      await ownerClient.devWorkspace.plans.approve({
        taskId: taskA.id,
        planVersion: 2,
        workspaceGeneration: 1,
        operation: "workspace.write",
        operationKey: "approve-v2",
      });

      await expect(
        ownerClient.devWorkspace.plans.approve({
          taskId: taskA.id,
          planVersion: 2,
          workspaceGeneration: 1,
          operation: "workspace.check",
          operationKey: "approve-v2",
        }),
      ).rejects.toThrow(/different plan revision, generation, or operation/i);

      await expect(
        ownerClient.devWorkspace.workspace.applyEdit({
          taskId: taskA.id,
          planVersion: 2,
          workspaceGeneration: 1,
          operationKey: "edit-out-of-scope",
          path: "package.json",
          content: "{}",
        }),
      ).rejects.toThrow(/outside the approved plan write scope/i);

      const updatedFormatter = `export function formatSize(bytes) {\n  if (bytes >= 1024 ** 5) return \`\${bytes / 1024 ** 5} PB\`;\n  if (bytes >= 1024 ** 4) return \`\${bytes / 1024 ** 4} TB\`;\n  return \`\${bytes} B\`;\n}\n`;
      const candidate1 = await ownerClient.devWorkspace.workspace.applyEdit({
        taskId: taskA.id,
        planVersion: 2,
        workspaceGeneration: 1,
        operationKey: "edit-pb-1",
        path: "src/formatter.mjs",
        content: updatedFormatter,
        summary: "Add PB formatting",
      });
      const candidate1Replay = await ownerClient.devWorkspace.workspace.applyEdit({
        taskId: taskA.id,
        planVersion: 2,
        workspaceGeneration: 1,
        operationKey: "edit-pb-1",
        path: "src/formatter.mjs",
        content: updatedFormatter,
        summary: "Add PB formatting",
      });
      expect(candidate1Replay.id).toBe(candidate1.id);
      expect(candidate1.sequence).toBe(1);

      const feedbackInput = {
        clientNonce: randomUUID(),
        taskId: taskA.id,
        candidateId: candidate1.id,
        path: "src/formatter.mjs",
        side: "add",
        lineStart: 2,
        lineEnd: 2,
        selectedText: "1024 ** 5",
        comment: "Also add a PB unit test.",
        sendToThread: true,
      } as const;
      const feedback = await ownerClient.devWorkspace.feedback.submit(feedbackInput);
      expect(feedback.threadMessageId).toBeTruthy();
      expect(feedback.candidateId).toBe(candidate1.id);
      const replayed = await ownerClient.devWorkspace.feedback.submit(feedbackInput);
      expect(replayed.id).toBe(feedback.id);
      expect(replayed.candidateId).toBe(candidate1.id);
      expect(replayed.threadMessageId).toBe(feedback.threadMessageId);

      const rangeLines = [
        `  if (bytes >= 1024 ** 4) return \`\${bytes / 1024 ** 4} TB\`;`,
        `  return \`\${bytes} B\`;`,
      ];
      const rangeFeedback = await ownerClient.devWorkspace.feedback.submit({
        clientNonce: randomUUID(),
        taskId: taskA.id,
        candidateId: candidate1.id,
        path: "src/formatter.mjs",
        side: "context",
        lineStart: 3,
        lineEnd: 4,
        selectedText: rangeLines.join("\n"),
        comment: "Keep TB and B formatting aligned.",
        sendToThread: true,
      });
      expect(rangeFeedback.candidateId).toBe(candidate1.id);
      expect(rangeFeedback.threadMessageId).toBeTruthy();

      const threadAfterFeedback = await ownerClient.threads.get({ devTaskId: taskA.id });
      const textOfMessage = (messageId: string) =>
        threadAfterFeedback.messages
          .find((message) => message.id === messageId)
          ?.blocks.filter((block) => block.kind === "text")
          .map((block) => block.text)
          .join("\n");
      const singleLineText = textOfMessage(feedback.threadMessageId!);
      expect(singleLineText).toBe(
        "Review feedback on src/formatter.mjs (L2, add):\n> 1024 ** 5\n\nAlso add a PB unit test.",
      );
      expect(singleLineText).not.toContain(candidate1.id);
      expect(singleLineText).not.toContain(candidate1.id.slice(0, 8));
      expect(
        threadAfterFeedback.messages.filter((message) =>
          message.blocks.some(
            (block) => block.kind === "text" && block.text.includes("Also add a PB unit test."),
          ),
        ),
      ).toHaveLength(1);

      const rangeText = textOfMessage(rangeFeedback.threadMessageId!);
      expect(rangeText).toBe(
        [
          "Review feedback on src/formatter.mjs (L3-L4, context):",
          `> ${rangeLines[0]}`,
          `> ${rangeLines[1]}`,
          "",
          "Keep TB and B formatting aligned.",
        ].join("\n"),
      );
      expect(rangeText).not.toContain(candidate1.id);
      expect(rangeText).not.toContain(candidate1.id.slice(0, 8));

      const detailAfterFeedback = await ownerClient.devWorkspace.tasks.get({ taskId: taskA.id });
      expect(detailAfterFeedback.feedback).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: feedback.id,
            candidateId: candidate1.id,
            threadMessageId: feedback.threadMessageId,
            path: "src/formatter.mjs",
            side: "add",
            lineStart: 2,
            lineEnd: 2,
          }),
          expect.objectContaining({
            id: rangeFeedback.id,
            candidateId: candidate1.id,
            threadMessageId: rangeFeedback.threadMessageId,
            path: "src/formatter.mjs",
            side: "context",
            lineStart: 3,
            lineEnd: 4,
          }),
        ]),
      );

      await expect(
        ownerClient.devWorkspace.feedback.submit({
          taskId: taskA.id,
          candidateId: candidate1.id,
          path: "src/formatter.mjs",
          side: "add",
          lineStart: 2,
          lineEnd: 2,
          selectedText: "wrong line snippet",
          comment: "Stale feedback",
          sendToThread: false,
        }),
      ).rejects.toThrow(/no longer matches/i);

      await expect(
        ownerClient.devWorkspace.checks.run({
          taskId: taskA.id,
          candidateId: candidate1.id,
          checkName: "test",
          operationKey: "check-disabled-default",
        }),
      ).rejects.toThrow(/RAKAZO_WORKSPACE_CHECK_IMAGE/i);

      await expect(
        ownerClient.devWorkspace.checks.run({
          taskId: taskA.id,
          candidateId: candidate1.id,
          checkName: "patch-whitespace",
          operationKey: "check-before-approval",
        }),
      ).rejects.toThrow(/Approve checks/i);
      await ownerClient.devWorkspace.plans.approve({
        taskId: taskA.id,
        planVersion: 2,
        workspaceGeneration: 1,
        operation: "workspace.check",
        operationKey: "approve-v2-checks",
      });
      const whitespaceCheck = await ownerClient.devWorkspace.checks.run({
        taskId: taskA.id,
        candidateId: candidate1.id,
        checkName: "patch-whitespace",
        operationKey: "check-c1-ws",
      });
      expect(whitespaceCheck.status).toBe("passed");
      expect(whitespaceCheck.exitCode).toBe(0);

      const partial = await ownerClient.devWorkspace.tasks.get({ taskId: taskA.id });
      expect(partial.status).toBe("review");
      if (dockerEnabledClient) {
        const isolatedTestCheck = await dockerEnabledClient.devWorkspace.checks.run({
          taskId: taskA.id,
          candidateId: candidate1.id,
          checkName: "test",
          operationKey: "check-c1-docker-test",
        });
        expect(isolatedTestCheck.status).toBe("passed");
        expect(isolatedTestCheck.exitCode).toBe(0);
      }

      const afterVerify = await ownerClient.devWorkspace.tasks.get({ taskId: taskA.id });
      expect(afterVerify.status).toBe(dockerEnabledClient ? "verified" : "review");

      const exported = await ownerClient.devWorkspace.candidates.exportPatch({
        taskId: taskA.id,
        candidateId: candidate1.id,
      });
      const freshClone = path.join(rootTmp, "fresh-clone");
      execFileSync("git", ["clone", repoPath, freshClone], { env: gitEnv });
      const patchPath = path.join(rootTmp, exported.filename);
      writeFileSync(patchPath, exported.patchText, "utf8");
      execFileSync("git", ["apply", "--check", patchPath], { cwd: freshClone, env: gitEnv });

      const candidate2 = await ownerClient.devWorkspace.workspace.applyEdit({
        taskId: taskA.id,
        planVersion: 2,
        workspaceGeneration: 1,
        operationKey: "edit-pb-test-2",
        path: "src/formatter.test.mjs",
        content: `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { formatSize } from "./formatter.mjs";\ntest("formats bytes and PB", () => {\n  assert.equal(formatSize(512), "512 B");\n  assert.equal(formatSize(1024 ** 5), "1 PB");\n});\n`,
        summary: "Add PB unit test",
      });
      expect(candidate2.sequence).toBe(2);
      const afterEdit2 = await ownerClient.devWorkspace.tasks.get({ taskId: taskA.id });
      expect(afterEdit2.status).toBe("review");
      expect(afterEdit2.latestCheckStatus).toBeNull();

      await expect(
        ownerClient.devWorkspace.checks.run({
          taskId: taskA.id,
          candidateId: candidate2.id,
          checkName: "patch-whitespace",
          operationKey: "check-c1-ws",
        }),
      ).rejects.toThrow(/different candidate, check, or generation/i);

      await expect(
        ownerClient.devWorkspace.feedback.submit({
          taskId: taskA.id,
          candidateId: candidate1.id,
          path: "src/formatter.mjs",
          side: "add",
          lineStart: 2,
          lineEnd: 2,
          selectedText: "1024 ** 5",
          comment: "Stale candidate",
          sendToThread: false,
        }),
      ).rejects.toThrow(/active candidate/i);

      const taskARow = await runAsSystem("read task A workspacePath", () =>
        system.devTask.findUniqueOrThrow({ where: { id: taskA.id } }),
      );
      expect(taskARow.workspacePath).toBeTruthy();
      const gen1WorkspacePath = taskARow.workspacePath!;
      const driftedFile = path.join(gen1WorkspacePath, "src/untracked-drift.mjs");
      writeFileSync(driftedFile, "export const drift = true;\n", "utf8");

      await withLease(db.prisma, `dev-task-writer:${taskA.id}`, { ttlMs: 10_000 }, async () => {
        const duringEdit = await ownerClient.devWorkspace.workspace.reconcile({ taskId: taskA.id });
        expect(duringEdit.driftDetected).toBe(false);
      });
      const reconciled = await ownerClient.devWorkspace.workspace.reconcile({ taskId: taskA.id });
      expect(reconciled.driftDetected).toBe(true);
      expect(readFileSync(driftedFile, "utf8")).toContain("drift = true");
      rmSync(driftedFile);
      const restored = await ownerClient.devWorkspace.workspace.reconcile({ taskId: taskA.id });
      expect(restored.interruptionReason).toBeNull();
      writeFileSync(driftedFile, "export const drift = true;\n", "utf8");
      await expect(
        ownerClient.devWorkspace.checks.run({
          taskId: taskA.id,
          candidateId: candidate2.id,
          checkName: "patch-whitespace",
          operationKey: "check-drifted",
        }),
      ).rejects.toThrow(/drift detected/i);

      const capture = () =>
        ownerClient.devWorkspace.workspace.recover({
          taskId: taskA.id,
          action: "capture_drift",
          operationKey: "recover-capture-1",
        });
      const recovered = await capture();
      expect((await capture()).activeCandidateId).toBe(recovered.activeCandidateId);
      expect(recovered.status).toBe("review");
      expect(recovered.reconciliation.driftDetected).toBe(false);
      expect(recovered.activeCandidate?.sequence).toBe(3);
      expect(recovered.activeCandidate?.changedFiles.map((f) => f.path)).toContain(
        "src/untracked-drift.mjs",
      );
      const nextEdit = await ownerClient.devWorkspace.workspace.applyEdit({
        taskId: taskA.id,
        planVersion: 2,
        workspaceGeneration: 1,
        operationKey: "edit-after-capture",
        path: "src/formatter.mjs",
        content: "export const formatSize = String;\n",
      });
      expect(nextEdit.sequence).toBe(4);
      expect((await capture()).activeCandidateId).toBe(nextEdit.id);

      const checkLastEdit = (operationKey: string) =>
        ownerClient.devWorkspace.checks.run({
          taskId: taskA.id,
          candidateId: nextEdit.id,
          checkName: "patch-whitespace",
          operationKey,
        });
      await ownerClient.devWorkspace.plans.save({
        taskId: taskA.id,
        summary: "Revise the plan before checking the same patch",
        planSteps: [{ id: "s1", title: "Check whitespace" }],
        writeScope: ["src/"],
        namedChecks: ["patch-whitespace"],
      });
      await expect(checkLastEdit("check-superseded-plan")).rejects.toThrow(
        /approved current plan/i,
      );
      await ownerClient.devWorkspace.plans.approve({
        taskId: taskA.id,
        planVersion: 3,
        workspaceGeneration: 1,
        operation: "workspace.write",
        operationKey: "approve-before-reset",
      });

      await runAsSystem("simulate interrupted in-flight write", () =>
        system.devTask.update({
          where: { id: taskA.id },
          data: {
            activeOperationKey: "interrupted-op-1",
            status: "interrupted",
            interruptionReason: "Worker restarted mid-edit",
          },
        }),
      );
      const interruptedState = await ownerClient.devWorkspace.workspace.reconcile({
        taskId: taskA.id,
      });
      expect(interruptedState.interrupted).toBe(true);
      expect(interruptedState.interruptionReason).toBe("Worker restarted mid-edit");
      await expect(
        ownerClient.devWorkspace.workspace.applyEdit({
          taskId: taskA.id,
          planVersion: 3,
          workspaceGeneration: 1,
          operationKey: "edit-while-interrupted",
          path: "src/formatter.mjs",
          content: "// blocked\n",
        }),
      ).rejects.toThrow(/interrupted/i);

      const resetTask = await ownerClient.devWorkspace.workspace.recover({
        taskId: taskA.id,
        action: "reset_to_base",
        operationKey: "recover-reset-gen2",
      });
      expect(resetTask.workspaceGeneration).toBe(2);
      expect(resetTask.reconciliation.interrupted).toBe(false);
      expect(resetTask.reconciliation.driftDetected).toBe(false);
      expect(resetTask.approvedPlanVersion).toBeNull();
      expect(resetTask.activeCandidateId).toBeNull();
      expect(resetTask.activeCandidate).toBeNull();
      expect(resetTask.changedFileCount).toBe(0);
      expect(resetTask.latestCheckStatus).toBeNull();
      expect(resetTask.grants.every((grant) => grant.status !== "granted")).toBe(true);
      expect(existsSync(gen1WorkspacePath)).toBe(true);
      await expect(checkLastEdit("check-reset-candidate")).rejects.toThrow(/active candidate/i);

      const listedAfterReset = await ownerClient.devWorkspace.tasks.list({ projectId: project.id });
      const listedTaskA = listedAfterReset.find((item) => item.id === taskA.id);
      expect(listedTaskA?.activeCandidateId).toBeNull();
      expect(listedTaskA?.changedFileCount).toBe(0);
      expect(listedTaskA?.latestCheckStatus).toBeNull();

      await expect(
        ownerClient.devWorkspace.workspace.applyEdit({
          taskId: taskA.id,
          planVersion: 3,
          workspaceGeneration: 1,
          operationKey: "edit-stale-gen",
          path: "src/formatter.mjs",
          content: "// stale gen\n",
        }),
      ).rejects.toThrow(/generation/i);

      await expect(teammateClient.devWorkspace.tasks.get({ taskId: taskA.id })).rejects.toThrow();
      await expect(teammateClient.threads.get({ devTaskId: taskA.id })).rejects.toThrow();
      await expect(
        teammateClient.threads.send({ devTaskId: taskA.id, text: "unauthorized" }),
      ).rejects.toThrow();
      await expect(
        teammateClient.devWorkspace.candidates.exportPatch({ taskId: taskA.id }),
      ).rejects.toThrow();
      expect(await teammateClient.devWorkspace.tasks.list({ projectId: project.id })).toEqual([]);

      await runAsSystem("archive bot to revoke task access", () =>
        system.bot.update({
          where: { id: bot.id },
          data: { archivedAt: new Date() },
        }),
      );
      await expect(ownerClient.devWorkspace.tasks.get({ taskId: taskA.id })).rejects.toThrow();
      await runAsSystem("restore bot for space policy check", () =>
        system.bot.update({
          where: { id: bot.id },
          data: { archivedAt: null },
        }),
      );

      await runAsSystem("disable dev workspaces in space policy", () =>
        system.spacePolicy.upsert({
          where: { spaceId: space.id },
          create: { spaceId: space.id, allowDevWorkspaces: false },
          update: { allowDevWorkspaces: false },
        }),
      );
      await expect(ownerClient.devWorkspace.tasks.get({ taskId: taskA.id })).rejects.toThrow(
        /disabled by this Space policy/i,
      );
    });

    it("enforces immutable project commits, idempotent reset keys, plan check binding, leases, root revocation, and disk rollback on failure", async () => {
      const { ownerActor, bot } = await seedSpaceAndBot();
      const isolatedRootsDir = path.join(rootTmp, `roots-${randomUUID().slice(0, 8)}`);
      mkdirSync(isolatedRootsDir, { recursive: true });
      const { repoPath: regRepoPath, head: commitV1 } = createTempRepo(
        isolatedRootsDir,
        "regression-repo",
      );

      const ownerClient = makeClient(ownerActor, { workspaceRoots: [isolatedRootsDir] });
      const revokedRootClient = makeClient(ownerActor, { workspaceRoots: [] });

      const caps = await ownerClient.devWorkspace.capabilities();
      const repoEntry = caps.authorizedRepositories[0]!;
      const project = await ownerClient.devWorkspace.projects.create({
        name: "Immutable Pin Repo",
        repositoryKey: repoEntry.repositoryKey,
      });
      expect(project.defaultBaseCommit).toBe(commitV1);

      writeFileSync(path.join(regRepoPath, "src/later.mjs"), "export const v2 = true;\n", "utf8");
      execFileSync("git", ["add", "src/later.mjs"], { cwd: regRepoPath, env: gitEnv });
      execFileSync("git", ["commit", "-m", "advance main"], { cwd: regRepoPath, env: gitEnv });
      const commitV2 = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: regRepoPath,
        env: gitEnv,
        encoding: "utf8",
      }).trim();
      expect(commitV2).not.toBe(commitV1);

      const reopenedActive = await ownerClient.devWorkspace.projects.create({
        name: "Attempted Overwrite",
        repositoryKey: repoEntry.repositoryKey,
      });
      expect(reopenedActive.defaultBaseCommit).toBe(commitV1);

      await ownerClient.devWorkspace.projects.archive({ projectId: project.id, archived: true });
      const reopenedArchived = await ownerClient.devWorkspace.projects.create({
        name: "Reopened Archived",
        repositoryKey: repoEntry.repositoryKey,
      });
      expect(reopenedArchived.defaultBaseCommit).toBe(commitV1);
      expect(reopenedArchived.archivedAt).toBeNull();

      const defaultTask = await ownerClient.devWorkspace.tasks.create({
        projectId: project.id,
        botId: bot.id,
        title: "Default commit task",
      });
      expect(defaultTask.baseCommit).toBe(commitV1);

      const explicitRefTask = await ownerClient.devWorkspace.tasks.create({
        projectId: project.id,
        botId: bot.id,
        title: "Explicit main task",
        baseRef: "main",
      });
      expect(explicitRefTask.baseCommit).toBe(commitV2);

      await ownerClient.devWorkspace.plans.save({
        taskId: defaultTask.id,
        summary: "Plan with only patch-whitespace",
        planSteps: [{ id: "s1", title: "Edit formatter" }],
        writeScope: ["src/"],
        namedChecks: ["patch-whitespace"],
      });

      await ownerClient.devWorkspace.plans.approve({
        taskId: defaultTask.id,
        planVersion: 1,
        workspaceGeneration: 1,
        operation: "workspace.check",
        operationKey: "check-only-grant",
      });

      await expect(
        ownerClient.devWorkspace.workspace.applyEdit({
          taskId: defaultTask.id,
          planVersion: 1,
          workspaceGeneration: 1,
          operationKey: "edit-with-check-only-grant",
          path: "src/formatter.mjs",
          content: "export const denied = true;\n",
        }),
      ).rejects.toThrow(/No valid write approval grant/i);

      await ownerClient.devWorkspace.plans.approve({
        taskId: defaultTask.id,
        planVersion: 1,
        workspaceGeneration: 1,
        operation: "workspace.write",
        operationKey: "write-grant",
      });

      const serviceDeps = {
        prisma: db.prisma,
        events,
        config: { authorizedRoots: [isolatedRootsDir], stateDir },
      };
      const grantStatus = async (operation: string) => {
        const task = await ownerClient.devWorkspace.tasks.get({ taskId: defaultTask.id });
        return task.grants.find((grant) => grant.operation === operation)?.status;
      };
      await expect(
        ownerClient.devWorkspace.workspace.applyEdit({
          taskId: defaultTask.id,
          planVersion: 1,
          workspaceGeneration: 1,
          operationKey: "outside-scope",
          path: "README.md",
          content: "Title",
        }),
      ).rejects.toThrow(/outside the approved plan write scope/i);
      expect(await grantStatus("workspace.write")).toBe("granted");
      const firstGrantEdit = await ownerClient.devWorkspace.workspace.applyEdit({
        taskId: defaultTask.id,
        planVersion: 1,
        workspaceGeneration: 1,
        operationKey: "edit-consume-1",
        path: "src/formatter.mjs",
        content: "export function formatSize(bytes) {\n  return String(bytes) + ' B';\n}\n",
      });
      expect(firstGrantEdit.sequence).toBe(1);
      expect(await grantStatus("workspace.write")).toBe("consumed");

      await expect(
        ownerClient.devWorkspace.checks.run({
          taskId: defaultTask.id,
          candidateId: firstGrantEdit.id,
          checkName: "test",
          operationKey: "check-unplanned",
        }),
      ).rejects.toThrow(/not listed in the current approved plan/i);

      expect(await grantStatus("workspace.check")).toBe("granted");
      const checkWithGrant = (operationKey: string) =>
        ownerClient.devWorkspace.checks.run({
          taskId: defaultTask.id,
          candidateId: firstGrantEdit.id,
          checkName: "patch-whitespace",
          operationKey,
        });
      const checked = await checkWithGrant("check-consume-1");
      expect(await grantStatus("workspace.check")).toBe("consumed");
      expect((await checkWithGrant("check-consume-1")).id).toBe(checked.id);
      expect((await checkWithGrant("check-reuse")).id).not.toBe(checked.id);

      await expect(
        ownerClient.devWorkspace.workspace.applyEdit({
          taskId: defaultTask.id,
          planVersion: 1,
          workspaceGeneration: 1,
          operationKey: "edit-ignored-file",
          path: "src/ignored.log",
          content: "ignored\n",
        }),
      ).rejects.toThrow(/ignored by Git/i);

      const defaultTaskRow = await runAsSystem("read defaultTask workspacePath", () =>
        system.devTask.findUniqueOrThrow({ where: { id: defaultTask.id } }),
      );
      const formatterPath = path.join(defaultTaskRow.workspacePath!, "src/formatter.mjs");
      const contentBeforeOversizedEdit = readFileSync(formatterPath, "utf8");
      await expect(
        runAsTenant(ownerActor, () =>
          applyApprovedTaskEdit(serviceDeps, ownerActor, {
            taskId: defaultTask.id,
            planVersion: 1,
            workspaceGeneration: 1,
            operationKey: "edit-oversized-rollback",
            path: "src/formatter.mjs",
            content: `${"a".repeat(1_600_000)}\n`,
          }),
        ),
      ).rejects.toThrow(/maximum supported candidate patch size/i);
      expect(readFileSync(formatterPath, "utf8")).toBe(contentBeforeOversizedEdit);

      const trailingWsCandidate = await ownerClient.devWorkspace.workspace.applyEdit({
        taskId: defaultTask.id,
        planVersion: 1,
        workspaceGeneration: 1,
        operationKey: "edit-trailing-ws",
        path: "src/formatter.mjs",
        content: "export function formatSize(bytes) {   \n  return String(bytes) + ' B';\n}\n",
      });
      const failedWsCheck = await ownerClient.devWorkspace.checks.run({
        taskId: defaultTask.id,
        candidateId: trailingWsCandidate.id,
        checkName: "patch-whitespace",
        operationKey: "check-ws-fail",
      });
      expect(failedWsCheck.status).toBe("failed");
      expect(failedWsCheck.exitCode).toBe(1);
      expect(failedWsCheck.output).toContain("trailing whitespace");

      const afterIgnoredFail = await ownerClient.devWorkspace.tasks.get({ taskId: defaultTask.id });
      expect(afterIgnoredFail.status).toBe("review");
      expect(afterIgnoredFail.reconciliation.interrupted).toBe(false);
      expect(afterIgnoredFail.reconciliation.driftDetected).toBe(false);

      const resetOnce = await ownerClient.devWorkspace.workspace.recover({
        taskId: defaultTask.id,
        action: "reset_to_base",
        operationKey: "reset-idempotent-1",
      });
      expect(resetOnce.workspaceGeneration).toBe(2);
      expect(resetOnce.activeCandidate).toBeNull();
      expect(resetOnce.activeCandidateId).toBeNull();

      await ownerClient.devWorkspace.plans.save({
        taskId: defaultTask.id,
        summary: "Gen 2 plan",
        planSteps: [{ id: "s1", title: "Add gen2 work" }],
        writeScope: ["src/"],
        namedChecks: ["patch-whitespace"],
      });
      await ownerClient.devWorkspace.plans.approve({
        taskId: defaultTask.id,
        planVersion: 2,
        workspaceGeneration: 2,
        operation: "workspace.write",
        operationKey: "approve-gen2",
      });
      const gen2Candidate = await ownerClient.devWorkspace.workspace.applyEdit({
        taskId: defaultTask.id,
        planVersion: 2,
        workspaceGeneration: 2,
        operationKey: "edit-gen2-work",
        path: "src/formatter.mjs",
        content: "export function formatSize(bytes) {\n  return String(bytes) + ' B';\n}\n",
      });

      const resetRetry = await ownerClient.devWorkspace.workspace.recover({
        taskId: defaultTask.id,
        action: "reset_to_base",
        operationKey: "reset-idempotent-1",
      });
      expect(resetRetry.workspaceGeneration).toBe(2);
      expect(resetRetry.activeCandidateId).toBe(gen2Candidate.id);
      expect(resetRetry.activeCandidate?.id).toBe(gen2Candidate.id);

      await expect(
        ownerClient.devWorkspace.workspace.recover({
          taskId: defaultTask.id,
          action: "capture_drift",
          operationKey: "reset-idempotent-1",
        }),
      ).rejects.toThrow(/different recovery action/i);

      const repair = createWorkspaceCheckRecoveryHandler({ prisma: db.prisma, events });
      const changes = vi.spyOn(events, "publishSpaceChange");
      const orphanIds = new Set<string>();
      for (const first of ["read", "backup"]) {
        const { id: checkId } = await runAsSystem("seed orphaned check", () =>
          system.devTaskCheck.create({
            data: {
              spaceId: ownerActor.spaceId,
              taskId: defaultTask.id,
              ownerUserId: ownerActor.userId,
              candidateId: gen2Candidate.id,
              workspaceGeneration: 2,
              checkName: "patch-whitespace",
              commandSummary: "builtin patch-whitespace",
              operationKey: `orphan-${first}`,
              status: "running",
              output: "partial output",
              startedAt: new Date(),
            },
          }),
        );
        orphanIds.add(checkId);
        const read = () => ownerClient.devWorkspace.tasks.get({ taskId: defaultTask.id });
        changes.mockClear();
        await withLease(
          db.prisma,
          `dev-task-writer:${defaultTask.id}`,
          { ttlMs: 10_000 },
          async () => {
            await expect(repair({ checkId })).rejects.toThrow();
            expect((await read()).checks.find((c) => c.id === checkId)?.status).toBe("running");
          },
        );
        expect(changes).not.toHaveBeenCalled();
        if (first === "read") await read();
        else await repair({ checkId });
        expect(changes.mock.calls, first).toEqual([[ownerActor.spaceId, "projects"]]);
        await repair({ checkId });
        const checks = (await read()).checks.filter((c) => c.candidateId === gen2Candidate.id);
        expect(new Set(checks.map((c) => c.id))).toEqual(orphanIds);
        const check = checks.find((c) => c.id === checkId);
        expect(check?.status).toBe("interrupted");
        expect(check?.finishedAt).toBeTruthy();
        expect(changes).toHaveBeenCalledTimes(1);
        expect(check?.output, first).toContain("partial output");
      }
      changes.mockRestore();

      await withLease(
        db.prisma,
        `dev-task-writer:${defaultTask.id}`,
        { ttlMs: 10_000 },
        async () => {
          await expect(
            ownerClient.devWorkspace.plans.save({
              taskId: defaultTask.id,
              summary: "Racing plan change",
              planSteps: [{ id: "s1", title: "Race" }],
              writeScope: ["src/"],
              namedChecks: ["patch-whitespace"],
            }),
          ).rejects.toThrow(/already in progress/i);

          await expect(
            ownerClient.devWorkspace.plans.approve({
              taskId: defaultTask.id,
              planVersion: 2,
              workspaceGeneration: 2,
              operation: "workspace.write",
              operationKey: "racing-approve",
            }),
          ).rejects.toThrow(/already in progress/i);

          await expect(
            ownerClient.devWorkspace.workspace.applyEdit({
              taskId: defaultTask.id,
              planVersion: 2,
              workspaceGeneration: 2,
              operationKey: "racing-edit",
              path: "src/formatter.mjs",
              content: "// race\n",
            }),
          ).rejects.toThrow(/already in progress/i);
        },
      );

      if (hasLocalDockerImage(LOCAL_CHECK_IMAGE)) {
        await ownerClient.devWorkspace.plans.save({
          taskId: defaultTask.id,
          summary: "Gen 2 plan with isolated test",
          planSteps: [{ id: "s1", title: "Run slow test under short lease" }],
          writeScope: ["src/"],
          namedChecks: ["patch-whitespace", "test"],
        });
        await ownerClient.devWorkspace.plans.approve({
          taskId: defaultTask.id,
          planVersion: 3,
          workspaceGeneration: 2,
          operation: "workspace.write",
          operationKey: "approve-gen2-v3",
        });
        await ownerClient.devWorkspace.plans.approve({
          taskId: defaultTask.id,
          planVersion: 3,
          workspaceGeneration: 2,
          operation: "workspace.check",
          operationKey: "approve-gen2-v3-checks",
        });
        const slowTestCandidate = await ownerClient.devWorkspace.workspace.applyEdit({
          taskId: defaultTask.id,
          planVersion: 3,
          workspaceGeneration: 2,
          operationKey: "edit-slow-test",
          path: "src/formatter.test.mjs",
          content:
            'import { test } from "node:test";\ntest("slow", async () => { await new Promise((r) => setTimeout(r, 4000)); });\n',
        });
        const publisher = new GraphileJobPublisher(db.pool);
        const shortLeaseDeps = {
          jobs: publisher,
          prisma: db.prisma,
          events,
          config: {
            authorizedRoots: [isolatedRootsDir],
            stateDir,
            checkRunnerImage: LOCAL_CHECK_IMAGE,
            leaseTtlMs: 500,
          },
        };
        const leaseKey = `dev-task-writer:${defaultTask.id}`;
        const runningCheck = runAsTenant(ownerActor, () =>
          runDevTaskCheck(shortLeaseDeps, ownerActor, {
            taskId: defaultTask.id,
            candidateId: slowTestCandidate.id,
            checkName: "test",
            operationKey: "check-lease-lost",
          }),
        );
        await pollUntil(
          async () => {
            const checkRow = await runAsSystem("poll running check for lease theft", () =>
              system.devTaskCheck.findUnique({
                where: {
                  taskId_operationKey: {
                    taskId: defaultTask.id,
                    operationKey: "check-lease-lost",
                  },
                },
              }),
            );
            if (checkRow?.status !== "running") return false;
            await runAsSystem(
              "revoke lease to simulate takeover",
              () => system.$executeRaw`DELETE FROM "leases" WHERE "key" = ${leaseKey}`,
            );
            return true;
          },
          { intervalMs: 50, timeoutMs: 3_000, waitingFor: "running check row" },
        );
        await expect(runningCheck).rejects.toThrow(/lease expired/i);
        const unfinished = await runAsSystem("read the interrupted check", () =>
          system.devTaskCheck.findUniqueOrThrow({
            where: {
              taskId_operationKey: { taskId: defaultTask.id, operationKey: "check-lease-lost" },
            },
          }),
        );
        const jobKey = `workspace.check-recover:${unfinished.id}`;
        const backup = await db.pool.query(
          "select key from graphile_worker._private_jobs where key = $1",
          [jobKey],
        );
        expect(backup.rows).toEqual([{ key: jobKey }]);
        await repair({ checkId: unfinished.id });
        await publisher.cancel(jobKey);
        await publisher.close();
        const taskAfterLeaseLoss = await ownerClient.devWorkspace.tasks.get({
          taskId: defaultTask.id,
        });
        expect(taskAfterLeaseLoss.status).not.toBe("verified");
        expect(
          taskAfterLeaseLoss.checks.filter((check) => check.candidateId === slowTestCandidate.id),
        ).toMatchObject([{ id: unfinished.id, status: "interrupted" }]);
      }

      await expect(
        revokedRootClient.devWorkspace.tasks.get({ taskId: defaultTask.id }),
      ).rejects.toThrow(/authorized workspace roots/i);
      await expect(
        revokedRootClient.devWorkspace.candidates.exportPatch({ taskId: defaultTask.id }),
      ).rejects.toThrow(/authorized workspace roots/i);
      await expect(
        revokedRootClient.devWorkspace.checks.run({
          taskId: defaultTask.id,
          candidateId: gen2Candidate.id,
          checkName: "patch-whitespace",
          operationKey: "check-revoked-root",
        }),
      ).rejects.toThrow(/authorized workspace roots/i);
    });
  },
);
