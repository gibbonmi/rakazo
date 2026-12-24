import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRouterClient } from "@orpc/server";
import type { AgentRunRequest, AgentRuntime, AgentRuntimeEvent } from "@rakazo/adapter-kit";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import {
  acceptDevTaskCandidate,
  applyApprovedTaskEdit,
  assertAuthorizedDevTask,
  CodexCatalogCache,
  createArtifactStore,
  createRunExecutor,
  createWorkspaceCheckRecoveryHandler,
  GraphileJobPublisher,
  InMemoryJobQueue,
  PiAgentRuntime,
  readThreadTurns,
  resolveDeploymentModel,
  returnHelperOutcome,
  runDevTaskCheck,
  SpaceMemoryProviderResolver,
  saveDevPlanRevision,
  undoDevTaskAccept,
} from "@rakazo/adapters";
import type {
  Actor,
  DevCandidateFile,
  DevRecoveryAction,
  DevTaskDetail,
  DevTaskPhase,
} from "@rakazo/contracts";
import { RunStatus } from "@rakazo/contracts";
import {
  BACKGROUND_HELPER_TRIGGER,
  HELPER_RESULT_TRIGGER,
  isRunWaitingOnUser,
  isRunWorking,
  isTerminal,
  pollUntil,
} from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import {
  asSystem,
  createDb,
  createThreadEvents,
  createThreadMessage,
  heldLeases,
  readHistory,
  runAsSystem,
  runAsTenant,
  searchHistory,
  withLease,
} from "@rakazo/db";
import { createLogger, createTestSink, getLogger, installLogger } from "@rakazo/logging";
import { MarkdownMemoryStore } from "@rakazo/memory";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { AdminContext } from "../cli/admin/admin-command.js";
import { parseAdminArgs } from "../cli/admin/commands.js";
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
      load: async (ciphertext: string) => {
        if (ciphertext === "unreadable") throw new Error("Unreadable secret");
        if (ciphertext === "outage") throw new SecretStoreUnavailableError();
        if (ciphertext === "hanging") await new Promise(() => undefined);
        return ciphertext.startsWith("{") ? ciphertext : "test-offline-openai-key";
      },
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

    type ModelServer = Pick<
      Parameters<typeof createRunExecutor>[0],
      "billingEnabled" | "codexCatalog"
    > & {
      withDeployment?: boolean;
    };

    function modelExecutor(
      { withDeployment = true, ...server }: ModelServer,
      onRequest: (request: AgentRunRequest) => void = () => undefined,
    ) {
      return createRunExecutor({
        prisma: db.prisma,
        events,
        runtime: {
          describe: () => ({
            id: "model-probe",
            contractVersion: "1.0.0",
            adapterVersion: "1.0.0",
            capabilities: { scripted: false, streaming: true, compaction: false, tools: true },
          }),
          async *run(request: AgentRunRequest): AsyncIterable<AgentRuntimeEvent> {
            onRequest(request);
            yield { type: "text", text: "Done." };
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
        deploymentModelConfigured: withDeployment,
        deploymentModelKey: withDeployment ? "test-offline-deployment-key" : undefined,
        deploymentLabs: ["projects"],
        ...server,
      });
    }

    function makeClient(
      actor: Actor,
      overrides: {
        workspaceRoots?: string[];
        workspaceCheckImage?: string;
        prisma?: unknown;
        modelServer?: ModelServer;
      } = {},
    ) {
      const deps = {
        prisma: overrides.prisma ?? db.prisma,
        nextRunModels: modelExecutor(overrides.modelServer ?? {}).nextRunModels,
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

    it("refuses a model or effort a task cannot run, and keeps a saved one that stops being offered", async () => {
      const { ownerActor, bot } = await seedSpaceAndBot();
      const botChoice = {
        modelProvider: "openai",
        modelId: "gpt-5.4",
        thinkingLevel: "max" as const,
      };
      await system.bot.update({ where: { id: bot.id }, data: botChoice });
      const client = makeClient(ownerActor);
      const { tasks } = client.devWorkspace;
      const [repo] = (await client.devWorkspace.capabilities()).authorizedRepositories;
      const project = await client.devWorkspace.projects.create({
        name: "Model example",
        repositoryKey: repo!.repositoryKey,
      });
      const start = { projectId: project.id, botId: bot.id, title: "Pick a model" };
      const refusal = { code: "BAD_REQUEST" };

      const unoffered = { modelProvider: "openai", modelId: "gpt-not-offered" };
      const unconnected = { modelProvider: "anthropic", modelId: "claude-opus-4-8" };
      const unsupportedEffort = {
        modelProvider: "openai",
        modelId: "gpt-5.1",
        thinkingLevel: "xhigh" as const,
      };
      for (const choice of [unoffered, unconnected, unsupportedEffort]) {
        await expect(tasks.create({ ...start, ...choice })).rejects.toMatchObject(refusal);
      }
      expect(await tasks.list({ projectId: project.id })).toEqual([]);
      expect(await tasks.create({ ...start, ...botChoice })).toMatchObject(botChoice);

      const offered = {
        modelProvider: "openai",
        modelId: "gpt-5.4",
        thinkingLevel: "xhigh" as const,
      };
      const request = { ...start, ...offered, clientNonce: randomUUID() };
      const task = await tasks.create(request);
      expect(task).toMatchObject(offered);
      const onlyUnsupportedEffort = { thinkingLevel: "minimal" as const };
      for (const choice of [unoffered, unconnected, unsupportedEffort, onlyUnsupportedEffort]) {
        await expect(tasks.update({ taskId: task.id, ...choice })).rejects.toMatchObject(refusal);
      }
      expect(await tasks.get({ taskId: task.id })).toMatchObject(offered);
      const withoutEffort = { modelProvider: "openai", modelId: "gpt-5.1" };
      expect(await tasks.update({ taskId: task.id, ...withoutEffort })).toMatchObject({
        ...withoutEffort,
        thinkingLevel: null,
      });
      await tasks.update({ taskId: task.id, ...offered });

      await system.userModelCredential.deleteMany({ where: { userId: ownerActor.userId } });
      const saved = {
        ...offered,
        effectiveModel: { provider: null, modelId: null, source: "none" },
      };
      expect(await tasks.get({ taskId: task.id })).toMatchObject(saved);
      expect(await tasks.create(request)).toMatchObject({ ...saved, id: task.id });
      expect(await tasks.update({ taskId: task.id, title: "Renamed", ...offered })).toMatchObject({
        ...saved,
        title: "Renamed",
      });
      await expect(
        tasks.update({ taskId: task.id, ...offered, modelId: "gpt-5.5" }),
      ).rejects.toMatchObject(refusal);
      const followsBot = { modelProvider: null, modelId: null, thinkingLevel: null };
      expect(await tasks.update({ taskId: task.id, ...followsBot })).toMatchObject(followsBot);

      const reconnected = await system.secret.create({
        data: { userId: ownerActor.userId, kind: "model", ciphertext: "fixture" },
      });
      await system.userModelCredential.create({
        data: {
          userId: ownerActor.userId,
          provider: "openai",
          label: "OpenAI Test",
          secretId: reconnected.id,
        },
      });
      const locked = { modelProvider: "openai", modelId: "gpt-5.1" };
      await system.spacePolicy.update({ where: { spaceId: ownerActor.spaceId }, data: locked });
      expect(await tasks.create({ ...start, ...unconnected, thinkingLevel: "max" })).toMatchObject({
        effectiveModel: { modelId: "gpt-5.1", source: "space_policy" },
      });
      await expect(
        tasks.create({ ...start, ...locked, thinkingLevel: "xhigh" }),
      ).rejects.toMatchObject(refusal);
    });

    describe("the model a task reports", () => {
      const deploymentModel = resolveDeploymentModel({});
      const deployment = { provider: deploymentModel.provider, modelId: deploymentModel.model };
      const workspace = { provider: "openai", modelId: "gpt-5.1" };
      const own = { provider: "openai", modelId: "gpt-5.4" };
      const botModel = { provider: "anthropic", modelId: "claude-opus-4-8" };
      const main = { provider: "anthropic", modelId: "claude-sonnet-5" };
      type Model = typeof own;
      const columns = (model?: Model) => ({
        modelProvider: model?.provider ?? null,
        modelId: model?.modelId ?? null,
      });

      async function seedModels(modelServer: ModelServer = {}) {
        const ctx = await seedTaskList({ modelServer });
        const { ownerActor, bot } = ctx;
        const { userId, spaceId } = ownerActor;
        const connect = (provider: string, ciphertext = "fixture") =>
          runAsSystem("connect a model provider", async () => {
            const secret = await system.secret.create({
              data: { userId, kind: "model", ciphertext },
            });
            return system.userModelCredential.create({
              data: { userId, provider, label: provider, secretId: secret.id },
            });
          });
        const choose = (models: { workspace?: Model; bot?: Model; main?: Model[] }) =>
          runAsSystem("choose the models", async () => {
            await system.spacePolicy.update({
              where: { spaceId },
              data: columns(models.workspace),
            });
            await system.bot.update({
              where: { id: bot.id },
              data: { ...columns(models.bot), modelCredentialId: null },
            });
            await system.userModelRoleChoice.deleteMany({ where: { userId } });
            await system.userModelRoleChoice.createMany({
              data: (models.main ?? []).map((model, position) => ({
                userId,
                role: "main",
                position,
                ...model,
              })),
            });
          });
        const startTask = async (model?: Model) => {
          const id = await ctx.createTask("Report the model");
          await runAsSystem("choose the task's model", () =>
            system.devTask.update({ where: { id }, data: columns(model) }),
          );
          return id;
        };
        const reported = async (taskId: string) => {
          const { effectiveModel } = await ctx.client.devWorkspace.tasks.get({ taskId });
          return effectiveModel;
        };
        /** The model the task's next turn reaches the runtime with; null when it never does. */
        const ran = async (taskId: string) => {
          let model: Model | null = null;
          const executor = modelExecutor(modelServer, (request) => {
            model = { provider: request.model.provider, modelId: request.model.id };
          });
          await ctx.send(taskId, "Which model is this?");
          const { threadId } = await ctx.taskRow(taskId);
          const run = await runAsSystem("find the task's run", () =>
            system.run.findFirstOrThrow({ where: { threadId }, orderBy: { createdAt: "desc" } }),
          );
          await runAsTenant(ownerActor, () => executor.continueRun(run.id, "test-worker")).catch(
            (error: Error) => {
              if (error.message !== "Run setup failed; retrying") throw error;
            },
          );
          return model;
        };
        const reportedForNewTask = async () => {
          const { newTaskModels } = await ctx.client.devWorkspace.capabilities();
          const { botId: _botId, ...model } = newTaskModels!.find((row) => row.botId === bot.id)!;
          return model;
        };
        return { ...ctx, connect, choose, startTask, reported, reportedForNewTask, ran };
      }

      it.each([true, false])(
        "is the one its next turn runs, whoever chose it (deployment default: %s)",
        async (withDeployment) => {
          const { connect, choose, startTask, reported, reportedForNewTask, ran } =
            await seedModels({ withDeployment });
          await connect("anthropic");
          const either = [true, false];
          for (const locked of either)
            for (const taskChose of either)
              for (const botChose of either)
                for (const memberChose of either) {
                  await choose({
                    workspace: locked ? workspace : undefined,
                    bot: botChose ? botModel : undefined,
                    main: memberChose ? [main] : [],
                  });
                  const beforeTask = await reportedForNewTask();
                  const taskId = await startTask(taskChose ? own : undefined);
                  const expected = locked
                    ? { ...workspace, source: "space_policy" }
                    : taskChose
                      ? { ...own, source: "task_override" }
                      : botChose
                        ? { ...botModel, source: "bot_default" }
                        : memberChose
                          ? { ...main, source: "member_default" }
                          : withDeployment
                            ? { ...deployment, source: "deployment_default" }
                            : { provider: null, modelId: null, source: "none" };
                  const { source: _source, ...model } = expected;
                  const chosenBy = JSON.stringify({ locked, taskChose, botChose, memberChose });
                  expect(await reported(taskId), chosenBy).toEqual(expected);
                  if (!taskChose) expect(beforeTask, chosenBy).toEqual(expected);
                  expect(await ran(taskId), chosenBy).toEqual(model.provider ? model : null);
                }
        },
      );

      const signedOut = JSON.stringify({ kind: "oauth", reconnectRequired: true });
      const endpoint = JSON.stringify({
        kind: "openai_compatible",
        baseUrl: "https://models.example.com/v1",
        enabledModelIds: ["listed"],
      });
      const unlisted = { provider: "openai-compatible", modelId: "unlisted" };
      const unavailable = [
        { why: "needs a new sign-in", model: main, secret: signedOut },
        { why: "left the connection's enabled list", model: unlisted, secret: endpoint },
        { why: "is outside the server's allowed providers", model: main, allowed: "openai" },
        {
          why: "has a secret that cannot be read, which stops the run before its backups",
          model: main,
          secret: "unreadable",
          skipsBackups: true,
        },
      ];

      it.each(unavailable)(
        "is never the member's main model when it $why",
        async ({ model, secret, allowed, skipsBackups }) => {
          if (allowed) vi.stubEnv("RAKAZO_MODEL_PROVIDER_ALLOWLIST", allowed);
          const { connect, choose, startTask, reported, reportedForNewTask, ran } =
            await seedModels();
          await connect(model.provider, secret);
          for (const backups of [[], [own]]) {
            await choose({ main: [model, ...backups] });
            const beforeTask = await reportedForNewTask();
            const taskId = await startTask();
            const runs = skipsBackups ? null : (backups[0] ?? null);
            const expected = runs
              ? { ...runs, source: "member_default" }
              : { provider: null, modelId: null, source: "none" };
            expect(beforeTask).toEqual(expected);
            expect(await reported(taskId)).toEqual(expected);
            expect(await ran(taskId)).toEqual(runs);
          }
        },
      );

      it.each([
        {
          chosenBy: "the task, which keeps to its own model",
          choice: { main: [own] },
          task: main,
          expected: null,
        },
        {
          chosenBy: "the workspace, which locks its model",
          choice: { workspace: main, main: [own] },
          expected: null,
        },
        {
          chosenBy: "the bot, whose turns fall back to the member's main model",
          choice: { bot: main, main: [own] },
          expected: { ...own, source: "member_default" },
        },
      ])("follows the run when nothing connects the model chosen by $chosenBy", async (row) => {
        const { choose, startTask, reported, reportedForNewTask, ran } = await seedModels();
        await choose(row.choice);
        const expected = row.expected ?? { provider: null, modelId: null, source: "none" };
        const beforeTask = await reportedForNewTask();
        const taskId = await startTask(row.task);
        expect(await reported(taskId)).toEqual(expected);
        if (!row.task) expect(beforeTask).toEqual(expected);
        expect(await ran(taskId)).toEqual(row.expected && own);
      });

      it("reports an expired sign-in's model without refreshing the sign-in", async () => {
        const { connect, choose, reportedForNewTask } = await seedModels();
        const refresh = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
        const credential = { type: "oauth", access: "old", refresh: "old", expires: 0 };
        const saved = await connect("anthropic", JSON.stringify({ kind: "oauth", credential }));
        await choose({ main: [main] });
        expect(await reportedForNewTask()).toEqual({ ...main, source: "member_default" });
        expect(refresh).not.toHaveBeenCalled();
        const { ciphertext } = await runAsSystem("read the sign-in", () =>
          system.secret.findUniqueOrThrow({ where: { id: saved.secretId } }),
        );
        expect(JSON.parse(ciphertext)).toEqual({ kind: "oauth", credential });
      });

      it("leaves a workspace without a credit account as it is, and says its credits run nothing", async () => {
        const { space, choose, startTask, reported, reportedForNewTask, ran } = await seedModels({
          billingEnabled: true,
        });
        const { organizationId } = space;
        await runAsSystem("subscribe the workspace", () =>
          system.billingAccount.create({
            data: { organizationId, customerId: `customer-${organizationId}`, status: "active" },
          }),
        );
        const accounts = () =>
          runAsSystem("count credit accounts", () =>
            system.modelCreditAccount.count({ where: { organizationId } }),
          );
        await choose({});
        const none = { provider: null, modelId: null, source: "none" };
        expect(await reportedForNewTask()).toEqual(none);
        const taskId = await startTask();
        expect(await reported(taskId)).toEqual(none);
        expect(await accounts()).toBe(0);
        expect(await ran(taskId)).toBeNull();
        expect(await accounts()).toBe(1);
      });

      const signedIn = JSON.stringify({
        kind: "oauth",
        credential: {
          type: "oauth",
          access: "fixture-access",
          refresh: "fixture-refresh",
          expires: Date.now() + 3_600_000,
          accountId: "fixture-account",
        },
      });
      const undecided = (model: Model) => ({
        provider: null,
        modelId: null,
        source: "none",
        unconfirmed: { ...model, source: "member_default" },
      });

      it.each([
        {
          place: "main model",
          model: { provider: "openai-codex", modelId: "gpt-5.3-codex-spark" },
          choices: (model: Model) => [model, own],
        },
        {
          place: "backup",
          model: { provider: "openai-codex", modelId: "gpt-fixture-live-only" },
          choices: (model: Model) => [main, model, own],
        },
      ])(
        "names a $place as unconfirmed while the account's catalog has not answered",
        async ({ model, choices }) => {
          const catalog = deferred<void>();
          const codexCatalog = new CodexCatalogCache({
            enabled: true,
            fetch: async () => {
              await catalog.promise;
              return Response.json({
                models: [{ slug: model.modelId, visibility: "list", supported_in_api: true }],
              });
            },
          });
          const { connect, choose, startTask, reported, reportedForNewTask, ran } =
            await seedModels({ codexCatalog });
          await connect(model.provider, signedIn);
          await connect(main.provider, signedOut);
          await choose({ main: choices(model) });
          const taskId = await startTask();
          expect(await reportedForNewTask()).toEqual(undecided(model));
          expect(await reported(taskId)).toEqual(undecided(model));
          catalog.resolve();
          expect(await ran(taskId)).toEqual(model);
          expect(await reported(taskId)).toEqual({ ...model, source: "member_default" });
        },
      );

      it.each(["outage", "hanging"])(
        "names a model as unconfirmed when its secret is out of reach: %s",
        async (secret) => {
          const { connect, choose, reportedForNewTask } = await seedModels();
          await connect(main.provider, secret);
          await choose({ main: [main, own] });
          expect(await reportedForNewTask()).toEqual(undecided(main));
        },
      );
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

    it("names accepted across list and detail through accept, branch changes, undo and follow-up work", async () => {
      const { repoPath } = createTempRepo(rootTmp, "accept-phase");
      const {
        client,
        createTask,
        phases,
        expectPhase,
        savePlan,
        approve,
        edit,
        check,
        send,
        settleRun,
      } = await seedTaskList({ workspaceRoots: [repoPath] });
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: repoPath, env: gitEnv, encoding: "utf8" }).trim();
      const task = await createTask("Accept phase flow");
      await savePlan(task);
      await approve(task, "workspace.write");
      await approve(task, "workspace.check");
      const candidate = await edit(task, 1, cleanEdit);
      await check(task, candidate.id);
      await expectPhase(task, "verified");

      const signalled: unknown[] = [];
      const changes = vi
        .spyOn(events, "publishSpaceChange")
        .mockImplementation(async (_spaceId, kind) => {
          signalled.push([kind, await phases(task)]);
        });
      const accepted = await client.devWorkspace.candidates.accept({
        taskId: task,
        candidateId: candidate.id,
        operationKey: `accept:${randomUUID()}`,
      });
      changes.mockRestore();
      expect(accepted.phase).toBe("accepted");
      expect(signalled).toEqual([["projects", { list: "accepted", detail: "accepted" }]]);
      await expectPhase(task, "accepted");

      const branch = accepted.acceptedRef!;
      const head = git("rev-parse", "HEAD");
      git("update-ref", branch, head);
      expect((await client.devWorkspace.tasks.get({ taskId: task })).activeCandidate).toMatchObject(
        { acceptedRef: branch, acceptedRefState: "moved" },
      );
      await expectPhase(task, "accepted");

      git("update-ref", "-d", branch);
      expect((await client.devWorkspace.tasks.get({ taskId: task })).activeCandidate).toMatchObject(
        { acceptedRef: branch, acceptedRefState: "gone" },
      );
      await expectPhase(task, "accepted");

      const restored = await client.devWorkspace.candidates.accept({
        taskId: task,
        candidateId: candidate.id,
        operationKey: `reaccept:${randomUUID()}`,
      });
      expect(restored.activeCandidate?.acceptedRefState).toBe("present");
      await expectPhase(task, "accepted");

      const undoSignalled: unknown[] = [];
      const undoChanges = vi
        .spyOn(events, "publishSpaceChange")
        .mockImplementation(async (_spaceId, kind) => {
          undoSignalled.push([kind, await phases(task)]);
        });
      const undone = await client.devWorkspace.candidates.undoAccept({
        taskId: task,
        candidateId: candidate.id,
        operationKey: `undo:${randomUUID()}`,
      });
      undoChanges.mockRestore();
      expect(undone.undone).toBe("deleted");
      expect(undoSignalled).toEqual([["projects", { list: "verified", detail: "verified" }]]);
      await expectPhase(task, "verified");

      const failing = await edit(task, 1, 'export const formatSize = (n) => n + " B";   \n');
      await check(task, failing.id);
      await expectPhase(task, "check_failed");
      await client.devWorkspace.candidates.accept({
        taskId: task,
        candidateId: failing.id,
        operationKey: `accept-failed-check:${randomUUID()}`,
      });
      await expectPhase(task, "accepted");
      await client.devWorkspace.candidates.undoAccept({
        taskId: task,
        candidateId: failing.id,
        operationKey: `undo-failed-check:${randomUUID()}`,
      });
      await expectPhase(task, "check_failed");

      await send(task, "Try again");
      await settleRun(task, "failed");
      await expectPhase(task, "failed");
      await client.devWorkspace.candidates.accept({
        taskId: task,
        candidateId: failing.id,
        operationKey: `accept-over-failed-run:${randomUUID()}`,
      });
      await expectPhase(task, "accepted");

      await send(task, "Follow-up after accept");
      await settleRun(task, "failed");
      await expectPhase(task, "failed");
      await edit(task, 1, cleanEdit);
      await expectPhase(task, "changed");

      const finalCandidate = (await client.devWorkspace.tasks.get({ taskId: task }))
        .activeCandidate!;
      await client.devWorkspace.candidates.accept({
        taskId: task,
        candidateId: finalCandidate.id,
        operationKey: `accept-before-archive:${randomUUID()}`,
      });
      await expectPhase(task, "accepted");
      await client.devWorkspace.tasks.archive({ taskId: task, archived: true });
      await expectPhase(task, "archived");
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

    it("starts a plan over once, keeps it and its approval when a late page saves, and saves a repeated edit once", async () => {
      const { client, taskId } = await seedChangedTask();
      await client.devWorkspace.workspace.recover({
        taskId,
        action: "reset_to_base",
        operationKey: "reset",
      });
      const save = (seen: {
        expectedPlanVersion?: number;
        expectedPlanApproved?: boolean;
        clientNonce?: string;
      }) =>
        client.devWorkspace.plans.save({
          taskId,
          ...seen,
          summary: "Change the formatter",
          planSteps: [{ id: "s1", title: "Edit the formatter" }],
          writeScope: ["src/"],
          namedChecks: [],
        });
      const startOver = () => save({ expectedPlanVersion: 1 });
      expect(await startOver()).toMatchObject({ version: 2, workspaceGeneration: 2 });
      await client.devWorkspace.plans.approve({
        taskId,
        planVersion: 2,
        workspaceGeneration: 2,
        operation: "workspace.write",
        operationKey: "approve:v2:g2:write",
      });

      const planChanged = { code: "DEV_PLAN_CHANGED" };
      const draftSeen = { expectedPlanVersion: 2, expectedPlanApproved: false };
      await expect(save(draftSeen)).rejects.toMatchObject(planChanged);
      await expect(save({ ...draftSeen, expectedPlanVersion: 1 })).rejects.toThrow(
        "Review the current plan. Saving again replaces it and withdraws the approval.",
      );
      const nothingWithdrawn = {
        ...planChanged,
        message: expect.stringMatching(/Review the current plan\.$/),
      };
      await expect(startOver()).rejects.toMatchObject(nothingWithdrawn);

      const { plans } = await client.devWorkspace.tasks.get({ taskId });
      expect(plans.map((plan) => plan.version)).toEqual([2, 1]);
      const candidate = await client.devWorkspace.workspace.applyEdit({
        taskId,
        planVersion: 2,
        workspaceGeneration: 2,
        operationKey: "edit-after-late-start-over",
        path: "src/formatter.mjs",
        content: cleanEdit,
      });
      expect(candidate).toMatchObject({ planVersion: 2, workspaceGeneration: 2 });

      const edit = { expectedPlanVersion: 2, expectedPlanApproved: true, clientNonce: "edit" };
      const saved = await save(edit);
      expect(saved).toMatchObject({ version: 3, status: "draft" });
      expect(await save(edit)).toEqual(saved);
      expect(await save({})).toMatchObject({ version: 4 });
      const { clientNonce, expectedPlanApproved } = edit;
      const lateRepeat = save({ clientNonce, expectedPlanApproved });
      await expect(lateRepeat).rejects.toMatchObject(nothingWithdrawn);
    });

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

    it("checks an unchanged task after a Git display setting rewords its diff", async () => {
      const { repoPath } = createTempRepo(rootTmp, "display-setting");
      const image = hasLocalDockerImage(LOCAL_CHECK_IMAGE) ? LOCAL_CHECK_IMAGE : undefined;
      const { taskId, candidate, check, recordCheck, expectPhase } = await seedChangedTask({
        workspaceRoots: [repoPath],
        workspaceCheckImage: image,
      });
      execFileSync("git", ["config", "core.abbrev", "12"], { cwd: repoPath, env: gitEnv });
      if (image) {
        expect((await check(taskId, candidate.id, "test")).status).toBe("passed");
      } else {
        await recordCheck(taskId, candidate.id, "test", "passed");
      }
      expect((await check(taskId, candidate.id)).status).toBe("passed");
      await expectPhase(taskId, "verified");
    });

    it("finds a new file mode during and before a check, with or without a recorded tree ID", async () => {
      for (const savedByOlderRelease of [false, true]) {
        const { taskId, candidate, check, taskRow } = await seedChangedTask();
        if (savedByOlderRelease) {
          await runAsSystem("drop the tree ID, which older releases did not record", () =>
            system.devTaskCandidate.update({ where: { id: candidate.id }, data: { treeId: null } }),
          );
        }
        const changedFile = path.join((await taskRow(taskId)).workspacePath!, "src/formatter.mjs");
        const changes = vi
          .spyOn(events, "publishSpaceChange")
          .mockImplementationOnce(async () => chmodSync(changedFile, 0o755));
        try {
          expect((await check(taskId, candidate.id)).status).toBe("passed");
        } finally {
          changes.mockRestore();
        }
        expect((await taskRow(taskId)).status).toBe("drifted");
        await expect(check(taskId, candidate.id)).rejects.toThrow(/drift/i);
      }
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

    it("keeps an approval only when Git times out on the task's own repository", async () => {
      const {
        client,
        createTask,
        savePlan,
        approve,
        edit,
        signalsDuring,
        ownerActor,
        expectPhase,
      } = await seedTaskList();
      const taskId = await createTask("Approved, then Git stops answering");
      await savePlan(taskId);
      await approve(taskId, "workspace.write");
      await expectPhase(taskId, "stopped");
      const fakeGit = path.join(mkdtempSync(path.join(rootTmp, "fake-git-")), "git");
      const whileGitRuns = async (script: string, work: () => Promise<unknown>) => {
        writeFileSync(fakeGit, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
        vi.stubEnv("PATH", `${path.dirname(fakeGit)}${path.delimiter}${gitEnv.PATH}`);
        const signals = await signalsDuring(taskId, work);
        vi.stubEnv("PATH", gitEnv.PATH);
        return signals;
      };
      const refused = (work: Promise<unknown>, code: string) =>
        expect(work).rejects.toMatchObject({ code });

      const timedOut = await whileGitRuns("exec sleep 60", () =>
        Promise.all([
          refused(client.devWorkspace.tasks.get({ taskId }), "SERVICE_UNAVAILABLE"),
          refused(edit(taskId, 1, cleanEdit), "SERVICE_UNAVAILABLE"),
        ]),
      );
      expect(timedOut).toEqual([]);
      await expectPhase(taskId, "stopped");

      const otherRoots = path.join(mkdtempSync(path.join(rootTmp, "remapped-")), "roots");
      createTempRepo(otherRoots, "rakazo-sample");
      const remapped = makeClient(ownerActor, { workspaceRoots: [otherRoots] });
      const withdrawn = [["projects", "ready"]];
      expect(
        await whileGitRuns("exec sleep 60", () =>
          refused(remapped.devWorkspace.tasks.get({ taskId }), "FORBIDDEN"),
        ),
      ).toEqual(withdrawn);
      await expectPhase(taskId, "plan_ready");

      await approve(taskId, "workspace.write");
      await expectPhase(taskId, "stopped");
      expect(
        await whileGitRuns("exit 128", () =>
          refused(client.devWorkspace.tasks.get({ taskId }), "FORBIDDEN"),
        ),
      ).toEqual(withdrawn);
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

    async function seedRecoverable(action: DevRecoveryAction) {
      const ctx = await seedChangedTask();
      if (action === "clear_interruption") {
        await runAsSystem("an edit ended mid-write", () =>
          system.devTask.update({ where: { id: ctx.taskId }, data: { status: "interrupted" } }),
        );
      } else {
        await ctx.editOnDisk(ctx.taskId);
      }
      return ctx;
    }

    it("stops only the run the person saw, not one that started since", async () => {
      const { client, createTask, send, settleRun, taskRow } = await seedTaskList();
      const taskId = await createTask("Stop lands late");
      const { threadId } = await taskRow(taskId);
      await send(taskId, "Label petabyte sizes.");
      const seen = await newestRun(threadId);
      await settleRun(taskId, "completed");
      await send(taskId, "Label exabytes too.");
      const later = await newestRun(threadId);
      const stop = (expectedRunId: string) =>
        client.threads.stop({ devTaskId: taskId, expectedRunId });

      await expect(stop(seen.id)).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await newestRun(threadId)).toMatchObject({ id: later.id, status: later.status });

      await stop(later.id);
      expect(await newestRun(threadId)).toMatchObject({ id: later.id, status: "cancelled" });
      await expect(stop(later.id)).resolves.toEqual({ ok: true });
    });

    it.each<DevRecoveryAction>(["capture_drift", "clear_interruption", "reset_to_base"])(
      "refuses to %s a task that moved on since the person looked",
      async (action) => {
        const { client, taskId, savePlan, taskRow } = await seedRecoverable(action);
        const seen = await client.devWorkspace.tasks.get({ taskId });
        await savePlan(taskId);
        const moved = await taskRow(taskId);
        const recover = (expectedVersion: number, operationKey: string) =>
          client.devWorkspace.workspace.recover({ taskId, action, operationKey, expectedVersion });

        await expect(recover(seen.version, "stale")).rejects.toMatchObject({ code: "CONFLICT" });
        expect(await taskRow(taskId)).toEqual(moved);

        const recovered = await recover(moved.version, "current");
        expect(recovered.version).toBe(moved.version + 1);
        expect((await recover(moved.version, "current")).version).toBe(recovered.version);
      },
    );

    it.each<DevRecoveryAction>(["capture_drift", "clear_interruption", "reset_to_base"])(
      "refuses to %s a task archived while the recovery is under way",
      async (action) => {
        const { client, ownerActor, taskId, taskRow } = await seedRecoverable(action);
        const seen = await client.devWorkspace.tasks.get({ taskId });
        let archived = false;
        const archiving = db.prisma.$extends({
          query: {
            devTaskCandidate: {
              async findFirst({ args, query }) {
                if (!archived) {
                  archived = true;
                  await client.devWorkspace.tasks.archive({ taskId, archived: true });
                }
                return query(args);
              },
            },
          },
        });
        await expect(
          makeClient(ownerActor, { prisma: archiving }).devWorkspace.workspace.recover({
            taskId,
            action,
            operationKey: "late",
            expectedVersion: seen.version,
          }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        expect(await taskRow(taskId)).toMatchObject({
          status: "archived",
          version: seen.version + 1,
          workspaceGeneration: 1,
          activeCandidateId: seen.activeCandidateId,
        });
      },
    );

    it("stops what the run the person saw left waiting or running, not work from a later turn", async () => {
      const ctx = await seedTaskList();
      const { client, createTask, send, settleRun, taskRow } = ctx;
      const taskId = await createTask("Stop with a helper");
      const { threadId } = await taskRow(taskId);
      const turn = async (text: string, status: RunStatus) => {
        await send(taskId, text);
        await settleRun(taskId, status);
        return (await newestRun(threadId)).id;
      };
      const statusOf = async (id: string) =>
        (
          await runAsSystem("read a run", () =>
            system.run.findUniqueOrThrow({ where: { id }, select: { status: true } }),
          )
        ).status;
      const stop = (expectedRunId: string) =>
        client.threads.stop({ devTaskId: taskId, expectedRunId });

      const question = await turn("Which sizes?", "waiting_input");
      const seen = await turn("Label petabyte sizes.", "running");
      await stop(seen);
      expect([await statusOf(question), await statusOf(seen)]).toEqual(["cancelled", "cancelled"]);

      const ended = await turn("Ask a reviewer.", "completed");
      const helper = await startHelper(ctx, threadId, "running", ended);
      await stop(ended);
      expect(await statusOf(helper.id)).toBe("cancelled");

      const later = await turn("Ask another reviewer.", "completed");
      const laterHelper = await startHelper(ctx, threadId, "running", later);
      await expect(stop(ended)).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await statusOf(laterHelper.id)).toBe("running");
    });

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

    async function seedApprovedPlan() {
      const ctx = await seedTaskList();
      const { client, createTask, send, savePlan, settleRun, taskRow, expectPhase } = ctx;
      const taskId = await createTask("Label petabyte sizes");
      await send(taskId, "Label petabyte sizes.");
      await send(taskId, "Exabytes too.");
      await savePlan(taskId, []);
      await settleRun(taskId, "completed");
      const { threadId } = await taskRow(taskId);
      const approveWrite = async (
        planVersion: number,
        workspaceGeneration: number,
        approvedTaskId = taskId,
      ) => {
        const operationKey = `approve:v${planVersion}:g${workspaceGeneration}:write`;
        await client.devWorkspace.plans.approve({
          taskId: approvedTaskId,
          planVersion,
          workspaceGeneration,
          operation: "workspace.write",
          operationKey,
        });
        return `continue:${operationKey}`;
      };
      const firstKey = await approveWrite(1, 1);
      await expectPhase(taskId, "stopped");
      const messages = async () => (await client.threads.get({ devTaskId: taskId })).messages;
      return {
        ...ctx,
        taskId,
        threadId,
        approveWrite,
        firstKey,
        laterKey: (seenSeq: number) => `${firstKey}:after:${seenSeq}`,
        newestSeq: async () => Math.max(...(await messages()).map(({ seq }) => seq)),
        question: async () =>
          (await messages()).flatMap(({ blocks }) => blocks).find(({ kind }) => kind === "ask"),
        goAhead: (clientNonce: string) =>
          client.threads.send({
            devTaskId: taskId,
            expectedThreadId: threadId,
            text: "Continue implementing the approved plan.",
            clientNonce,
          }),
        saved: () =>
          runAsSystem("count what the task chat holds", async () => ({
            messages: await system.message.count({ where: { threadId } }),
            runs: await system.run.count({ where: { threadId } }),
          })),
      };
    }

    const refusedGoAhead = (goAhead: Promise<unknown>) =>
      expect(goAhead).rejects.toMatchObject({ code: "CONFLICT" });

    async function inLockOrder<Reply>(threadId: string, writes: Array<() => Promise<Reply>>) {
      const locked = deferred<number>();
      const release = deferred();
      const holding = runAsSystem("hold the task chat", () =>
        system.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR UPDATE`;
            const [holder] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
            locked.resolve(holder!.pid);
            await release.promise;
          },
          { timeout: 20_000 },
        ),
      );
      holding.catch(locked.reject);
      const holderPid = await locked.promise;
      const untilQueued = (count: number) =>
        pollUntil(
          async () => {
            const [queue] = await runAsSystem(
              "count the writes waiting for the task chat",
              () => system.$queryRaw<Array<{ waiting: number }>>`
                WITH RECURSIVE queued(pid) AS (
                  SELECT pid FROM pg_stat_activity
                  WHERE datname = current_database()
                    AND ${holderPid}::int = ANY(pg_blocking_pids(pid))
                  UNION
                  SELECT a.pid FROM pg_stat_activity a
                  JOIN queued q ON q.pid = ANY(pg_blocking_pids(a.pid))
                  WHERE a.datname = current_database()
                )
                SELECT count(*)::int AS waiting FROM queued`,
            );
            return queue?.waiting === count;
          },
          { intervalMs: 20, timeoutMs: 10_000, waitingFor: `${count} writes behind the held chat` },
        );
      const replies: Promise<Reply>[] = [];
      try {
        for (const write of writes) {
          const reply = write();
          replies.push(reply);
          const settledEarly = reply.then(() => {
            throw new Error("a write finished without waiting for the task chat");
          });
          await Promise.race([untilQueued(replies.length), settledEarly]);
        }
      } finally {
        release.resolve();
        await holding;
      }
      return Promise.all(replies);
    }

    it.each(["Continue", "Approve plan"])(
      "starts an approved plan once when %s comes first, and again only for a later Continue",
      async (firstClick) => {
        const ctx = await seedApprovedPlan();
        const { taskId, firstKey, laterKey, newestSeq, goAhead, saved, settleRun, edit } = ctx;
        const before = await saved();
        const seenBefore = await newestSeq();
        const clicks = [laterKey(seenBefore), firstKey];
        const [sent, repeated] = firstClick === "Continue" ? clicks : clicks.reverse();
        const started = await goAhead(sent!);
        expect(await goAhead(repeated!)).toEqual(started);
        const startedOnce = { messages: before.messages + 1, runs: before.runs + 1 };
        expect(await saved()).toEqual(startedOnce);

        const otherTaskId = await ctx.createTask("Label zettabyte sizes");
        await ctx.savePlan(otherTaskId, []);
        await ctx.approveWrite(1, 1, otherTaskId);
        const otherStarted = await ctx.client.threads.send({
          devTaskId: otherTaskId,
          text: "Continue implementing the approved plan.",
          clientNonce: firstKey,
        });
        const { threadId: otherThreadId } = await ctx.taskRow(otherTaskId);
        expect((await newestRun(otherThreadId)).id).toBe(otherStarted.runId);
        expect(await saved()).toEqual(startedOnce);

        await settleRun(taskId, "running");
        const seenAfter = await newestSeq();
        await refusedGoAhead(goAhead(laterKey(seenAfter)));
        await edit(taskId, 1, cleanEdit);
        await settleRun(taskId, "completed");
        expect(await goAhead(laterKey(seenBefore - 1))).toEqual(started);
        expect(await saved()).toEqual(startedOnce);

        const continued = await goAhead(laterKey(seenAfter));
        expect(await goAhead(laterKey(seenAfter))).toEqual(continued);
        expect(await saved()).toEqual({ messages: before.messages + 2, runs: before.runs + 2 });
      },
    );

    it.each(["Continue", "Approve plan"])(
      "starts an approved plan once when two clicks wait for the chat, %s first",
      async (firstClick) => {
        const { threadId, firstKey, laterKey, newestSeq, goAhead, saved } =
          await seedApprovedPlan();
        const before = await saved();
        const clicks = [laterKey(await newestSeq()), firstKey];
        const ordered = firstClick === "Continue" ? clicks : clicks.reverse();
        const [started, repeated] = await inLockOrder(
          threadId,
          ordered.map((key) => () => goAhead(key)),
        );
        expect(repeated).toEqual(started);
        expect(await saved()).toEqual({ messages: before.messages + 1, runs: before.runs + 1 });
      },
    );

    it("never answers an open question with a go-ahead, but replays a saved one", async () => {
      const { taskId, threadId, firstKey, laterKey, newestSeq, goAhead, saved, question, send } =
        await seedApprovedPlan();
      const continueKey = laterKey(await newestSeq());
      const started = await goAhead(continueKey);
      await askPerson(await newestRun(threadId));
      const asked = await saved();
      expect(await goAhead(continueKey)).toEqual(started);
      expect(await goAhead(firstKey)).toEqual(started);
      await refusedGoAhead(goAhead(laterKey(await newestSeq())));
      expect(await saved()).toEqual(asked);
      expect(await question()).toMatchObject({ status: "pending" });
      await send(taskId, "The formatter.");
      expect(await question()).toMatchObject({ status: "answered", answer: "The formatter." });

      const unsent = await seedApprovedPlan();
      await unsent.send(unsent.taskId, "Which sizes are left?");
      await askPerson(await newestRun(unsent.threadId));
      const askedFirst = await unsent.saved();
      await refusedGoAhead(unsent.goAhead(unsent.firstKey));
      expect(await unsent.saved()).toEqual(askedFirst);
      expect(await unsent.question()).toMatchObject({ status: "pending" });
    });

    type BotCall = [name: string, args: Record<string, unknown>];

    const modelResponse = (calls: BotCall[]) => {
      const tool_calls = calls.map(([name, args], index) => ({
        index,
        id: randomUUID(),
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      }));
      const chunks = [
        { delta: calls.length ? { tool_calls } : { content: "Done." }, finish_reason: null },
        { delta: {}, finish_reason: calls.length ? "tool_calls" : "stop" },
      ].map((choice) => JSON.stringify({ choices: [{ index: 0, ...choice }] }));
      return new Response([...chunks, "[DONE]"].map((data) => `data: ${data}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    };

    async function runBotTurn(ownerActor: Actor, runId: string, responses: BotCall[][]) {
      const results: unknown[] = [];
      const toolReplies: string[] = [];
      const pi = new PiAgentRuntime({
        modelFetch: async (_url, init) => {
          const { messages } = JSON.parse(String(init?.body));
          const last = messages.at(-1);
          toolReplies.push(last.role === "tool" ? JSON.stringify(last.content) : "");
          return modelResponse(responses.shift() ?? []);
        },
      });
      const executor = createRunExecutor({
        prisma: db.prisma,
        events,
        runtime: {
          describe: () => pi.describe(),
          abort: (id) => pi.abort(id),
          run: (request, context) =>
            pi.run(
              {
                ...request,
                model: {
                  provider: "openai-compatible",
                  id: "fixture",
                  baseUrl: "http://127.0.0.1:9/v1",
                  allowPrivateEndpoint: true,
                },
                executeTool: async (...call) => {
                  const result = await request.executeTool!(...call);
                  results.push(result);
                  return result;
                },
              },
              context,
            ),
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
      await runAsTenant(ownerActor, () => executor.continueRun(runId, "test-worker"));
      return { results, toolReplies };
    }

    const offersApproval = async (
      { client }: Awaited<ReturnType<typeof seedTaskList>>,
      taskId: string,
    ) => (await client.devWorkspace.tasks.get({ taskId })).planApprovableWhileAsking;

    const approveDraft = ({ client }: Awaited<ReturnType<typeof seedTaskList>>, taskId: string) =>
      client.devWorkspace.plans.approve({
        taskId,
        planVersion: 1,
        workspaceGeneration: 1,
        operation: "workspace.write",
        operationKey: "approve:v1:g1:write",
      });

    const draftPlanCall: BotCall = [
      "workspace_save_plan",
      {
        summary: "Label petabyte sizes",
        steps: [{ id: "s1", title: "Edit the formatter" }],
        write_scope: ["src/"],
      },
    ];

    async function seedAskingTurn(question: string, options: string[], ...before: BotCall[]) {
      const ctx = await seedTaskList();
      const { ownerActor, client } = ctx;
      const taskId = await ctx.createTask("Label petabyte sizes");
      await ctx.send(taskId, "Label petabyte sizes.");
      const run = await newestRun((await ctx.taskRow(taskId)).threadId);
      await runBotTurn(ownerActor, run.id, [
        ...before.map((call) => [call]),
        [["ask_user", { question, options }]],
      ]);
      const asked = async () => {
        const { messages } = await client.threads.get({ devTaskId: taskId });
        const message = messages.find(({ blocks }) => blocks.some(({ kind }) => kind === "ask"))!;
        const ask = message.blocks.find(({ kind }) => kind === "ask");
        return { messageId: message.id, ask, messages: messages.length };
      };
      await ctx.expectPhase(taskId, "asking");
      const answerThenWrite = async () => {
        await client.threads.answer({
          devTaskId: taskId,
          runId: run.id,
          messageId: (await asked()).messageId,
          answer: options[0]!,
        });
        const { results, toolReplies } = await runBotTurn(ownerActor, run.id, [
          [["workspace_write_file", { path: "src/resumed.mjs", content: "// resumed\n" }]],
        ]);
        const told = JSON.parse(toolReplies[0]!);
        return { wrote: results[0], told: typeof told === "string" ? told : JSON.stringify(told) };
      };
      return { ...ctx, taskId, asked, answerThenWrite };
    }

    const wrote = expect.objectContaining({ ok: true });
    const writeRefused = { error: expect.stringMatching(/approv/i) };

    it.each([
      { question: "Approve plan v1?", options: ["Approve plan v1", "Revise the plan"] },
      { question: "Delete the old formatter?", options: ["Delete it", "Keep it"] },
    ])("leaves $question to the person when they approve the plan", async (asks) => {
      const { question, options } = asks;
      const ctx = await seedAskingTurn(question, options, draftPlanCall);
      const { taskId, asked, answerThenWrite, expectPhase } = ctx;
      const before = await asked();
      expect(before.ask).toMatchObject({ text: question, status: "pending" });
      expect(await offersApproval(ctx, taskId)).toBe(true);

      await approveDraft(ctx, taskId);
      expect(await offersApproval(ctx, taskId)).toBeUndefined();
      expect(await asked()).toEqual(before);
      await expectPhase(taskId, "asking");

      const resumed = await answerThenWrite();
      expect(resumed).toEqual({ wrote, told: expect.stringContaining(options[0]!) });
      await expectPhase(taskId, "changed");
    });

    type AskingTurn = Awaited<ReturnType<typeof seedAskingTurn>>;
    const recoverTask = (
      { client, taskId }: AskingTurn,
      action: "reset_to_base" | "capture_drift",
    ) => client.devWorkspace.workspace.recover({ taskId, action, operationKey: randomUUID() });

    it.each<{
      state: string;
      whileAsking: (ctx: AskingTurn) => Promise<unknown>;
      told: string;
      write: unknown;
    }>([
      {
        state: "still a draft",
        whileAsking: async () => undefined,
        told: "Current plan v1 (draft, revised by bot): Label petabyte sizes",
        write: writeRefused,
      },
      {
        state: "approved",
        whileAsking: (ctx) => approveDraft(ctx, ctx.taskId),
        told: "Current plan v1: saved as a draft by the bot, then approved by the user with the Approve button. The approval allows edits within its write scope. Saving the plan again withdraws the approval, so do that only when the work goes beyond this plan. Summary: Label petabyte sizes",
        write: wrote,
      },
      {
        state: "replaced after its approval",
        whileAsking: async (ctx) => {
          await approveDraft(ctx, ctx.taskId);
          await ctx.savePlan(ctx.taskId, []);
        },
        told: "Current plan v2 (draft, revised by user): Change the formatter",
        write: writeRefused,
      },
      {
        state: "approved, and the approval withdrawn since",
        whileAsking: async (ctx) => {
          await approveDraft(ctx, ctx.taskId);
          const { projects } = ctx.client.devWorkspace;
          await projects.archive({ projectId: ctx.project.id });
          await projects.archive({ projectId: ctx.project.id, archived: false });
        },
        told: "Current plan v1 (draft, revised by bot): Label petabyte sizes",
        write: writeRefused,
      },
      {
        state: "for a workspace that was reset",
        whileAsking: async (ctx) => {
          await approveDraft(ctx, ctx.taskId);
          await recoverTask(ctx, "reset_to_base");
        },
        told: "No current plan. Plan v1 was for the workspace before it was reset: Label petabyte sizes",
        write: writeRefused,
      },
      {
        state: "approved, with drifted files captured",
        whileAsking: async (ctx) => {
          await approveDraft(ctx, ctx.taskId);
          await ctx.edit(ctx.taskId, 1, cleanEdit);
          await ctx.editOnDisk(ctx.taskId);
          await recoverTask(ctx, "capture_drift");
        },
        told: "Current plan v1: saved as a draft by the bot, then approved by the user with the Approve button. The approval allows edits within its write scope. Saving the plan again withdraws the approval, so do that only when the work goes beyond this plan. Summary: Label petabyte sizes",
        write: wrote,
      },
    ])("tells a resumed agent the truth about a plan that is $state", async (plan) => {
      const ctx = await seedAskingTurn(
        "Which file?",
        ["The formatter", "The parser"],
        draftPlanCall,
      );
      await plan.whileAsking(ctx);
      const resumed = await ctx.answerThenWrite();
      expect(resumed.told).toContain(
        `Task status from Rakazo, separate from the user's answer. ${plan.told}`,
      );
      expect(resumed.wrote).toEqual(plan.write);
    });

    it("tells a resumed agent nothing about a plan when none was saved", async () => {
      const ctx = await seedAskingTurn("Which file?", ["The formatter", "The parser"]);
      expect(await offersApproval(ctx, ctx.taskId)).toBeUndefined();
      const resumed = await ctx.answerThenWrite();
      expect(resumed).toEqual({
        wrote: writeRefused,
        told: "Selected choice choice-1: The formatter",
      });
    });

    async function seedDraftAndQuestion() {
      const ctx = await seedTaskList();
      const taskId = await ctx.createTask("Label petabyte sizes");
      await ctx.send(taskId, "Label petabyte sizes.");
      const { threadId } = await ctx.taskRow(taskId);
      const run = await newestRun(threadId);
      await ctx.savePlan(taskId, []);
      await askPerson(run);
      expect(await offersApproval(ctx, taskId)).toBe(true);
      return { ...ctx, taskId, threadId, run };
    }

    it("refuses a go-ahead while the agent asks, even one that replies to its question", async () => {
      const ctx = await seedDraftAndQuestion();
      const { taskId, client } = ctx;
      await approveDraft(ctx, taskId);
      const { messages } = await client.threads.get({ devTaskId: taskId });
      await refusedGoAhead(
        client.threads.send({
          devTaskId: taskId,
          text: "Plan v1 is approved.",
          clientNonce: "continue:approve:v1:g1:write",
          replyToMessageId: messages.at(-1)!.id,
        }),
      );
      expect((await client.threads.get({ devTaskId: taskId })).messages).toEqual(messages);
    });

    it("offers approval beside a helper's question only while the task's own agent is not working", async () => {
      const ctx = await seedDraftAndQuestion();
      const { taskId, threadId, run, send, expectPhase } = ctx;
      await send(taskId, "The formatter.");
      const helper = await startHelper(ctx, threadId, "queued", run.id);
      await askPerson(helper, threadId);
      await expectPhase(taskId, "asking");
      expect(await offersApproval(ctx, taskId)).toBeUndefined();
      await ctx.settleRun(taskId, "completed");
      await expectPhase(taskId, "asking");
      expect(await offersApproval(ctx, taskId)).toBe(true);
    });

    it.each([
      { behind: "an interrupted workspace", task: { status: "interrupted" } },
      { behind: "an unfinished workspace change", task: { activeOperationKey: "edit:1" } },
      { behind: "a plan for an earlier workspace", task: { workspaceGeneration: 2 } },
      { behind: "an archived project", task: { project: { update: { archivedAt: new Date() } } } },
    ])("offers no approval, and refuses one, beside a question with $behind", async ({ task }) => {
      const ctx = await seedDraftAndQuestion();
      const { taskId } = ctx;
      await runAsSystem("change what stands behind the question", () =>
        system.devTask.update({ where: { id: taskId }, data: task }),
      );
      expect((await ctx.client.devWorkspace.tasks.get({ taskId })).phase).toBe("asking");
      expect(await offersApproval(ctx, taskId)).toBeUndefined();
      await expect(approveDraft(ctx, taskId)).rejects.toThrow();
    });

    it("offers no approval beside a question while a check runs or once the files drifted", async () => {
      const ctx = await seedChangedTask();
      const { taskId, candidate, send, savePlan, taskRow, expectPhase } = ctx;
      const offered = () => offersApproval(ctx, taskId);
      await send(taskId, "Also label exabytes.");
      await savePlan(taskId, []);
      await askPerson(await newestRun((await taskRow(taskId)).threadId));
      expect(await offered()).toBe(true);

      await ctx.recordCheck(taskId, candidate.id, "patch-whitespace", "running");
      const lease = { key: `dev-task-writer:${taskId}`, fence: 99n };
      await runAsSystem("a writer runs the check", () =>
        system.lease.upsert({
          where: { key: lease.key },
          create: { ...lease, expiresAt: new Date(Date.now() + 60_000) },
          update: { expiresAt: new Date(Date.now() + 60_000) },
        }),
      );
      expect(await offered()).toBeUndefined();
      await runAsSystem("the writer lets go", () =>
        system.lease.update({ where: { key: lease.key }, data: { expiresAt: new Date(0) } }),
      );
      expect(await offered()).toBe(true);

      await ctx.editOnDisk(taskId);
      await expectPhase(taskId, "asking");
      expect(await offered()).toBeUndefined();
    });

    it.each([
      { change: "a new plan", workspaceGeneration: 1 },
      { change: "a workspace reset", workspaceGeneration: 2 },
    ])("needs a new approval to continue after $change", async ({ workspaceGeneration }) => {
      const ctx = await seedApprovedPlan();
      const { client, taskId, firstKey, laterKey, newestSeq, goAhead, saved, settleRun } = ctx;
      await goAhead(firstKey);
      await settleRun(taskId, "completed");
      if (workspaceGeneration === 2)
        await client.devWorkspace.workspace.recover({
          taskId,
          action: "reset_to_base",
          operationKey: "reset-approved-plan",
        });
      await ctx.savePlan(taskId, []);
      const before = await saved();
      await refusedGoAhead(goAhead(laterKey(await newestSeq())));
      expect(await saved()).toEqual(before);

      await goAhead(await ctx.approveWrite(2, workspaceGeneration));
      expect(await saved()).toEqual({ messages: before.messages + 1, runs: before.runs + 1 });
    });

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
        const turn = turns.get(threadId)?.kind;
        phase[name] = turn === "stopped" ? "idle" : turn;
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

    describe("a project that requires a skill for plans", () => {
      const loadSkill: BotCall = ["skill_read", { name: "poteto-mode" }];
      const loadPlaybook: BotCall = [
        "skill_read",
        { name: "poteto-mode", file: "playbooks/feature.md" },
      ];
      const plan: BotCall = [
        "workspace_save_plan",
        {
          summary: "Label petabyte sizes",
          steps: [{ id: "s1", title: "Edit the formatter" }],
          write_scope: ["src/"],
        },
      ];

      async function seedSkillProject() {
        const ctx = await seedTaskList();
        const { ownerActor, client, project, taskRow, send } = ctx;
        const skill = await runAsSystem("add the workflow skill", async () => {
          await system.space.update({ where: { id: ctx.space.id }, data: { isDefault: true } });
          return system.agentSkill.create({
            data: {
              spaceId: ownerActor.spaceId,
              userId: ownerActor.userId,
              name: "poteto-mode",
              description: "How to plan a change",
              content: "Route to the matching playbook.",
              files: { "playbooks/feature.md": "Trace the change first." },
              source: "plugin",
            },
          });
        });
        const turn = async (taskId: string, ...responses: BotCall[][]) => {
          await send(taskId, "Plan this change.");
          const run = await newestRun((await taskRow(taskId)).threadId);
          return (await runBotTurn(ownerActor, run.id, responses)).results;
        };
        const requireSkill = (requiredSkill: string | null) =>
          client.devWorkspace.projects.update({ projectId: project.id, requiredSkill });
        return { ...ctx, skill, turn, requireSkill };
      }

      it("refuses a bot's plan until its model has read the skill in that turn, and never a person's", async () => {
        const { client, createTask, project, requireSkill, savePlan, turn } =
          await seedSkillProject();
        const taskId = await createTask("Label petabyte sizes");
        await requireSkill("poteto-mode");
        await client.devWorkspace.projects.update({ projectId: project.id, name: "Renamed" });
        expect(await savePlan(taskId)).toMatchObject({ version: 1, createdByActor: "user" });

        await turn(taskId, [loadSkill]);
        const results = await turn(taskId, [loadPlaybook], [plan], [loadSkill, plan], [plan]);
        const refused = {
          error: expect.stringMatching(
            /Call skill_read with name "poteto-mode" and no file.*You can send the same plan\./,
          ),
        };
        expect(results).toEqual([
          expect.objectContaining({ content: "Trace the change first." }),
          refused,
          expect.objectContaining({ content: "Route to the matching playbook." }),
          refused,
          expect.objectContaining({ ok: true, planVersion: 2 }),
        ]);
      });

      it("ends the turn with the person's way out when the bot can't load the skill", async () => {
        const { client, createTask, requireSkill, skill, turn } = await seedSkillProject();
        const taskId = await createTask("Label petabyte sizes");
        await requireSkill("poteto-mode");
        await runAsSystem("remove the skill", () =>
          system.agentSkill.delete({ where: { id: skill.id } }),
        );
        const blocked = expect.stringMatching(
          /Add it under Skills.*set "Required skill for plans" to None/,
        );
        const sink = createTestSink();
        const logger = getLogger();
        installLogger(createLogger({ service: "test", sinks: [sink] }));
        try {
          expect(await turn(taskId, [plan], [plan], [plan])).toEqual([
            { error: blocked },
            { error: blocked },
            expect.objectContaining({
              terminate: true,
              content: [{ type: "text", text: blocked }],
            }),
          ]);
        } finally {
          installLogger(logger);
        }
        const { messages } = await client.threads.get({ devTaskId: taskId });
        const shown = messages.flatMap(({ blocks }) => blocks).find(({ kind }) => kind === "steps");
        expect(shown).toMatchObject({ steps: [{ count: 3, outcomes: { failed: 3 } }] });
        const logged = sink.events.flatMap(
          (event) => event["tool.refusal"] ?? event["tool.outcome"] ?? [],
        );
        expect(logged).toEqual(Array(3).fill(["dev_task_required_skill", "error"]).flat());

        await expect(requireSkill("poteto-mode")).rejects.toThrow("You have no skill");
        await requireSkill(null);
        expect(await turn(taskId, [plan])).toEqual([
          expect.objectContaining({ ok: true, planVersion: 1 }),
        ]);
      });
    });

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
        modelId: "gpt-5.5",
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
        modelId: "gpt-5.5",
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
      expect(taskARun.modelId).toBe("gpt-5.5");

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
      expect(capturedRequests[0]!.model.id).toBe("gpt-5.5");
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
      expect(helperOutcome.resolvedHelperModel).toBe("gpt-5.5");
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

    it("moves a project's base forward from the admin command, and only when Git shows it is safe", async () => {
      const { ownerActor, bot, space } = await seedSpaceAndBot();
      const roots = path.join(rootTmp, `roots-${randomUUID().slice(0, 8)}`);
      const { repoPath: clone, head: first } = createTempRepo(roots, "moving-repo");
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: clone, env: gitEnv, encoding: "utf8" }).trim();
      const client = makeClient(ownerActor, { workspaceRoots: [roots] });
      const [repository] = (await client.devWorkspace.capabilities()).authorizedRepositories;
      const project = await client.devWorkspace.projects.create({
        name: "Moving Repo",
        repositoryKey: repository!.repositoryKey,
      });
      const startTask = (title: string) =>
        client.devWorkspace.tasks.create({ projectId: project.id, botId: bot.id, title });
      const existingTask = await startTask("Started before the move");
      const moveBase = (projectId: string) =>
        runAsSystem("test the operator's base move", () =>
          parseAdminArgs(["space", "projects", space.id, "move-base", projectId])!.run({
            prisma: system,
            env: { workspaceRoots: [roots], workspaceRootsBySpace: new Map() },
          } as unknown as AdminContext),
        );

      writeFileSync(
        path.join(clone, "package.json"),
        JSON.stringify({ scripts: { test: "node --test src/renamed.test.mjs" } }),
      );
      git("commit", "-am", "advance main");
      const second = git("rev-parse", "HEAD");
      await expect(moveBase("unknown")).rejects.toThrow(`${project.id}  Moving Repo`);
      const moved = await moveBase(project.id);
      expect(moved.json).toMatchObject({
        from: first,
        to: second,
        changed: true,
        refusedChecks: ["test"],
      });
      expect(moved.text).toContain(first);
      expect(moved.text).toContain(second);
      expect((await moveBase(project.id)).json).toMatchObject({ to: second, changed: false });
      expect((await startTask("Started after the move")).baseCommit).toBe(second);
      expect((await client.devWorkspace.tasks.get({ taskId: existingTask.id })).baseCommit).toBe(
        first,
      );

      git("reset", "--hard", first);
      await expect(moveBase(project.id)).rejects.toThrow(/does not descend from the current base/);
      git("checkout", "--detach");
      git("branch", "-D", "main");
      await expect(moveBase(project.id)).rejects.toThrow(/finds no commit for "main"/);
      expect(await client.devWorkspace.projects.get({ projectId: project.id })).toMatchObject({
        defaultBaseCommit: second,
        checkCommands: project.checkCommands,
      });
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
            run: null,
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

    it("accepts the reviewed change into a new branch and undoes only that branch", async () => {
      const { ownerActor, teammateActor, bot } = await seedSpaceAndBot();
      const { repoPath, head } = createTempRepo(rootTmp, "accept-journey");
      const client = makeClient(ownerActor, { workspaceRoots: [repoPath] });
      const teammate = makeClient(teammateActor, { workspaceRoots: [repoPath] });
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: repoPath, env: gitEnv, encoding: "utf8" }).trim();
      const branches = () => git("for-each-ref", "--format=%(refname)", "refs/heads/rakazo");
      const [repository] = (await client.devWorkspace.capabilities()).authorizedRepositories;
      const project = await client.devWorkspace.projects.create({
        name: "Accept",
        repositoryKey: repository!.repositoryKey,
      });
      const { task, candidate: first } = await startAcceptTask(
        client,
        project.id,
        bot.id,
        "Add petabyte formatting!",
      );
      const edit = (unit: string) =>
        client.devWorkspace.workspace.applyEdit({
          taskId: task.id,
          planVersion: 1,
          workspaceGeneration: 1,
          operationKey: `edit-${unit}`,
          path: "src/formatter.mjs",
          content: `export const formatSize = (bytes) => \`\${bytes} ${unit}\`;\n`,
        });
      const call = (candidateId: string, operationKey: string) => ({
        taskId: task.id,
        candidateId,
        operationKey,
      });
      const branch = acceptedBranch("add-petabyte-formatting", first.id);

      await expect(
        teammate.devWorkspace.candidates.accept(call(first.id, "teammate-accept")),
      ).rejects.toThrow();
      expect(branches()).toBe("");

      const accepted = await client.devWorkspace.candidates.accept(call(first.id, "constructor"));
      expect(accepted.acceptedRef).toBe(branch);
      expect(accepted.activeCandidate).toMatchObject({
        acceptedRef: branch,
        acceptedCommit: git("rev-parse", branch),
        acceptedAt: expect.any(String),
      });
      expect(
        (await client.devWorkspace.tasks.list({ projectId: project.id }))[0]!.acceptedRef,
      ).toBe(branch);
      expect(git("rev-parse", "HEAD")).toBe(head);
      expect(git("status", "--porcelain")).toBe("");
      const again = await client.devWorkspace.candidates.accept(
        call(first.id, "accept-first-again"),
      );
      expect(again.activeCandidate).toEqual(accepted.activeCandidate);

      const second = await edit("EB");
      const third = await edit("ZB");
      expect((await client.devWorkspace.tasks.get({ taskId: task.id })).acceptedRef).toBeNull();
      await expect(
        client.devWorkspace.candidates.accept(call(second.id, "accept-second")),
      ).rejects.toThrow(/current change/);

      const row = await runAsSystem("find the task worktree", () =>
        system.devTask.findUniqueOrThrow({ where: { id: task.id } }),
      );
      writeFileSync(path.join(row.workspacePath!, "src/extra.mjs"), "export {};\n");
      await expect(
        client.devWorkspace.candidates.accept(call(third.id, "accept-third")),
      ).rejects.toThrow(/no longer match the change you reviewed/);
      const captured = (
        await client.devWorkspace.workspace.recover({
          taskId: task.id,
          action: "capture_drift",
          operationKey: "capture",
        })
      ).activeCandidate!;

      await runAsSystem("leave an operation unfinished", () =>
        system.devTask.update({ where: { id: task.id }, data: { activeOperationKey: "crashed" } }),
      );
      await expect(
        client.devWorkspace.candidates.accept(call(captured.id, "accept-captured-interrupted")),
      ).rejects.toThrow(/did not finish/);
      await client.devWorkspace.workspace.recover({
        taskId: task.id,
        action: "clear_interruption",
        operationKey: "clear",
      });
      const capturedBranch = acceptedBranch("add-petabyte-formatting", captured.id);
      expect(
        (await client.devWorkspace.candidates.accept(call(captured.id, "accept-captured")))
          .acceptedRef,
      ).toBe(capturedBranch);
      const both = [branch, capturedBranch].sort().join("\n");

      const reset = await client.devWorkspace.workspace.recover({
        taskId: task.id,
        action: "reset_to_base",
        operationKey: "reset",
      });
      expect(branches()).toBe(both);

      git("update-ref", capturedBranch, head);
      await expect(
        client.devWorkspace.candidates.undoAccept(call(captured.id, "undo-captured")),
      ).rejects.toThrow(/has moved/);
      await expect(
        teammate.devWorkspace.candidates.undoAccept(call(first.id, "teammate-undo")),
      ).rejects.toThrow();
      expect(branches()).toBe(both);

      const undone = await client.devWorkspace.candidates.undoAccept(call(first.id, "undo-first"));
      const cleared = { acceptedRef: null, acceptedCommit: null, acceptedAt: null };
      expect(undone.candidates.find((item) => item.id === first.id)).toMatchObject(cleared);
      expect(undone.candidates.find((item) => item.id === captured.id)?.acceptedRef).toBe(
        capturedBranch,
      );
      expect(branches()).toBe(capturedBranch);
      await client.devWorkspace.candidates.undoAccept(call(first.id, "undo-first-again"));
      expect(branches()).toBe(capturedBranch);
      await expect(
        client.devWorkspace.candidates.accept(call(captured.id, "accept-captured")),
      ).resolves.toMatchObject({ workspaceGeneration: reset.workspaceGeneration });
      const replayedReset = await client.devWorkspace.workspace.recover({
        taskId: task.id,
        action: "reset_to_base",
        operationKey: "reset",
      });
      expect(replayedReset.workspaceGeneration).toBe(reset.workspaceGeneration);
      expect(git("rev-parse", "HEAD")).toBe(head);
      expect(git("status", "--porcelain")).toBe("");
    });

    const ACCEPT_RECEIPT = "rakazo: accepted candidate ";
    const acceptedBranch = (slug: string, candidateId: string) =>
      `refs/heads/rakazo/${slug}-${createHash("sha256").update(candidateId).digest("hex").slice(0, 8)}`;
    const lines = (text: string) => text.split("\n").filter(Boolean);
    const titleSlug = (title: string) =>
      title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 48);
    const firstLine = (error: unknown) => String((error as Error).message).split("\n")[0] ?? "";

    async function startAcceptTask(
      client: ReturnType<typeof makeClient>,
      projectId: string,
      botId: string,
      title: string,
      content = `export const formatSize = (bytes) => \`\${bytes} PB\`;\n`,
    ) {
      const task = await client.devWorkspace.tasks.create({ projectId, botId, title });
      await client.devWorkspace.plans.save({
        taskId: task.id,
        summary: "Format petabytes",
        planSteps: [{ id: "s1", title: "Update the formatter" }],
        writeScope: ["src/"],
        namedChecks: [],
      });
      await client.devWorkspace.plans.approve({
        taskId: task.id,
        planVersion: 1,
        workspaceGeneration: 1,
        operation: "workspace.write",
        operationKey: "approve",
      });
      const candidate = await client.devWorkspace.workspace.applyEdit({
        taskId: task.id,
        planVersion: 1,
        workspaceGeneration: 1,
        operationKey: "edit",
        path: "src/formatter.mjs",
        content,
      });
      return { task, candidate };
    }

    type AcceptRecord = {
      id: string;
      acceptedRef: string | null;
      acceptedCommit: string | null;
      acceptedAt: Date | null;
    };

    function acceptInvariants(git: (...args: string[]) => string) {
      const firstNames = new Map<string, string>();
      return (details: DevTaskDetail[], rows: AcceptRecord[]): string[] => {
        const candidates = details.flatMap((detail) => detail.candidates);
        const violations: string[] = [];
        const broken = (rule: string, facts: object) =>
          violations.push(`${rule}: ${JSON.stringify(facts)}`);
        const tips = new Map(
          lines(git("for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/rakazo/")).map(
            (line) => line.split(" ") as [string, string],
          ),
        );
        for (const { id, acceptedRef: ref, acceptedCommit: commit, acceptedAt } of rows) {
          let tip = ref && tips.get(ref);
          if (!tip && ref) {
            try {
              tip = git("rev-parse", "--verify", "-q", ref);
            } catch {
              tip = undefined;
            }
          }
          if (!tip || !commit) continue;
          const matches = acceptedAt ? holdsCommit(git, tip, commit) : tip === commit;
          if (!matches) continue;
          const owner = candidates.find((item) => item.id === id);
          if (
            owner?.acceptedRef !== ref ||
            !owner.acceptedRefState ||
            owner.acceptedRefState === "gone"
          ) {
            broken("I1 nothing hidden", {
              branch: ref,
              candidate: id,
              reported: owner && { ref: owner.acceptedRef, state: owner.acceptedRefState },
            });
          }
        }
        const recordedName = new Map(rows.map((row) => [row.id, row.acceptedRef]));
        const reported = candidates.filter((item) => item.acceptedRef);
        for (const item of reported) {
          const sharing = reported.filter((other) => other.acceptedRef === item.acceptedRef);
          const names = new Set(sharing.map((other) => recordedName.get(other.id)));
          if (sharing[0] === item && names.size > 1) {
            broken("I2 nothing shared", {
              branch: item.acceptedRef,
              candidates: sharing.map((other) => [other.id, other.acceptedRefState]),
            });
          }
          const first = firstNames.get(item.id) ?? item.acceptedRef!;
          if (first !== item.acceptedRef) {
            broken("I3 nothing renamed", { candidate: item.id, first, now: item.acceptedRef });
          }
          firstNames.set(item.id, first);
        }
        return violations;
      };
    }

    function holdsCommit(git: (...args: string[]) => string, tip: string, commit: string) {
      if (tip === commit) return true;
      try {
        git("merge-base", "--is-ancestor", commit, tip);
        return true;
      } catch {
        return false;
      }
    }

    function gitRefusesDelete(repoPath: string, ref: string): boolean {
      const copy = path.join(mkdtempSync(path.join(rootTmp, "delete-probe-")), "repo");
      cpSync(repoPath, copy, { recursive: true, verbatimSymlinks: true });
      try {
        execFileSync("git", ["branch", "-D", ref.slice("refs/heads/".length)], {
          cwd: copy,
          env: gitEnv,
          stdio: "pipe",
        });
        return false;
      } catch {
        return true;
      } finally {
        rmSync(path.dirname(copy), { recursive: true, force: true });
      }
    }

    function rebaseOrBisectInProgress(git: (...args: string[]) => string): boolean {
      const common = git("rev-parse", "--path-format=absolute", "--git-common-dir");
      const linked = path.join(common, "worktrees");
      const dirs = [
        common,
        ...(existsSync(linked) ? readdirSync(linked) : []).map((id) => path.join(linked, id)),
      ];
      return dirs.some((dir) =>
        ["rebase-merge", "rebase-apply", "BISECT_START"].some((name) =>
          existsSync(path.join(dir, name)),
        ),
      );
    }

    function undoMayDelete(
      repoPath: string,
      git: (...args: string[]) => string,
      ref: string,
      commit: string,
    ): boolean {
      const [listed] = lines(
        git("for-each-ref", "--format=%(refname) %(objectname) %(symref)", ref),
      );
      return (
        listed?.trim() === `${ref} ${commit}` &&
        !gitRefusesDelete(repoPath, ref) &&
        !rebaseOrBisectInProgress(git)
      );
    }

    async function withoutLoss(
      repoPath: string,
      git: (...args: string[]) => string,
      step: () => Promise<unknown>,
      undoing?: { ref: string; commit: string },
    ): Promise<string> {
      const tips = () =>
        new Map(
          lines(git("for-each-ref", "--format=%(refname) %(objectname)", "refs/heads")).map(
            (line) => line.split(" ") as [string, string],
          ),
        );
      const before = tips();
      const deletable = undoing && undoMayDelete(repoPath, git, undoing.ref, undoing.commit);
      const outcome = await step().then(
        () => "done",
        (error) => `refused: ${firstLine(error)}`,
      );
      const after = tips();
      for (const [ref, tip] of before) {
        if (after.get(ref) === tip) continue;
        if (ref === undoing?.ref && !after.has(ref) && deletable) continue;
        throw new Error(
          `I4 nothing lost: ${ref} at ${tip} is now ${after.get(ref) ?? "absent"} (${outcome})`,
        );
      }
      return outcome;
    }

    function lateWrite(repoPath: string, ref: string, commit: string, candidateId: string) {
      try {
        execFileSync(
          "git",
          [
            "update-ref",
            "--no-deref",
            "--create-reflog",
            "-m",
            `${ACCEPT_RECEIPT}${candidateId}`,
            ref,
            commit,
            "0".repeat(commit.length),
          ],
          {
            cwd: repoPath,
            env: {
              ...gitEnv,
              GIT_COMMITTER_NAME: "Engineer",
              GIT_COMMITTER_EMAIL: "bot@rakazo.invalid",
            },
            stdio: "pipe",
          },
        );
        return "late write landed";
      } catch (error) {
        return `late write refused by Git: ${firstLine(error)}`;
      }
    }

    function gateGit(pattern: string, mode: "fail" | "pause") {
      const dir = mkdtempSync(path.join(rootTmp, "git-gate-"));
      const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
      const reached = path.join(dir, "reached");
      const go = path.join(dir, "go");
      const pid = path.join(dir, "pid");
      const stop = mode === "fail" ? "exit 1" : `while [ ! -f '${go}' ]; do sleep 0.02; done`;
      writeFileSync(
        path.join(dir, "git"),
        `#!/bin/sh\ncase " $* " in *'${pattern}'*) if mkdir '${dir}/once' 2>/dev/null; then echo $$ > '${pid}'; touch '${reached}'; ${stop}; fi ;; esac\nexec '${real}' "$@"\n`,
        { mode: 0o755 },
      );
      const outer = process.env.PATH;
      process.env.PATH = `${dir}:${outer}`;
      return {
        reached: () => existsSync(reached),
        running: () => {
          try {
            process.kill(Number(readFileSync(pid, "utf8")), 0);
            return true;
          } catch {
            return false;
          }
        },
        release: () => writeFileSync(go, ""),
        close: () => {
          process.env.PATH = outer;
          writeFileSync(go, "");
        },
      };
    }

    function gateBranchWrite(mode: "fail" | "pause") {
      return gateGit(
        mode === "fail"
          ? " check-ref-format refs/heads/rakazo/"
          : " update-ref --no-deref --create-reflog ",
        mode,
      );
    }

    async function acceptFixture(name: string) {
      const { ownerActor, bot } = await seedSpaceAndBot();
      const { repoPath, head } = createTempRepo(rootTmp, name);
      const client = makeClient(ownerActor, { workspaceRoots: [repoPath] });
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: repoPath, env: gitEnv, encoding: "utf8" }).trim();
      const [repository] = (await client.devWorkspace.capabilities()).authorizedRepositories;
      const project = await client.devWorkspace.projects.create({
        name,
        repositoryKey: repository!.repositoryKey,
      });
      const { task, candidate } = await startAcceptTask(
        client,
        project.id,
        bot.id,
        "Add petabyte formatting",
      );
      const taskIds = [task.id];
      const operation = (operationKey: string, candidateId = candidate.id, taskId = task.id) => ({
        taskId,
        candidateId,
        operationKey,
      });
      const invariants = acceptInvariants(git);
      const held = (step: string, violations: string[]) => {
        if (violations.length) throw new Error(`${violations.join("; ")}, after ${step}`);
      };
      const seenStates = new Set<string>();
      const readTasks = async (holdLease: boolean) => {
        const details: DevTaskDetail[] = [];
        for (const taskId of taskIds) {
          const read = () => client.devWorkspace.tasks.get({ taskId });
          details.push(
            holdLease
              ? await withLease(db.prisma, `dev-task-writer:${taskId}`, { ttlMs: 30_000 }, read)
              : await read(),
          );
        }
        for (const item of details.flatMap((detail) => detail.candidates)) {
          if (item.acceptedRefState) seenStates.add(item.acceptedRefState);
        }
        return details;
      };
      const row = (id = candidate.id) =>
        runAsSystem("read a candidate's acceptance", () =>
          system.devTaskCandidate.findUniqueOrThrow({ where: { id } }),
        );
      const records = () =>
        runAsSystem("read the recorded acceptances", () =>
          system.devTaskCandidate.findMany({
            where: { taskId: { in: taskIds } },
            select: { id: true, acceptedRef: true, acceptedCommit: true, acceptedAt: true },
          }),
        );
      const judge = async (holdLease: boolean) =>
        invariants(await readTasks(holdLease), await records());
      return {
        ownerActor,
        client,
        repoPath,
        git,
        head,
        bot,
        project,
        task,
        candidate,
        branch: acceptedBranch("add-petabyte-formatting", candidate.id),
        row,
        accept: (key: string, candidateId?: string, taskId?: string) =>
          client.devWorkspace.candidates.accept(operation(key, candidateId, taskId)),
        undo: (key: string, candidateId?: string, taskId?: string) =>
          client.devWorkspace.candidates.undoAccept(operation(key, candidateId, taskId)),
        branches: () => git("for-each-ref", "--format=%(refname)", "refs/heads/rakazo"),
        addTask: async (title: string, content: string) => {
          const added = await startAcceptTask(client, project.id, bot.id, title, content);
          taskIds.push(added.task.id);
          return added;
        },
        check: async (step: string) => held(step, await judge(false)),
        observe: async (step: string) => held(step, await judge(true)),
        violations: (settled: boolean) => judge(!settled),
        seenStates,
        checkedUndo: async (key: string, candidateId = candidate.id, taskId = task.id) => {
          const recorded = await row(candidateId);
          return withoutLoss(
            repoPath,
            git,
            () => client.devWorkspace.candidates.undoAccept(operation(key, candidateId, taskId)),
            recorded.acceptedRef && recorded.acceptedCommit
              ? { ref: recorded.acceptedRef, commit: recorded.acceptedCommit }
              : undefined,
          );
        },
        heldWrite: async (candidateId = candidate.id) => {
          const { acceptedRef, acceptedCommit } = await row(candidateId);
          return () =>
            acceptedRef && acceptedCommit
              ? lateWrite(repoPath, acceptedRef, acceptedCommit, candidateId)
              : "nothing recorded";
        },
      };
    }

    const waitFor = (waitingFor: string, done: () => boolean) =>
      pollUntil(done, { intervalMs: 20, timeoutMs: 10_000, waitingFor });

    const shortLease = (repoPath: string) => ({
      prisma: db.prisma,
      events,
      jobs,
      config: { authorizedRoots: [repoPath], stateDir, leaseTtlMs: 1_000 },
    });

    const loseLease = (taskId: string) =>
      runAsSystem(
        "take the task from its writer",
        () => system.$executeRaw`DELETE FROM "leases" WHERE "key" = ${`dev-task-writer:${taskId}`}`,
      );

    async function failCandidateWrites(candidateId: string, allowed: string) {
      expect(candidateId).toMatch(/^[a-z0-9]+$/);
      const owner = createDb(process.env.DATABASE_MIGRATION_URL!);
      await owner.pool.query(
        `ALTER TABLE "dev_task_candidates" ADD CONSTRAINT "accept_test_write_fails" CHECK ("id" <> '${candidateId}' OR (${allowed})) NOT VALID`,
      );
      return async () => {
        await owner.pool.query(
          'ALTER TABLE "dev_task_candidates" DROP CONSTRAINT "accept_test_write_fails"',
        );
        await owner.pool.end();
      };
    }

    it("aborts the branch write when the save fails, and recovers both crash windows between save and commit", async () => {
      const fixture = await acceptFixture("accept-interrupted");
      const { client, git, project, task, candidate, branch, branches } = fixture;

      const restore = await failCandidateWrites(candidate.id, '"acceptedRef" IS NULL');
      await expect(fixture.accept("accept-1")).rejects.toThrow();
      await restore();
      expect(branches()).toBe("");
      expect(await fixture.row()).toMatchObject({
        acceptedRef: null,
        acceptedCommit: null,
        acceptedAt: null,
      });

      const first = await fixture.accept("accept-2");
      const commit = first.activeCandidate!.acceptedCommit!;
      git("update-ref", "-d", branch, commit);
      const acceptCrashRead = await client.devWorkspace.tasks.get({ taskId: task.id });
      expect(acceptCrashRead.activeCandidate).toMatchObject({
        acceptedRef: branch,
        acceptedCommit: commit,
        acceptedAt: expect.any(String),
        acceptedRefState: "gone",
      });
      expect(
        (await client.devWorkspace.tasks.list({ projectId: project.id }))[0]!.acceptedRef,
      ).toBe(branch);

      await client.devWorkspace.tasks.update({ taskId: task.id, title: "Revised task name" });
      await runAsSystem("rename the bot", () =>
        system.bot.update({ where: { id: fixture.bot.id }, data: { name: "Renamed bot" } }),
      );
      const healedAccept = await fixture.accept("accept-3");
      expect(healedAccept.activeCandidate).toMatchObject({
        acceptedRef: branch,
        acceptedCommit: commit,
        acceptedRefState: "present",
      });
      expect(branches()).toBe(branch);

      await runAsSystem("simulate undo saved before Git commit", () =>
        system.devTaskCandidate.update({ where: { id: candidate.id }, data: { acceptedAt: null } }),
      );
      const undoCrashRead = await client.devWorkspace.tasks.get({ taskId: task.id });
      expect(undoCrashRead.activeCandidate).toMatchObject({
        acceptedRef: branch,
        acceptedCommit: commit,
        acceptedAt: null,
        acceptedRefState: "present",
      });
      expect((await fixture.undo("undo-1")).undone).toBe("deleted");
      expect(branches()).toBe("");

      await runAsSystem("lose the recorded commit's object", () =>
        system.devTaskCandidate.update({
          where: { id: candidate.id },
          data: { acceptedCommit: "1".repeat(40) },
        }),
      );
      const rebuilt = await fixture.accept("accept-4");
      expect(rebuilt.activeCandidate?.acceptedRef).toBe(branch);
      expect(rebuilt.activeCandidate?.acceptedCommit).toBe(git("rev-parse", branch));
      expect(rebuilt.activeCandidate?.acceptedCommit).not.toBe("1".repeat(40));
      expect(branches()).toBe(branch);
    });

    it("keeps a saved accept's branch on the task after another edit supersedes it", async () => {
      const fixture = await acceptFixture("accept-interrupted-then-edit");
      const { client, git, task, candidate, branch, branches, observe } = fixture;
      const call = (candidateId: string, operationKey: string) => ({
        taskId: task.id,
        candidateId,
        operationKey,
      });

      const first = await fixture.accept("accept-1");
      const commit = first.activeCandidate!.acceptedCommit!;
      await observe("accepted before another edit");
      const next = await client.devWorkspace.workspace.applyEdit({
        taskId: task.id,
        planVersion: 1,
        workspaceGeneration: 1,
        operationKey: "edit-2",
        path: "src/formatter.mjs",
        content: "export const formatSize = (bytes) => String(bytes);\n",
      });
      await observe("another edit replaced the change");
      expect((await fixture.accept("accept-2")).activeCandidateId).toBe(next.id);
      const accepted = await client.devWorkspace.candidates.accept(call(next.id, "accept-next"));
      await observe("the new change was accepted");

      const nextBranch = acceptedBranch("add-petabyte-formatting", next.id);
      expect(branches()).toBe([branch, nextBranch].sort().join("\n"));
      const byId = (detail: typeof accepted, id: string) =>
        detail.candidates.find((item) => item.id === id);
      expect(byId(accepted, candidate.id)).toMatchObject({
        acceptedRef: branch,
        acceptedCommit: commit,
        acceptedAt: expect.any(String),
        acceptedRefState: "present",
      });
      expect(byId(accepted, next.id)).toMatchObject({
        acceptedRef: nextBranch,
        acceptedAt: expect.any(String),
        acceptedRefState: "present",
      });
      const cleared = { acceptedRef: null, acceptedCommit: null, acceptedAt: null };
      expect(await fixture.checkedUndo("undo-1")).toBe("done");
      expect(
        byId(await client.devWorkspace.tasks.get({ taskId: task.id }), candidate.id),
      ).toMatchObject(cleared);
      expect(branches()).toBe(nextBranch);
      expect(await fixture.checkedUndo("undo-next", next.id)).toBe("done");
      expect(branches()).toBe("");
      expect(git("for-each-ref", "refs/heads/rakazo")).toBe("");
    });

    it("keeps the name of a saved accept whose branch disappeared after another edit supersedes it", async () => {
      const fixture = await acceptFixture("accept-pending-superseded");
      const { client, git, task, candidate, branch, branches } = fixture;
      const commit = (await fixture.accept("accept-1")).activeCandidate!.acceptedCommit!;
      git("update-ref", "-d", branch);
      const writeLate = await fixture.heldWrite();

      await client.devWorkspace.workspace.applyEdit({
        taskId: task.id,
        planVersion: 1,
        workspaceGeneration: 1,
        operationKey: "edit-2",
        path: "src/formatter.mjs",
        content: "export const formatSize = (bytes) => String(bytes);\n",
      });
      await expect(fixture.accept("accept-2")).rejects.toThrow(/current change/);
      expect(await fixture.row()).toMatchObject({
        acceptedRef: branch,
        acceptedCommit: commit,
      });
      const read = await client.devWorkspace.tasks.get({ taskId: task.id });
      expect(read.candidates.find((item) => item.id === candidate.id)).toMatchObject({
        acceptedRef: branch,
        acceptedRefState: "gone",
      });
      expect(branches()).toBe("");

      expect(writeLate()).toBe("late write landed");
      const late = await client.devWorkspace.tasks.get({ taskId: task.id });
      expect(late.candidates.find((item) => item.id === candidate.id)).toMatchObject({
        acceptedRef: branch,
        acceptedAt: expect.any(String),
        acceptedRefState: "present",
      });
      expect(await fixture.checkedUndo("undo-1")).toBe("done");
      expect(branches()).toBe("");
    });

    it("leaves an accepted branch that a paused rebase in another checkout will update", async () => {
      const fixture = await acceptFixture("accept-update-refs");
      const { client, repoPath, git, task, branch, observe } = fixture;
      const commit = (await fixture.accept("accept-1")).activeCandidate!.acceptedCommit!;
      await observe("accepted");
      writeFileSync(
        path.join(repoPath, "src/formatter.mjs"),
        "export const formatSize = String;\n",
      );
      git("commit", "-qam", "A competing change");
      await observe("the person committed a competing change on main");
      const topic = path.join(rootTmp, "accept-update-refs-topic");
      git("worktree", "add", "-q", "-b", "topic", topic, branch);
      const inTopic = (...args: string[]) =>
        execFileSync("git", args, { cwd: topic, env: gitEnv, encoding: "utf8", stdio: "pipe" });
      inTopic("commit", "-q", "--allow-empty", "-m", "Built on the accepted change");
      await observe("the person built a topic on the accepted branch");
      expect(() => inTopic("rebase", "-q", "--update-refs", "main")).toThrow();
      await observe("the topic's rebase stopped at a conflict");

      const undoRefusal = await fixture.checkedUndo("undo-1");
      expect(undoRefusal).toContain('A rebase, "git am" or bisect is in progress');
      expect(undoRefusal).not.toContain("git branch -D");
      await observe("undo during the rebase");
      expect(git("rev-parse", branch)).toBe(commit);
      expect(
        (await client.devWorkspace.tasks.get({ taskId: task.id })).activeCandidate,
      ).toMatchObject({ acceptedRef: branch, acceptedCommit: commit, acceptedRefState: "present" });

      writeFileSync(path.join(topic, "src/formatter.mjs"), "export const formatSize = Number;\n");
      inTopic("add", "src/formatter.mjs");
      inTopic("-c", "core.editor=true", "rebase", "--continue");
      await observe("the rebase finished");
      expect(git("rev-parse", `${branch}^`)).toBe(git("rev-parse", "main"));
    });

    it("does nothing for an accept or undo replayed out of order", async () => {
      const fixture = await acceptFixture("accept-replays");
      const { client, task, candidate, branch, branches } = fixture;

      await fixture.accept("accept-1");
      await fixture.undo("undo-1");
      expect((await fixture.accept("accept-1")).acceptedRef).toBeNull();
      expect(branches()).toBe("");

      await fixture.accept("accept-2");
      expect((await fixture.undo("undo-1")).acceptedRef).toBe(branch);
      expect(branches()).toBe(branch);

      await expect(fixture.undo("accept-2")).rejects.toThrow(/already used/);

      fixture.git("update-ref", "-d", branch);
      const merged = await client.devWorkspace.tasks.get({ taskId: task.id });
      expect(merged.acceptedRef).toBe(branch);
      expect(merged.activeCandidate?.acceptedRefState).toBe("gone");
      const [listed] = await client.devWorkspace.tasks.list({ projectId: fixture.project.id });
      expect(listed!.acceptedRef).toBe(branch);
      expect((await fixture.accept("accept-3")).activeCandidate?.acceptedRefState).toBe("present");
      expect(branches()).toBe(branch);
      const next = await client.devWorkspace.workspace.applyEdit({
        taskId: task.id,
        planVersion: 1,
        workspaceGeneration: 1,
        operationKey: "edit-2",
        path: "src/formatter.mjs",
        content: "export const formatSize = (bytes) => bytes;\n",
      });
      await expect(
        client.devWorkspace.candidates.accept({
          taskId: task.id,
          candidateId: next.id,
          operationKey: "accept-2",
        }),
      ).rejects.toThrow(/already used/);
      expect(branches()).toBe(branch);
      expect(candidate.id).not.toBe(next.id);
    });

    it("undoes only the acceptance the person saw, not a later one of the same change", async () => {
      const fixture = await acceptFixture("undo-lands-late");
      const { client, task, candidate, branch, branches } = fixture;
      const undo = (operationKey: string, expectedAcceptedAt: string | null) =>
        client.devWorkspace.candidates.undoAccept({
          taskId: task.id,
          candidateId: candidate.id,
          operationKey,
          expectedAcceptedAt,
        });
      const seen = (await fixture.accept("accept-1")).activeCandidate!;
      await fixture.undo("undo-1");
      const later = (await fixture.accept("accept-2")).activeCandidate!;

      await expect(undo("stale", seen.acceptedAt)).rejects.toMatchObject({ code: "CONFLICT" });
      expect(branches()).toBe(branch);
      expect((await fixture.row()).acceptedAt?.toISOString()).toBe(later.acceptedAt);

      expect((await undo("current", later.acceptedAt)).undone).toBe("deleted");
      expect((await undo("current", later.acceptedAt)).undone).toBeNull();
    });

    it("refuses to start over a task whose change was accepted or undone since the person looked", async () => {
      const fixture = await acceptFixture("start-over-after-accept");
      const { client, task, branches, branch } = fixture;
      const read = () => client.devWorkspace.tasks.get({ taskId: task.id });
      const startOver = (expectedVersion: number) =>
        client.devWorkspace.workspace.recover({
          taskId: task.id,
          action: "reset_to_base",
          operationKey: `reset:${randomUUID()}`,
          expectedVersion,
        });

      const unaccepted = await read();
      const accepted = await fixture.accept("accept");
      await expect(startOver(unaccepted.version)).rejects.toMatchObject({ code: "CONFLICT" });
      expect((await read()).activeCandidate).toEqual(accepted.activeCandidate);
      expect(branches()).toBe(branch);

      const undone = await fixture.undo("undo");
      await expect(startOver(accepted.version)).rejects.toMatchObject({ code: "CONFLICT" });
      expect((await read()).activeCandidate).toEqual(undone.activeCandidate);
    });

    it("says what each undo did after a crash between save and commit", async () => {
      const fixture = await acceptFixture("accept-failed-record");
      const { client, git, task, candidate, branch, branches } = fixture;
      const name = branch.slice("refs/heads/".length);

      const first = await fixture.accept("accept-1");
      const commit = first.activeCandidate!.acceptedCommit!;
      await runAsSystem("simulate undo saved before Git commit", () =>
        system.devTaskCandidate.update({ where: { id: candidate.id }, data: { acceptedAt: null } }),
      );
      expect(git("rev-parse", branch)).toBe(commit);
      expect((await fixture.undo("undo-0")).undone).toBe("deleted");
      expect(branches()).toBe("");

      await fixture.accept("accept-2");
      git("update-ref", "-d", branch, commit);
      const undone = await client.devWorkspace.tasks.get({ taskId: task.id });
      expect(undone.activeCandidate).toMatchObject({
        acceptedRef: branch,
        acceptedRefState: "gone",
      });
      const again = await fixture.undo("undo-2");
      expect(again.undone).toBe("already_gone");
      expect(again.activeCandidate).toMatchObject({ acceptedRef: null, acceptedAt: null });
      expect((await fixture.undo("undo-3")).undone).toBeNull();
      expect(name).toContain("add-petabyte-formatting");
    });

    it("refuses an older review that shows the change wrongly, until the agent saves a file again", async () => {
      const fixture = await acceptFixture("accept-older-review");
      const { client, git, task, branches } = fixture;
      const saveFile = (operationKey: string) =>
        client.devWorkspace.workspace.applyEdit({
          taskId: task.id,
          planVersion: 1,
          workspaceGeneration: 1,
          operationKey,
          path: 'src/say "hi".mjs',
          content: `${git("show", "main:src/formatter.mjs")}\ncopy from here is file text\n`,
        });
      const { id, patchText, changedFiles } = await saveFile("edit-2");
      const [formatter, quoted] = changedFiles as [DevCandidateFile, DevCandidateFile];
      const saveReview = (data: { patchText?: string; changedFiles: DevCandidateFile[] }) =>
        runAsSystem("save the review as an older version did", () =>
          system.devTaskCandidate.update({ where: { id }, data }),
        );
      const expectRefusal = async (operationKey: string) => {
        const saved = await fixture.row(id);
        await expect(fixture.accept(operationKey, id), operationKey).rejects.toThrow(
          /no new branch was created/,
        );
        expect(branches(), operationKey).toBe("");
        expect(await fixture.row(id), operationKey).toEqual(saved);
      };

      const unreadable = patchText.replace(/[ab](?=\/src\/formatter)/g, "c");
      await saveReview({ patchText: unreadable, changedFiles: [quoted] });
      await expectRefusal("left out, in a section that cannot be read");
      await saveReview({ patchText, changedFiles: [formatter] });
      await expectRefusal("left out");
      await saveReview({ patchText, changedFiles: [formatter, { ...quoted, path: "src/hi.mjs" }] });
      await expectRefusal("misnamed");
      const invented = { ...quoted, path: "src/no.mjs" };
      await saveReview({ patchText, changedFiles: [formatter, quoted, invented] });
      await expectRefusal("invented");
      const { treeId } = await fixture.row(id);
      const copyPatch = `${git("diff", "--find-copies", "main", treeId!)}\n`;
      expect(copyPatch).toContain("\ncopy from src/formatter.mjs\n");
      const copied = {
        ...quoted,
        status: "modified" as const,
        patch: copyPatch.replace(formatter.patch, ""),
      };
      await saveReview({ patchText: copyPatch, changedFiles: [formatter, copied] });
      await expectRefusal("copied lines missing");

      await saveReview({ patchText, changedFiles });
      const { acceptedRef } = await fixture.accept("shown in full", id);
      await saveReview({ patchText, changedFiles: [formatter] });
      expect((await fixture.accept("already accepted", id)).acceptedRef).toBe(acceptedRef);
      expect(branches()).toBe(acceptedRef);
      git("update-ref", "-d", acceptedRef!);
      await expectRefusal("saved, but stopped before its branch");
      expect((await fixture.undo("undo", id)).undone).toBe("already_gone");
      await expectRefusal("undone");

      const fresh = await saveFile("edit-3");
      const { acceptedRef: freshRef } = await fixture.accept("fresh", fresh.id);
      expect(branches()).toBe(freshRef);
      expect(git("diff", "--name-only", "-z", "main", freshRef!).split("\0")).toEqual([
        "src/formatter.mjs",
        'src/say "hi".mjs',
        "",
      ]);
    });

    it("refuses files that changed or could not be read when another writer keeps that from being saved", async () => {
      const fixture = await acceptFixture("accept-unsaved-drift");
      const { client, task, branch, branches } = fixture;
      const readTask = () =>
        runAsSystem("read the task", () =>
          system.devTask.findUniqueOrThrow({ where: { id: task.id } }),
        );
      const worktree = (await readTask()).workspacePath!;
      const formatter = path.join(worktree, "src/formatter.mjs");
      const reviewed = readFileSync(formatter, "utf8");
      const approve = (operationKey: string) =>
        client.devWorkspace.plans.approve({
          taskId: task.id,
          planVersion: 1,
          workspaceGeneration: 1,
          operation: "workspace.check",
          operationKey,
        });
      const acceptDuring = async (
        key: string,
        otherWriter: (startAccept: () => Promise<void>) => Promise<unknown>,
      ) => {
        const gate = gateGit(" status --porcelain=v1 ", "pause");
        try {
          let accepting = Promise.resolve("not started");
          await otherWriter(async () => {
            accepting = fixture.accept(key).then(() => "accepted", firstLine);
            await waitFor("accept's snapshot", gate.reached);
          });
          gate.release();
          return await accepting;
        } finally {
          gate.close();
        }
      };

      writeFileSync(formatter, "// changed outside the task\n");
      expect(
        await acceptDuring("accept-1", async (startAccept) => {
          await startAccept();
          await approve("approve-1");
        }),
      ).toMatch(/no longer match the change you reviewed/);
      expect(
        await acceptDuring("accept-2", (startAccept) =>
          withLease(db.prisma, `dev-task-writer:${task.id}`, { ttlMs: 30_000 }, startAccept),
        ),
      ).toMatch(/no longer match the change you reviewed/);

      writeFileSync(formatter, reviewed);
      expect(
        await acceptDuring("accept-3", async (startAccept) => {
          await startAccept();
          await approve("approve-2");
          rmSync(path.join(worktree, ".git"));
        }),
      ).toMatch(/could not compare the task's files/);

      expect((await readTask()).status).not.toBe("drifted");
      expect(await fixture.row()).toMatchObject({ acceptedRef: null, acceptedAt: null });
      expect(branches()).toBe("");
      expect(await fixture.accept("accept-4")).toMatchObject({
        reconciliation: { workspaceExists: false },
        activeCandidate: { acceptedRef: branch, acceptedRefState: "present" },
      });
    });

    it("treats a changed file's new mode as drift, even when another writer keeps that from being saved", async () => {
      const { taskId, candidate, client, expectPhase, formatter, taskRow } =
        await seedVerifiedTask();
      chmodSync(formatter, 0o755);
      const gate = gateGit(" status --porcelain=v1 ", "pause");
      try {
        let accepting = Promise.resolve("not started");
        await withLease(db.prisma, `dev-task-writer:${taskId}`, { ttlMs: 30_000 }, async () => {
          accepting = client.devWorkspace.candidates
            .accept({ taskId, candidateId: candidate.id, operationKey: "accept" })
            .then(() => "accepted", firstLine);
          await waitFor("accept's snapshot", gate.reached);
        });
        gate.release();
        expect(await accepting).toMatch(/no longer match the change you reviewed/);
      } finally {
        gate.close();
      }
      expect((await taskRow(taskId)).status).toBe("verified");
      await expectPhase(taskId, "drifted");
    });

    async function seedVerifiedTask() {
      const ctx = await seedChangedTask();
      const { taskId, candidate, client } = ctx;
      await ctx.recordCheck(taskId, candidate.id, "test", "passed");
      await ctx.check(taskId, candidate.id);
      await ctx.expectPhase(taskId, "verified");
      const { workspacePath } = await ctx.taskRow(taskId);
      const readThatFails = async () => {
        const gate = gateGit(" status --porcelain=v1 ", "fail");
        try {
          return await client.devWorkspace.tasks.get({ taskId });
        } finally {
          gate.close();
        }
      };
      return { ...ctx, formatter: path.join(workspacePath!, "src/formatter.mjs"), readThatFails };
    }

    it("hides passed checks while a task's files cannot be read, and restores them on a match", async () => {
      const ctx = await seedVerifiedTask();
      const { taskId, candidate, client, readThatFails, signalsDuring } = ctx;
      const read = () => client.devWorkspace.tasks.get({ taskId });
      const { grants } = await read();

      expect(await signalsDuring(taskId, readThatFails)).toEqual([["projects", "drifted"]]);
      expect(await readThatFails()).toMatchObject({
        phase: "drifted",
        approvedPlanVersion: 1,
        grants,
        interruptionReason: expect.stringContaining("could not read"),
        reconciliation: {
          driftDetected: true,
          currentTreeDigest: null,
          interruptionReason: expect.stringContaining("could not read"),
        },
      });
      expect(await ctx.listed(taskId)).toBe("drifted");

      expect(await signalsDuring(taskId, read)).toEqual([["projects", "verified"]]);
      await ctx.expectPhase(taskId, "verified");

      await readThatFails();
      expect(await signalsDuring(taskId, () => ctx.check(taskId, candidate.id))).toEqual([
        ["projects", "review"],
        ["projects", "verified"],
      ]);

      await readThatFails();
      await runAsSystem("save the reason as older releases did", () =>
        system.devTask.update({
          where: { id: taskId },
          data: {
            interruptionReason:
              "Rakazo could not read the workspace files, so it cannot tell whether they changed. The next read compares them again. If they still match, the passed checks count again.",
          },
        }),
      );
      await ctx.expectPhase(taskId, "verified");
    });

    it("keeps passed checks withdrawn once a read finds changed files, even after the change is undone", async () => {
      const longerThanGitOutputLimit = "x".repeat(9_000_000);
      for (const changedContent of ["// changed by hand\n", longerThanGitOutputLimit]) {
        const { taskId, expectPhase, formatter, readThatFails } = await seedVerifiedTask();
        await readThatFails();
        writeFileSync(formatter, changedContent);
        await expectPhase(taskId, "drifted");
        await readThatFails();
        await expectPhase(taskId, "drifted");

        writeFileSync(formatter, cleanEdit);
        await expectPhase(taskId, "changed");
        await readThatFails();
        await expectPhase(taskId, "changed");
      }
    });

    it("keeps passed checks withdrawn when overlapping reads disagree, whichever saves last", async () => {
      const changed = "// changed by hand\n";
      for (const [seenByPausedRead, seenByOtherRead] of [
        [cleanEdit, changed],
        [changed, cleanEdit],
      ] as const) {
        const { taskId, client, expectPhase, formatter, listed, readThatFails } =
          await seedVerifiedTask();
        await readThatFails();
        writeFileSync(formatter, seenByPausedRead);
        const gate = gateGit(" write-tree ", "pause");
        try {
          const pausedRead = client.devWorkspace.tasks.get({ taskId });
          await waitFor("the paused read's last Git command", gate.reached);
          writeFileSync(formatter, seenByOtherRead);
          await client.devWorkspace.tasks.get({ taskId });
          gate.release();
          await pausedRead;
        } finally {
          gate.close();
        }
        expect(await listed(taskId)).toBe("drifted");
        writeFileSync(formatter, cleanEdit);
        await expectPhase(taskId, "changed");
      }
    });

    it("does not restore passed checks that a revised plan or a new file mode outdated", async () => {
      for (const namedChecks of [[], ["patch-whitespace"]]) {
        const { taskId, savePlan, approve, expectPhase, readThatFails } = await seedVerifiedTask();
        await readThatFails();
        await savePlan(taskId, namedChecks);
        await approve(taskId, "workspace.check", 2);
        await expectPhase(taskId, "changed");
      }

      const { taskId, candidate, expectPhase, formatter, readThatFails } = await seedVerifiedTask();
      await runAsSystem("drop the tree ID, which older releases did not record", () =>
        system.devTaskCandidate.update({ where: { id: candidate.id }, data: { treeId: null } }),
      );
      await readThatFails();
      chmodSync(formatter, 0o755);
      await expectPhase(taskId, "changed");
    });

    it("restores passed checks, and saves no second change, when unchanged files are captured", async () => {
      const { taskId, candidate, client, editOnDisk, readThatFails } = await seedVerifiedTask();
      const capture = () =>
        client.devWorkspace.workspace.recover({
          taskId,
          action: "capture_drift",
          operationKey: `capture:${randomUUID()}`,
        });
      await readThatFails();
      expect(await capture()).toMatchObject({ phase: "verified", activeCandidateId: candidate.id });

      await editOnDisk(taskId);
      const captured = await capture();
      expect(captured.phase).toBe("changed");
      expect(captured.activeCandidateId).not.toBe(candidate.id);
    });

    it("leaves an accepted task and a reset task alone when an old tab captures their files", async () => {
      const { repoPath } = createTempRepo(rootTmp, "old-tab");
      const { taskId, candidate, client } = await seedChangedTask({ workspaceRoots: [repoPath] });
      const recover = (action: DevRecoveryAction) =>
        client.devWorkspace.workspace.recover({
          taskId,
          action,
          operationKey: `${action}:${randomUUID()}`,
        });
      const { activeCandidate: accepted } = await client.devWorkspace.candidates.accept({
        taskId,
        candidateId: candidate.id,
        operationKey: "accept",
      });
      expect(await recover("capture_drift")).toMatchObject({
        phase: "accepted",
        activeCandidate: accepted,
      });

      await recover("reset_to_base");
      expect(await recover("capture_drift")).toMatchObject({ phase: "new", activeCandidate: null });
    });

    it.each([
      { stopped: "before its write", pauseAt: " check-ignore ", saveFails: false },
      {
        stopped: "after its write, when the save then fails",
        pauseAt: " add -f -- src/stopped.mjs ",
        saveFails: true,
      },
    ])("keeps a run's edit out of the task's files when stopped $stopped", async (stop) => {
      const { ownerActor, client, createTask, savePlan, approve, edit, send, taskRow } =
        await seedTaskList();
      const taskId = await createTask("Label petabyte sizes");
      await savePlan(taskId);
      await approve(taskId, "workspace.write");
      await send(taskId, "Go ahead.");
      const { threadId } = await taskRow(taskId);
      const run = await newestRun(threadId);
      const executor = createRunExecutor({
        prisma: db.prisma,
        events,
        runtime: {
          describe: () => ({
            id: "writing-runtime",
            contractVersion: "1.0.0",
            adapterVersion: "1.0.0",
            capabilities: { scripted: false, streaming: true, compaction: false, tools: true },
          }),
          async *run(request: AgentRunRequest): AsyncIterable<AgentRuntimeEvent> {
            await request.executeTool!(
              "workspace_write_file",
              { path: "src/stopped.mjs", content: "// stopped\n" },
              "write-1",
            );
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
      const gate = gateGit(stop.pauseAt, "pause");
      try {
        const turn = runAsTenant(ownerActor, () => executor.continueRun(run.id, "test-worker"));
        await waitFor("the run's edit", gate.reached);
        await runAsSystem("the person presses Stop", () =>
          system.run.update({
            where: { id: run.id },
            data: { status: "cancelled", completedAt: new Date() },
          }),
        );
        if (stop.saveFails) gateGit(" diff --cached ", "fail");
        gate.release();
        await turn;
      } finally {
        gate.close();
      }
      await pollUntil(
        async () => (await heldLeases(db.prisma, [`dev-task-writer:${taskId}`])).size === 0,
        { intervalMs: 20, timeoutMs: 10_000, waitingFor: "the stopped edit to let go of the task" },
      );
      const saved = await edit(taskId, 1, "// next\n", "next.mjs");
      expect(saved).toMatchObject({ sequence: 1, changedFiles: [{ path: "src/next.mjs" }] });
      expect((await client.devWorkspace.tasks.get({ taskId })).phase).toBe("changed");
    });

    it("puts the file back when the database fails as an edit writes it", async () => {
      const { ownerActor, taskId, edit, taskRow } = await seedChangedTask();
      const { workspacePath } = await taskRow(taskId);
      const file = path.join(workspacePath!, "src/unsaved.mjs");
      let failed = false;
      const prisma = new Proxy(db.prisma, {
        get(target, prop, receiver) {
          const value = Reflect.get(target, prop, receiver);
          if (prop !== "$transaction") return value;
          return async (...args: unknown[]) => {
            const result = await value.apply(target, args);
            if (failed || !existsSync(file)) return result;
            failed = true;
            throw new Error("Commit failed");
          };
        },
      });
      await expect(
        runAsTenant(ownerActor, () =>
          applyApprovedTaskEdit(
            { prisma, events, config: { authorizedRoots: [rootsDir], stateDir } },
            ownerActor,
            {
              taskId,
              planVersion: 1,
              workspaceGeneration: 1,
              operationKey: "unsaved-edit",
              run: null,
              path: "src/unsaved.mjs",
              content: "// unsaved\n",
            },
          ),
        ),
      ).rejects.toThrow("Commit failed");
      expect(existsSync(file)).toBe(false);
      await edit(taskId, 1, "// next\n", "next.mjs");
    });

    it("keeps a stalled edit out of the files of the writer that took over", async () => {
      const { repoPath } = createTempRepo(rootTmp, "stalled-edit");
      const { ownerActor, client, taskId, edit } = await seedChangedTask({
        workspaceRoots: [repoPath],
      });
      const gate = gateGit(" check-ignore ", "pause");
      try {
        const stalled = runAsTenant(ownerActor, () =>
          applyApprovedTaskEdit(shortLease(repoPath), ownerActor, {
            taskId,
            planVersion: 1,
            workspaceGeneration: 1,
            operationKey: "stalled-edit",
            run: null,
            path: "src/stalled.mjs",
            content: "// stalled\n",
          }),
        ).then(() => "done", firstLine);
        await waitFor("the first edit", gate.reached);
        await loseLease(taskId);
        expect(await stalled).toMatch(/lease expired/);
        await client.devWorkspace.workspace.recover({
          taskId,
          action: "clear_interruption",
          operationKey: "clear-1",
        });
        gate.release();
        await waitFor("the stalled edit to go on", () => !gate.running());
      } finally {
        gate.close();
      }
      const saved = await edit(taskId, 1, "// second\n", "second.mjs");
      expect(saved.changedFiles.map((file) => file.path)).not.toContain("src/stalled.mjs");
    });

    it("stops a stalled accept that wakes after another holder accepted and undid the change", async () => {
      const fixture = await acceptFixture("accept-stalled-create");
      const { task, candidate, observe } = fixture;
      const gate = gateBranchWrite("pause");
      try {
        const stalled = runAsTenant(fixture.ownerActor, () =>
          acceptDevTaskCandidate(shortLease(fixture.repoPath), fixture.ownerActor, {
            taskId: task.id,
            candidateId: candidate.id,
            operationKey: "accept-1",
          }),
        ).then(() => "done", firstLine);
        await waitFor("accept's branch write", gate.reached);
        await loseLease(task.id);
        expect(await stalled).toMatch(/lease expired/);
        await fixture.accept("accept-2");
        expect((await fixture.undo("undo-2")).undone).toBe("deleted");
        expect(fixture.branches()).toBe("");
        gate.release();
        await waitFor("the stalled branch write to stop", () => !gate.running());
      } finally {
        gate.close();
      }
      await observe("the stalled accept woke after accept and undo");
      expect(fixture.branches()).toBe("");
    });

    it("stops a stalled undo that wakes after another holder undid and reaccepted the change", async () => {
      const fixture = await acceptFixture("accept-stalled-undo");
      const { task, candidate, branch, git } = fixture;
      const commit = (await fixture.accept("accept-1")).activeCandidate!.acceptedCommit!;
      const gate = gateGit(" update-ref --no-deref --stdin", "pause");
      try {
        const stalled = runAsTenant(fixture.ownerActor, () =>
          undoDevTaskAccept(shortLease(fixture.repoPath), fixture.ownerActor, {
            taskId: task.id,
            candidateId: candidate.id,
            operationKey: "undo-1",
          }),
        ).then(() => "done", firstLine);
        await waitFor("undo's delete", gate.reached);
        await loseLease(task.id);
        expect(await stalled).toMatch(/lease expired/);
        expect((await fixture.undo("undo-2")).undone).toBe("deleted");
        await fixture.accept("accept-2");
        gate.release();
        await waitFor("the stalled delete to stop", () => !gate.running());
      } finally {
        gate.close();
      }
      await fixture.check("the stalled undo woke after reaccept");
      expect(git("rev-parse", branch)).toBe(commit);
      const read = await fixture.client.devWorkspace.tasks.get({ taskId: task.id });
      expect(read.activeCandidate?.acceptedRefState).toBe("present");
    });

    for (const change of ["recreates it", "expires its log"]) {
      it(`undoes a branch at its recorded commit when the person ${change} as undo starts`, async () => {
        const fixture = await acceptFixture(`accept-undo-${change.replaceAll(" ", "-")}`);
        const { git, branch } = fixture;
        const name = branch.slice("refs/heads/".length);
        const commit = (await fixture.accept("accept-1")).activeCandidate!.acceptedCommit!;
        const gate = gateGit(" update-ref --no-deref --stdin", "pause");
        try {
          const undo = fixture.undo("undo-1");
          await waitFor("undo's delete", gate.reached);
          if (change === "recreates it") {
            git("branch", "-D", name);
            git("branch", name, commit);
          } else {
            git("reflog", "expire", "--expire=all", branch);
          }
          expect(git("rev-parse", branch)).toBe(commit);
          gate.release();
          expect((await undo).undone).toBe("deleted");
        } finally {
          gate.close();
        }
        expect(fixture.branches()).toBe("");
        await fixture.check("undo");
      });
    }

    it("leaves a branch the person renamed or copied under rakazo/ to them", async () => {
      for (const how of ["-m", "-c"]) {
        const fixture = await acceptFixture(`accept-alias${how}`);
        const { git, branch } = fixture;
        const commit = (await fixture.accept("accept-1")).activeCandidate!.acceptedCommit!;
        git("branch", how, branch.slice("refs/heads/".length), "rakazo/reviewed");
        const read = await fixture.client.devWorkspace.tasks.get({ taskId: fixture.task.id });
        const renamed = how === "-m";
        expect(read.activeCandidate?.acceptedRefState, how).toBe(renamed ? "gone" : "present");
        await fixture.check(`git branch ${how}`);
        const undone = await fixture.undo("undo-1");
        expect(undone.undone, how).toBe(renamed ? "already_gone" : "deleted");
        expect(fixture.branches(), how).toBe("refs/heads/rakazo/reviewed");
        expect(git("rev-parse", "rakazo/reviewed"), how).toBe(commit);
        await fixture.check(`undo after git branch ${how}`);
      }
    });

    it("refuses a name the person's branch holds before the first accept, and accepts once it is free", async () => {
      const fixture = await acceptFixture("accept-occupied");
      const { git, branch, head } = fixture;
      const name = branch.slice("refs/heads/".length);
      git("branch", name, "main");
      await expect(fixture.accept("accept-1")).rejects.toThrow(`Branch "${name}" is in the way`);
      expect(git("rev-parse", branch)).toBe(head);
      expect(await fixture.row()).toMatchObject({
        acceptedRef: null,
        acceptedCommit: null,
        acceptedAt: null,
      });
      await fixture.check("the refused accept");
      git("branch", "-m", name, "kept");
      await fixture.accept("accept-1");
      expect(fixture.branches()).toBe("");
      expect((await fixture.accept("accept-2")).activeCandidate).toMatchObject({
        acceptedRef: branch,
        acceptedRefState: "present",
      });
      expect(git("rev-parse", "kept")).toBe(head);
    });

    it("refuses a branch in a differently cased Rakazo/ folder before writing anything", async () => {
      const fixture = await acceptFixture("accept-case-folder");
      fixture.git("branch", "Rakazo/keep", "main");
      await expect(fixture.accept("accept-1")).rejects.toThrow(
        'Branch "Rakazo/keep" is in the way',
      );
      expect(fixture.git("for-each-ref", "refs/heads/rakazo")).toBe("");
      expect(fixture.git("for-each-ref", "--format=%(refname)", "refs/heads/Rakazo")).toBe(
        "refs/heads/Rakazo/keep",
      );
    });

    it("cancels repository access checks without withdrawing grants when the lease signal aborts", async () => {
      const fixture = await acceptFixture("accept-auth-abort");
      const grantsBefore = (
        await fixture.client.devWorkspace.tasks.get({ taskId: fixture.task.id })
      ).grants.map((grant) => grant.status);
      const controller = new AbortController();
      controller.abort(new Error("lease aborted"));
      await expect(
        runAsTenant(fixture.ownerActor, () =>
          assertAuthorizedDevTask({ prisma: db.prisma }, fixture.ownerActor, fixture.task.id, {
            authorizedRoots: [fixture.repoPath],
            signal: controller.signal,
          }),
        ),
      ).rejects.toThrow("lease aborted");
      const grantsAfter = (
        await fixture.client.devWorkspace.tasks.get({ taskId: fixture.task.id })
      ).grants.map((grant) => grant.status);
      expect(grantsAfter).toEqual(grantsBefore);
    });

    it("refuses the second of two changes whose names clash, whatever the person does to the branch", async () => {
      const token = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 8);
      const pairs: Array<[string, string]> = [];
      const seen = new Map<string, string>();
      for (let n = 0; pairs.length < 2; n += 1) {
        const id = `cclash${n.toString(36)}`;
        const other = seen.get(token(id));
        if (other) pairs.push([other, id]);
        else seen.set(token(id), id);
      }
      for (const [index, second] of ["never recorded", "recorded first"].entries()) {
        const [first, clashing] = pairs[index]!;
        const fixture = await acceptFixture(`accept-clash-${index}`);
        const other = await fixture.addTask(
          "Add petabyte formatting",
          "export const formatSize = String;\n",
        );
        const giveId = (from: string, to: string, taskId: string) =>
          runAsSystem("give a change a chosen id", async () => {
            await system.devTaskCandidate.update({ where: { id: from }, data: { id: to } });
            await system.devTask.update({ where: { id: taskId }, data: { activeCandidateId: to } });
          });
        await giveId(fixture.candidate.id, first, fixture.task.id);
        await giveId(other.candidate.id, clashing, other.task.id);
        const name = acceptedBranch("add-petabyte-formatting", first);
        expect(acceptedBranch("add-petabyte-formatting", clashing)).toBe(name);
        const acceptSecond = (key: string) => fixture.accept(key, clashing, other.task.id);
        if (second === "recorded first") {
          await acceptSecond("accept-b0");
          fixture.git("update-ref", "-d", name);
          expect((await fixture.row(clashing)).acceptedRef).toBe(name);
        }

        const branchShort = name.slice("refs/heads/".length);
        const occupiedMessage = `Branch "${branchShort}" is in the way, so nothing was accepted. Rename it, then accept again.`;
        await fixture.accept("accept-a", first);
        await expect(acceptSecond("accept-b"), second).rejects.toThrow(occupiedMessage);
        await fixture.check(`${second}: the second change was refused`);
        fixture.git("reflog", "expire", "--expire=all", name);
        await fixture.check(`${second}: the person expired the branch's log`);
        fixture.git("branch", "-D", branchShort);
        fixture.git("branch", branchShort, "main");
        await expect(acceptSecond("accept-b2"), second).rejects.toThrow(occupiedMessage);
        await fixture.check(
          `${second}: the second change was refused after the person replaced the branch`,
        );
      }
    });

    it("tells a caller from another Space nothing about a task, whether or not it is busy", async () => {
      const fixture = await acceptFixture("accept-stranger");
      await fixture.accept("accept-1");
      const { ownerActor: stranger } = await seedSpaceAndBot();
      const client = makeClient(stranger, { workspaceRoots: [fixture.repoPath] });
      const undo = (taskId: string) =>
        client.devWorkspace.candidates
          .undoAccept({
            taskId,
            candidateId: fixture.candidate.id,
            operationKey: `stranger-${randomUUID()}`,
          })
          .then(() => "done", firstLine);
      const both = async () => [await undo(fixture.task.id), await undo("no-such-task")];
      const idle = await both();
      const lease = `dev-task-writer:${fixture.task.id}`;
      const busy = await withLease(db.prisma, lease, { ttlMs: 30_000 }, both);
      expect([...idle, ...busy]).toEqual(Array(4).fill("Resource not found"));
      expect(fixture.branches()).toBe(fixture.branch);
    });

    it("lets reads of a task with a recreated branch leave the writer lease to undo", async () => {
      const fixture = await acceptFixture("accept-pending-reads");
      const commit = (await fixture.accept("accept-1")).activeCandidate!.acceptedCommit!;
      await fixture.undo("undo-1");
      fixture.git("branch", fixture.branch.slice("refs/heads/".length), commit);
      const reads = Promise.all(
        Array.from({ length: 12 }, () =>
          fixture.client.devWorkspace.tasks.get({ taskId: fixture.task.id }),
        ),
      );
      const undone = await fixture.undo("undo-2");
      await reads;
      expect(undone.undone).toBe("deleted");
      expect(fixture.branches()).toBe("");
    }, 120_000);

    it("runs no program from the repository's config to accept, read or undo", async () => {
      const fixture = await acceptFixture("accept-config-programs");
      const { git, branch, task } = fixture;
      const marker = path.join(rootTmp, "accept-config-programs-ran");
      const program = path.join(rootTmp, "accept-config-programs.sh");
      writeFileSync(program, `#!/bin/sh\necho "$*" >> '${marker}'\nexit 1\n`, { mode: 0o755 });
      git("config", "log.showSignature", "true");
      git("config", "gpg.program", program);
      git("config", "commit.gpgSign", "true");
      const commit = (await fixture.accept("accept-1")).activeCandidate!.acceptedCommit!;
      const signed = execFileSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], {
        cwd: fixture.repoPath,
        env: gitEnv,
        encoding: "utf8",
        input: `tree ${git("rev-parse", `${commit}^{tree}`)}\nparent ${commit}\nauthor t <t@e> 1 +0000\ncommitter t <t@e> 1 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n abc\n -----END PGP SIGNATURE-----\n\nsigned follow-up\n`,
      }).trim();
      git("update-ref", "-m", "commit: signed follow-up", branch, signed);
      const read = await fixture.client.devWorkspace.tasks.get({ taskId: task.id });
      expect(read.activeCandidate).toMatchObject({
        acceptedRefState: "moved",
        acceptedAt: expect.any(String),
      });
      await expect(fixture.undo("undo-1")).rejects.toThrow("has moved");
      git("update-ref", branch, commit);
      expect((await fixture.undo("undo-2")).undone).toBe("deleted");
      await fixture.accept("accept-2");
      expect(existsSync(marker) ? readFileSync(marker, "utf8") : "nothing ran").toBe("nothing ran");
    });

    it("refuses, naming it, a change made in a sparse checkout", async () => {
      const { ownerActor, bot } = await seedSpaceAndBot();
      const { repoPath } = createTempRepo(rootTmp, "accept-sparse");
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: repoPath, env: gitEnv, encoding: "utf8" }).trim();
      mkdirSync(path.join(repoPath, "docs"));
      writeFileSync(path.join(repoPath, "docs/readme.md"), "# Sample\n");
      git("add", "docs");
      git("commit", "-q", "-m", "Add docs");
      git("sparse-checkout", "set", "--cone", "src");
      const client = makeClient(ownerActor, { workspaceRoots: [repoPath] });
      const [repository] = (await client.devWorkspace.capabilities()).authorizedRepositories;
      const project = await client.devWorkspace.projects.create({
        name: "accept-sparse",
        repositoryKey: repository!.repositoryKey,
      });
      await expect(
        startAcceptTask(client, project.id, bot.id, "Add petabyte formatting"),
      ).rejects.toThrow(/drift/i);
      const [task] = await client.devWorkspace.tasks.list({ projectId: project.id });
      await client.devWorkspace.workspace.recover({
        taskId: task!.id,
        action: "capture_drift",
        operationKey: "capture",
      });
      const candidate = await client.devWorkspace.workspace.applyEdit({
        taskId: task!.id,
        planVersion: 1,
        workspaceGeneration: 1,
        operationKey: "edit-2",
        path: "src/formatter.mjs",
        content: "export const formatSize = String;\n",
      });
      await expect(
        client.devWorkspace.candidates.accept({
          taskId: task!.id,
          candidateId: candidate.id,
          operationKey: "accept-1",
        }),
      ).rejects.toThrow(/sparse checkout/);
      expect(git("for-each-ref", "refs/heads/rakazo/")).toBe("");
    });

    for (const change of ["commit on it", "expire its log"]) {
      it(`keeps one name for a change whose saved branch the person changed (${change})`, async () => {
        const fixture = await acceptFixture(`accept-retry-${change.replaceAll(" ", "-")}`);
        const { git, observe, check } = fixture;
        await fixture.accept("accept-1");
        await observe("accept saved and made the branch");
        const branch = lines(fixture.branches())[0]!;
        if (change === "commit on it") {
          git("switch", "-q", branch.slice("refs/heads/".length));
          git("commit", "-q", "--allow-empty", "-m", "their follow-up");
          git("switch", "-q", "main");
        } else {
          git("reflog", "expire", "--expire=all", branch);
        }
        const theirs = git("rev-parse", branch);
        await observe(`the person's ${change}`);
        await check("a read of the task");
        await withoutLoss(fixture.repoPath, git, () => fixture.accept("accept-2"));
        await check("accept with a fresh key");
        await fixture.checkedUndo("undo-1");
        await check("undo");
        expect(fixture.branches()).toBe(change === "commit on it" ? branch : "");
        if (change === "commit on it") expect(git("rev-parse", branch)).toBe(theirs);
      });
    }

    it("gives two tasks with one title different branches", async () => {
      const fixture = await acceptFixture("accept-same-title");
      const { observe, check } = fixture;
      const gate = gateBranchWrite("fail");
      try {
        await expect(fixture.accept("accept-1")).rejects.toThrow();
        expect(gate.reached()).toBe(true);
      } finally {
        gate.close();
      }
      expect(fixture.branches()).toBe("");
      await observe("the first task's accept stopped before its branch");
      const second = await fixture.addTask(
        "Add petabyte formatting",
        "export const formatSize = String;\n",
      );
      await observe("a second task with the same title made its change");
      await fixture.accept("accept-a", second.candidate.id, second.task.id);
      await observe("the second task's change was accepted");
      await check("a read of both tasks");
      expect(lines(fixture.branches())).toHaveLength(1);
    });

    it("holds the accept invariants after each interrupted accept and what comes next", async () => {
      type Fixture = Awaited<ReturnType<typeof acceptFixture>>;
      const edit = (f: Fixture) =>
        f.client.devWorkspace.workspace.applyEdit({
          taskId: f.task.id,
          planVersion: 1,
          workspaceGeneration: 1,
          operationKey: "edit-2",
          path: "src/formatter.mjs",
          content: "export const formatSize = (bytes) => String(bytes);\n",
        });
      const failing = async (f: Fixture, allowed: string) => {
        const restore = await failCandidateWrites(f.candidate.id, allowed);
        try {
          await expect(f.accept("accept-1")).rejects.toThrow();
        } finally {
          await restore();
        }
      };
      const interruptions: Record<string, (f: Fixture) => Promise<void>> = {
        "failed save aborts Git": async (f) => {
          await failing(f, '"acceptedRef" IS NULL');
          expect(f.branches()).toBe("");
        },
        "accept saved and branch absent": async (f) => {
          const accepted = await f.accept("accept-1");
          f.git("update-ref", "-d", accepted.activeCandidate!.acceptedRef!);
          expect(f.branches()).toBe("");
        },
        "undo saved and branch present": async (f) => {
          await f.accept("accept-1");
          await runAsSystem("simulate undo saved before Git commit", () =>
            system.devTaskCandidate.update({
              where: { id: f.candidate.id },
              data: { acceptedAt: null },
            }),
          );
          expect(f.branches()).not.toBe("");
        },
      };
      const nextSteps: Record<string, (f: Fixture) => Promise<string>> = {
        read: async (f) => {
          await f.check("the read");
          return "read";
        },
        "same key": (f) => withoutLoss(f.repoPath, f.git, () => f.accept("accept-1")),
        "fresh key": (f) => withoutLoss(f.repoPath, f.git, () => f.accept("accept-2")),
        undo: (f) => f.checkedUndo("undo-1"),
        "approved edit": (f) => withoutLoss(f.repoPath, f.git, () => edit(f)),
        "reset to base": (f) =>
          withoutLoss(f.repoPath, f.git, () =>
            f.client.devWorkspace.workspace.recover({
              taskId: f.task.id,
              action: "reset_to_base",
              operationKey: "reset",
            }),
          ),
        archive: (f) =>
          withoutLoss(f.repoPath, f.git, () =>
            f.client.devWorkspace.tasks.archive({ taskId: f.task.id, archived: true }),
          ),
        "edit while an accept waits": async (f) => {
          await withLease(db.prisma, `dev-task-writer:${f.task.id}`, { ttlMs: 30_000 }, () =>
            expect(f.accept("accept-2")).rejects.toThrow(/already in progress/),
          );
          return withoutLoss(f.repoPath, f.git, () => edit(f));
        },
      };
      let cell = 0;
      for (const [interruption, interrupt] of Object.entries(interruptions)) {
        for (const [label, next] of Object.entries(nextSteps)) {
          cell += 1;
          const f = await acceptFixture(`accept-matrix-${cell}`);
          const at = `${interruption}, then ${label}`;
          await interrupt(f);
          const writeLate = await f.heldWrite();
          await f.observe(`${interruption}`);
          await next(f);
          await f.observe(at);
          await f.check(`${at}, then a read`);
          writeLate();
          await f.check(`${at}, then a late write`);
          await f.checkedUndo("undo-2");
          await f.check(`${at}, then undo`);
        }
      }
    }, 600_000);

    const optInWalkSeeds = (process.env.ACCEPT_WALK_SEEDS ?? "")
      .split(",")
      .filter(Boolean)
      .map(Number);
    for (const seed of optInWalkSeeds) {
      it(`holds the accept invariants over a seeded walk of two tasks with one title (seed ${seed})`, async () => {
        const total = Number(process.env.ACCEPT_WALK_STEPS ?? 300);
        let state = seed >>> 0;
        const random = () => {
          state = (state + 0x6d2b79f5) >>> 0;
          let t = state;
          t = Math.imul(t ^ (t >>> 15), t | 1);
          t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
          return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
        const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
        const fixture = await acceptFixture(`accept-walk-${seed}`);
        const { client, git, repoPath } = fixture;
        const second = await fixture.addTask(
          "Add petabyte formatting",
          "export const formatSize = String;\n",
        );
        const taskIds = [fixture.task.id, second.task.id];
        const titles = [
          "Add petabyte formatting",
          "Add petabyte formatting!",
          "Format sizes",
          "add PETABYTE formatting",
        ];
        let counter = 0;
        const fresh = (prefix: string) => {
          counter += 1;
          return `${prefix}-${counter}`;
        };
        const recorded = new Map<string, { ref: string; commit: string; candidateId: string }>();
        const used: Array<{
          taskId: string;
          candidateId: string;
          action: "accept" | "undo";
          key: string;
        }> = [];
        const renamed: Array<{ from: string; to: string }> = [];
        const taskRow = (id: string) =>
          runAsSystem("walk", () => system.devTask.findUniqueOrThrow({ where: { id } }));
        const candidateRows = () =>
          runAsSystem("walk", () =>
            system.devTaskCandidate.findMany({ where: { taskId: { in: taskIds } } }),
          );
        const rakazoBranches = () =>
          lines(git("for-each-ref", "--format=%(refname)", "refs/heads/rakazo/"));
        const branchName = (ref: string) => ref.slice("refs/heads/".length);
        const person = (...args: string[]) => {
          try {
            git(...args);
            return `git ${args.join(" ")}`;
          } catch (error) {
            return `git ${args.join(" ")}: ${firstLine(error)}`;
          }
        };

        const chooseCandidate = async (taskId: string) => {
          const { activeCandidateId } = await taskRow(taskId);
          const ids = (await candidateRows()).filter((row) => row.taskId === taskId);
          if (activeCandidateId && random() < 0.75) return activeCandidateId;
          return ids.length ? pick(ids).id : null;
        };
        const tipOf = (ref: string) => lines(git("for-each-ref", "--format=%(objectname)", ref))[0];
        const acceptance = ({
          acceptedRef,
          acceptedCommit,
          acceptedAt,
        }: Awaited<ReturnType<typeof fixture.row>>) => ({
          ref: acceptedRef,
          commit: acceptedCommit,
          accepted: Boolean(acceptedAt),
          tip: acceptedRef && tipOf(acceptedRef),
        });
        const acceptWith = async (
          taskId: string,
          candidateId: string | null,
          key: string,
          isNew = false,
        ) => {
          if (!candidateId) return "no change to accept";
          used.push({ taskId, candidateId, action: "accept", key });
          const before = acceptance(await fixture.row(candidateId));
          const outcome = await withoutLoss(repoPath, git, () =>
            client.devWorkspace.candidates.accept({ taskId, candidateId, operationKey: key }),
          );
          const after = acceptance(await fixture.row(candidateId));
          const mustHold = !before.accepted || !before.tip;
          if (
            isNew &&
            outcome === "done" &&
            (!after.accepted ||
              !after.tip ||
              (mustHold && !holdsCommit(git, after.tip, after.commit!)))
          ) {
            throw new Error(
              `C1 accept lands: ${JSON.stringify({ candidate: candidateId, before, after })}`,
            );
          }
          return `accept ${candidateId} ${key}: ${outcome}`;
        };
        const undoWith = async (
          taskId: string,
          candidateId: string | null,
          key: string,
          isNew = false,
        ) => {
          if (!candidateId) return "no change to undo";
          used.push({ taskId, candidateId, action: "undo", key });
          const before = acceptance(await fixture.row(candidateId));
          const deletable =
            isNew &&
            before.accepted &&
            !(await taskRow(taskId)).archivedAt &&
            undoMayDelete(repoPath, git, before.ref!, before.commit!);
          const outcome = await fixture.checkedUndo(key, candidateId, taskId);
          if (deletable && (outcome !== "done" || tipOf(before.ref!))) {
            throw new Error(
              `C2 undo lands: ${JSON.stringify({ candidate: candidateId, before, outcome })}`,
            );
          }
          return `undo ${candidateId} ${key}: ${outcome}`;
        };
        const replay = (action: "accept" | "undo") => {
          if (!used.length) return null;
          const earlier = pick(used);
          return random() < 0.75 ? earlier : { ...earlier, action };
        };
        const faultyAccept = async (taskId: string, allowed: string) => {
          const { activeCandidateId } = await taskRow(taskId);
          if (!activeCandidateId) return "no current change";
          const restore = await failCandidateWrites(activeCandidateId, allowed);
          try {
            return await acceptWith(taskId, activeCandidateId, fresh("accept"), true);
          } finally {
            await restore();
          }
        };
        const onBranch = (act: (ref: string) => string) => {
          const refs = rakazoBranches();
          return refs.length ? act(pick(refs)) : "no rakazo branch";
        };

        const steps: Array<[weight: number, run: (taskId: string) => Promise<string> | string]> = [
          [
            3,
            async (taskId) =>
              acceptWith(taskId, await chooseCandidate(taskId), fresh("accept"), true),
          ],
          [
            1,
            async () => {
              const earlier = replay("accept");
              if (!earlier) return "no key to replay";
              const { taskId, candidateId, key } = earlier;
              return earlier.action === "accept"
                ? acceptWith(taskId, candidateId, key)
                : undoWith(taskId, candidateId, key);
            },
          ],
          [
            2,
            async (taskId) => {
              const withRecord = (await candidateRows()).filter(
                (row) => row.taskId === taskId && row.acceptedRef,
              );
              const candidateId = withRecord.length
                ? pick(withRecord).id
                : await chooseCandidate(taskId);
              return undoWith(taskId, candidateId, fresh("undo"), true);
            },
          ],
          [
            1,
            async () => {
              const earlier = replay("undo");
              if (!earlier) return "no key to replay";
              const { taskId, candidateId, key } = earlier;
              return earlier.action === "undo"
                ? undoWith(taskId, candidateId, key)
                : acceptWith(taskId, candidateId, key);
            },
          ],
          [
            2,
            async (taskId) => {
              const before = await taskRow(taskId);
              const plan = await runAsSystem("walk", () =>
                system.devPlanRevision.findFirst({
                  where: { taskId, version: before.activePlanVersion ?? 0 },
                }),
              );
              if (plan?.workspaceGeneration !== before.workspaceGeneration) {
                await client.devWorkspace.plans
                  .save({
                    taskId,
                    summary: "Format petabytes",
                    planSteps: [{ id: "s1", title: "Update the formatter" }],
                    writeScope: ["src/"],
                    namedChecks: [],
                  })
                  .catch(() => undefined);
              }
              const task = await taskRow(taskId);
              const planVersion = task.activePlanVersion ?? 1;
              const generation = task.workspaceGeneration;
              const approve = await client.devWorkspace.plans
                .approve({
                  taskId,
                  planVersion,
                  workspaceGeneration: generation,
                  operation: "workspace.write",
                  operationKey: fresh("approve"),
                })
                .then(
                  () => "approved",
                  (error) => `approve: ${firstLine(error)}`,
                );
              const key = fresh("edit");
              return `${approve}; edit ${key}: ${await withoutLoss(repoPath, git, () =>
                client.devWorkspace.workspace.applyEdit({
                  taskId,
                  planVersion,
                  workspaceGeneration: generation,
                  operationKey: key,
                  path: "src/formatter.mjs",
                  content: `export const formatSize = (bytes) => \`\${bytes} ${key}\`;\n`,
                }),
              )}`;
            },
          ],
          [
            1,
            async (taskId) =>
              `reset: ${await withoutLoss(repoPath, git, () =>
                client.devWorkspace.workspace.recover({
                  taskId,
                  action: "reset_to_base",
                  operationKey: fresh("reset"),
                }),
              )}`,
          ],
          [
            1,
            async (taskId) => {
              const title = pick(titles);
              return `rename the task to ${title}: ${await withoutLoss(repoPath, git, () =>
                client.devWorkspace.tasks.update({ taskId, title }),
              )}`;
            },
          ],
          [
            1,
            async (taskId) => {
              const archived = !(await taskRow(taskId)).archivedAt;
              return `${archived ? "archive" : "restore"}: ${await withoutLoss(repoPath, git, () =>
                client.devWorkspace.tasks.archive({ taskId, archived }),
              )}`;
            },
          ],
          [
            1,
            (taskId) =>
              faultyAccept(taskId, '"acceptedRef" IS NULL').then((r) => `failed save; ${r}`),
          ],
          [
            1,
            async (taskId) => {
              const { activeCandidateId } = await taskRow(taskId);
              const gate = gateBranchWrite("fail");
              try {
                return `stalled branch write; ${await acceptWith(taskId, activeCandidateId, fresh("accept"), true)}`;
              } finally {
                gate.close();
              }
            },
          ],
          [
            2,
            () => {
              if (!recorded.size) return "late write: nothing recorded yet";
              const { ref, commit, candidateId } = pick([...recorded.values()]);
              return `${lateWrite(repoPath, ref, commit, candidateId)}: ${ref} ${candidateId}`;
            },
          ],
          [
            1,
            () =>
              onBranch((ref) => {
                const was = git("rev-parse", "--abbrev-ref", "HEAD");
                return [
                  person("switch", "-q", branchName(ref)),
                  person("commit", "-q", "--allow-empty", "-m", "their follow-up"),
                  person("switch", "-q", was),
                ].join("; ");
              }),
          ],
          [1, () => onBranch((ref) => person("branch", "-D", branchName(ref)))],
          [
            1,
            () => {
              const absent = [...recorded.values()].filter(
                ({ ref }) => !rakazoBranches().includes(ref),
              );
              if (!absent.length) return "nothing to recreate";
              const { ref, commit } = pick(absent);
              return person("branch", branchName(ref), random() < 0.5 ? commit : "main");
            },
          ],
          [1, () => onBranch((ref) => person("reflog", "expire", "--expire=all", ref))],
          [
            1,
            () =>
              [
                person("reflog", "expire", "--expire=all", "--all"),
                person("gc", "-q", ...(random() < 0.5 ? ["--prune=now"] : [])),
              ].join("; "),
          ],
          [
            1,
            () =>
              onBranch((ref) => {
                const tip = git("rev-parse", ref);
                return [
                  person("branch", "-D", branchName(ref)),
                  person("branch", branchName(ref), tip),
                ].join("; ");
              }),
          ],
          [
            1,
            async (taskId) => {
              const { title } = await taskRow(taskId);
              const unaccepted = (await candidateRows()).filter(
                (row) => row.taskId === taskId && !row.acceptedRef,
              );
              if (!unaccepted.length) return "every change has a recorded name";
              const name = branchName(acceptedBranch(titleSlug(title), pick(unaccepted).id));
              const at = pick(["main", ...rakazoBranches()]);
              return `before the first accept: ${person("branch", name, at)}`;
            },
          ],
          [
            1,
            () =>
              onBranch((ref) => {
                const to = random() < 0.5 ? fresh("elsewhere") : `rakazo/${fresh("kept")}`;
                const done = person("branch", "-m", branchName(ref), to);
                if (!done.includes(":")) renamed.push({ from: branchName(ref), to });
                return done;
              }),
          ],
          [
            1,
            () =>
              onBranch((ref) =>
                person(
                  "branch",
                  "-c",
                  branchName(ref),
                  random() < 0.5 ? fresh("copy") : `rakazo/${fresh("copy")}`,
                ),
              ),
          ],
          [
            1,
            () => {
              if (!renamed.length) return "nothing renamed away";
              const index = Math.floor(random() * renamed.length);
              const { from, to } = renamed[index]!;
              const done = person("branch", "-m", to, from);
              if (!done.includes(":")) renamed.splice(index, 1);
              return done;
            },
          ],
          [1, () => onBranch((ref) => person("switch", "-q", branchName(ref)))],
          [1, () => person("switch", "-q", "main")],
          [1, () => "read"],
        ];
        const weights = steps.reduce((sum, [weight]) => sum + weight, 0);
        const history: string[] = [];
        const firstBreaks = new Map<string, string>();
        const record = (step: number, violations: string[]) => {
          for (const violation of violations) {
            const rule = violation.slice(0, 2);
            if (firstBreaks.has(rule)) continue;
            firstBreaks.set(rule, `step ${step}: ${violation}\n${history.slice(-25).join("\n")}`);
          }
        };
        for (let step = 1; step <= total; step += 1) {
          let roll = random() * weights;
          const [, run] =
            steps.find(([weight]) => {
              roll -= weight;
              return roll < 0;
            }) ?? steps.at(-1)!;
          const taskId = pick(taskIds);
          const outcome = await Promise.resolve()
            .then(() => run(taskId))
            .catch((error) => {
              if (/^(I4|C1|C2) /.test(firstLine(error))) record(step, [firstLine(error)]);
              return `step threw: ${firstLine(error)}`;
            });
          history.push(`${step} task ${taskIds.indexOf(taskId) + 1}: ${outcome}`);
          for (const row of await candidateRows()) {
            if (!row.acceptedRef || !row.acceptedCommit) continue;
            const entry = { ref: row.acceptedRef, commit: row.acceptedCommit, candidateId: row.id };
            recorded.set(`${row.id} ${row.acceptedRef} ${row.acceptedCommit}`, entry);
          }
          record(step, await fixture.violations(random() < 0.5));
        }
        record(total, await fixture.violations(true));
        if (firstBreaks.size) {
          throw new Error(
            `Seed ${seed}, ${total} steps, broke ${[...firstBreaks.keys()].join(", ")}\n\n${[...firstBreaks.values()].join("\n\n")}`,
          );
        }
        const statesEveryWalkReaches = ["gone", "present"];
        expect([...fixture.seenStates]).toEqual(expect.arrayContaining(statesEveryWalkReaches));
      }, 1_800_000);
    }
  },
);
