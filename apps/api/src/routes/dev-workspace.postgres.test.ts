import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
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
import {
  acceptDevTaskCandidate,
  applyApprovedTaskEdit,
  createArtifactStore,
  createRunExecutor,
  createWorkspaceCheckRecoveryHandler,
  GraphileJobPublisher,
  InMemoryJobQueue,
  returnHelperOutcome,
  runDevTaskCheck,
  SpaceMemoryProviderResolver,
  undoDevTaskAccept,
} from "@rakazo/adapters";
import type { Actor, DevTaskDetail } from "@rakazo/contracts";
import { BACKGROUND_HELPER_TRIGGER, HELPER_RESULT_TRIGGER, pollUntil } from "@rakazo/core";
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
      overrides: { workspaceRoots?: string[]; workspaceCheckImage?: string } = {},
    ) {
      const deps = {
        prisma: db.prisma,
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
      const replayed = await ownerClient.devWorkspace.feedback.submit(feedbackInput);
      expect(replayed.id).toBe(feedback.id);
      expect(replayed.threadMessageId).toBe(feedback.threadMessageId);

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
      const task = await client.devWorkspace.tasks.create({
        projectId: project.id,
        botId: bot.id,
        title: "Add petabyte formatting!",
      });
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
      const first = await edit("PB");
      const branch = acceptedBranch("add-petabyte-formatting", first.id);

      await expect(
        teammate.devWorkspace.candidates.accept(call(first.id, "teammate-accept")),
      ).rejects.toThrow();
      expect(branches()).toBe("");

      const accepted = await client.devWorkspace.candidates.accept(call(first.id, "accept-first"));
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
      ).rejects.toThrow(/changed outside Rakazo/);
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

      await client.devWorkspace.workspace.recover({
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

    type AcceptRecord = { id: string; acceptedRef: string | null; acceptedCommit: string | null };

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
        for (const { id, acceptedRef: ref, acceptedCommit: commit } of rows) {
          const tip = ref && tips.get(ref);
          if (!tip || !commit || !holdsCommit(git, tip, commit)) continue;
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

    /** I4: a direct ref at exactly the recorded commit, in use nowhere. */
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

    /** Stops the first Git command whose arguments contain `pattern`: it fails, or waits for release. */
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
        /** Whether the stopped command's process still runs. */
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
            select: { id: true, acceptedRef: true, acceptedCommit: true },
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

    /** Deps whose task lease lapses a second after its last renewal. */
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

    it("finishes an interrupted accept on the one name and commit it recorded", async () => {
      const fixture = await acceptFixture("accept-interrupted");
      const { client, git, project, task, candidate, branch, branches } = fixture;

      const restore = await failCandidateWrites(candidate.id, '"acceptedAt" IS NULL');
      await expect(fixture.accept("accept-1")).rejects.toThrow();
      await restore();
      const commit = git("rev-parse", branch);
      const read = await client.devWorkspace.tasks.get({ taskId: task.id });
      expect(read.activeCandidate).toMatchObject({
        acceptedRef: branch,
        acceptedCommit: commit,
        acceptedAt: expect.any(String),
        acceptedRefState: "present",
      });
      expect(
        (await client.devWorkspace.tasks.list({ projectId: project.id }))[0]!.acceptedRef,
      ).toBe(branch);

      await runAsSystem("stop accept after recording and before the branch", () =>
        system.devTaskCandidate.update({ where: { id: candidate.id }, data: { acceptedAt: null } }),
      );
      git("update-ref", "-d", branch, commit);
      await client.devWorkspace.tasks.update({ taskId: task.id, title: "Revised task name" });
      await runAsSystem("rename the bot", () =>
        system.bot.update({ where: { id: fixture.bot.id }, data: { name: "Renamed bot" } }),
      );
      expect(
        (await client.devWorkspace.tasks.get({ taskId: task.id })).activeCandidate,
      ).toMatchObject({ acceptedRef: null, acceptedRefState: null });
      const accepted = await fixture.accept("accept-2");
      expect(accepted.activeCandidate).toMatchObject({
        acceptedRef: branch,
        acceptedCommit: commit,
        acceptedRefState: "present",
      });
      expect(branches()).toBe(branch);

      await fixture.undo("undo-1");
      await runAsSystem("lose the recorded commit's object", () =>
        system.devTaskCandidate.update({
          where: { id: candidate.id },
          data: { acceptedCommit: "1".repeat(40) },
        }),
      );
      const rebuilt = await fixture.accept("accept-3");
      expect(rebuilt.activeCandidate?.acceptedRef).toBe(branch);
      expect(rebuilt.activeCandidate?.acceptedCommit).toBe(git("rev-parse", branch));
      expect(rebuilt.activeCandidate?.acceptedCommit).not.toBe("1".repeat(40));
      expect(branches()).toBe(branch);
    });

    it("keeps an interrupted accept's branch on the task after another edit supersedes it", async () => {
      const fixture = await acceptFixture("accept-interrupted-then-edit");
      const { client, task, candidate, branch, branches, observe } = fixture;
      const call = (candidateId: string, operationKey: string) => ({
        taskId: task.id,
        candidateId,
        operationKey,
      });

      const restore = await failCandidateWrites(candidate.id, '"acceptedAt" IS NULL');
      await expect(fixture.accept("accept-1")).rejects.toThrow();
      await restore();
      await observe("accept made the branch and failed to record it");
      const next = await client.devWorkspace.workspace.applyEdit({
        taskId: task.id,
        planVersion: 1,
        workspaceGeneration: 1,
        operationKey: "edit-2",
        path: "src/formatter.mjs",
        content: "export const formatSize = (bytes) => String(bytes);\n",
      });
      await observe("another edit replaced the change");
      const superseded = await runAsSystem("read the superseded change", () =>
        system.devTaskCandidate.findUniqueOrThrow({ where: { id: candidate.id } }),
      );
      expect(superseded.acceptedAt).not.toBeNull();
      expect((await fixture.accept("accept-2")).activeCandidateId).toBe(next.id);
      await observe("the old change was accepted again with a fresh key");
      const accepted = await client.devWorkspace.candidates.accept(call(next.id, "accept-next"));
      await observe("the new change was accepted");

      const nextBranch = acceptedBranch("add-petabyte-formatting", next.id);
      expect(branches()).toBe([branch, nextBranch].sort().join("\n"));
      const byId = (detail: typeof accepted, id: string) =>
        detail.candidates.find((item) => item.id === id);
      expect(byId(accepted, candidate.id)).toMatchObject({
        acceptedRef: branch,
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
      await observe("the old change was undone");
      expect(
        byId(await client.devWorkspace.tasks.get({ taskId: task.id }), candidate.id),
      ).toMatchObject(cleared);
      expect(branches()).toBe(nextBranch);
      expect(await fixture.checkedUndo("undo-next", next.id)).toBe("done");
      await observe("the new change was undone");
      const undone = await client.devWorkspace.tasks.get({ taskId: task.id });
      expect(byId(undone, next.id)).toMatchObject(cleared);
      expect(branches()).toBe("");
    });

    it("keeps the name of an unfinished accept that made no branch after another edit supersedes it", async () => {
      const fixture = await acceptFixture("accept-pending-superseded");
      const { client, git, task, candidate, branch, branches } = fixture;
      const restore = await failCandidateWrites(candidate.id, '"acceptedAt" IS NULL');
      await expect(fixture.accept("accept-1")).rejects.toThrow();
      await restore();
      const commit = git("rev-parse", branch);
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
        acceptedAt: null,
      });
      const read = await client.devWorkspace.tasks.get({ taskId: task.id });
      expect(read.candidates.find((item) => item.id === candidate.id)).toMatchObject({
        acceptedRef: null,
        acceptedRefState: null,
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

      expect(await fixture.checkedUndo("undo-1")).toContain(
        `git branch -D ${branch.slice("refs/heads/".length)}`,
      );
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

    it("settles a replayed accept whose record failed, and says what each undo did", async () => {
      const fixture = await acceptFixture("accept-failed-record");
      const { client, git, task, candidate, branch, branches } = fixture;
      const name = branch.slice("refs/heads/".length);

      let restore = await failCandidateWrites(candidate.id, '"acceptedAt" IS NULL');
      await expect(fixture.accept("accept-1")).rejects.toThrow();
      await restore();
      const commit = git("rev-parse", branch);
      git("update-ref", "-d", branch, commit);
      git("branch", name, commit);
      const replayed = await fixture.accept("accept-1");
      expect(replayed.activeCandidate).toMatchObject({
        acceptedRef: branch,
        acceptedCommit: commit,
        acceptedAt: expect.any(String),
        acceptedRefState: "present",
      });
      expect((await fixture.undo("undo-0")).undone).toBe("deleted");
      expect(branches()).toBe("");

      await fixture.accept("accept-2");
      restore = await failCandidateWrites(candidate.id, '"acceptedAt" IS NOT NULL');
      await expect(fixture.undo("undo-1")).rejects.toThrow();
      await restore();
      expect(branches()).toBe("");
      const undone = await client.devWorkspace.tasks.get({ taskId: task.id });
      expect(undone.activeCandidate).toMatchObject({
        acceptedRef: branch,
        acceptedRefState: "gone",
      });
      const again = await fixture.undo("undo-2");
      expect(again.undone).toBe("already_gone");
      expect(again.activeCandidate).toMatchObject({ acceptedRef: null, acceptedAt: null });
      expect((await fixture.undo("undo-3")).undone).toBeNull();
    });

    it("stops an accept that lost the task before its branch write lands", async () => {
      const fixture = await acceptFixture("accept-stalled-create");
      const { task, candidate, observe, check } = fixture;
      const gate = gateBranchWrite("pause");
      let next: { id: string };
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
        await waitFor("the stalled branch write to stop", () => !gate.running());
        await observe("the stalled writer lost the task");
        next = await fixture.client.devWorkspace.workspace.applyEdit({
          taskId: task.id,
          planVersion: 1,
          workspaceGeneration: 1,
          operationKey: "edit-2",
          path: "src/formatter.mjs",
          content: "export const formatSize = (bytes) => String(bytes);\n",
        });
        await observe("another edit replaced the change");
        gate.release();
      } finally {
        gate.close();
      }
      await check("the stalled writer was released");
      expect(fixture.branches()).toBe("");
      await fixture.accept("accept-2", next.id);
      await check("the new change was accepted");
      expect(fixture.branches()).toBe(acceptedBranch("add-petabyte-formatting", next.id));
    });

    it("stops an undo that lost the task before it deletes the branch a later accept made", async () => {
      const fixture = await acceptFixture("accept-stalled-undo");
      const { task, candidate, branch, git } = fixture;
      const commit = (await fixture.accept("accept-1")).activeCandidate!.acceptedCommit!;
      const gate = gateGit(" update-ref --no-deref -d ", "pause");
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
        await waitFor("the stalled delete to stop", () => !gate.running());
        expect((await fixture.undo("undo-2")).undone).toBe("deleted");
        await fixture.accept("accept-2");
        gate.release();
      } finally {
        gate.close();
      }
      await fixture.check("the stalled undo was released");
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
        const gate = gateGit(" update-ref --no-deref -d ", "pause");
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
      expect((await fixture.accept("accept-2")).activeCandidate).toMatchObject({
        acceptedRef: branch,
        acceptedRefState: "present",
      });
      expect(git("rev-parse", "kept")).toBe(head);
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
          const gate = gateBranchWrite("fail");
          try {
            await expect(acceptSecond("accept-b0")).rejects.toThrow();
          } finally {
            gate.close();
          }
          expect((await fixture.row(clashing)).acceptedRef).toBe(name);
        }

        await fixture.accept("accept-a", first);
        await expect(acceptSecond("accept-b"), second).rejects.toThrow("is in the way");
        await fixture.check(`${second}: the second change was refused`);
        fixture.git("reflog", "expire", "--expire=all", name);
        await fixture.check(`${second}: the person expired the branch's log`);
        fixture.git("branch", "-D", name.slice("refs/heads/".length));
        fixture.git("branch", name.slice("refs/heads/".length), "main");
        await expect(acceptSecond("accept-b2"), second).rejects.toThrow("is in the way");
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

    it("lets reads of a task with an unfinished accept leave the writer lease to the person", async () => {
      const fixture = await acceptFixture("accept-pending-reads");
      const gate = gateBranchWrite("fail");
      try {
        await expect(fixture.accept("accept-1")).rejects.toThrow();
      } finally {
        gate.close();
      }
      expect(await fixture.row()).toMatchObject({ acceptedRef: fixture.branch, acceptedAt: null });
      await fixture.client.devWorkspace.workspace.applyEdit({
        taskId: fixture.task.id,
        planVersion: 1,
        workspaceGeneration: 1,
        operationKey: "edit-2",
        path: "src/formatter.mjs",
        content: "export const formatSize = 2;\n",
      });
      const outcomes = new Map<string, number>();
      for (let i = 0; i < 80; i += 1) {
        const read = fixture.client.devWorkspace.tasks.get({ taskId: fixture.task.id });
        await new Promise((resolve) => setTimeout(resolve, (i % 20) * 3));
        const outcome = await fixture.accept(`accept-old-${i}`).then(() => "accepted", firstLine);
        await read;
        outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
      }
      expect([...outcomes]).toEqual([
        ["Only the task's current change can be accepted. Refresh to review the latest diff.", 80],
      ]);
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
      const restore = await failCandidateWrites(fixture.candidate.id, '"acceptedAt" IS NULL');
      try {
        await expect(fixture.accept("accept-1")).rejects.toThrow();
      } finally {
        await restore();
      }
      const commit = git("rev-parse", branch);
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
      // The task's sparse worktree reads as drift until that drift is captured.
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
      it(`keeps one name for a change whose unfinished branch the person changed (${change})`, async () => {
        const fixture = await acceptFixture(`accept-retry-${change.replaceAll(" ", "-")}`);
        const { git, observe, check } = fixture;
        const restore = await failCandidateWrites(fixture.candidate.id, '"acceptedAt" IS NULL');
        try {
          await expect(fixture.accept("accept-1")).rejects.toThrow();
        } finally {
          await restore();
        }
        await observe("accept made the branch and failed to record it");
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
        "failed intent write": async (f) => {
          await failing(f, '"acceptedRef" IS NULL');
          expect(f.branches()).toBe("");
        },
        "intent saved and no branch": async (f) => {
          const gate = gateBranchWrite("fail");
          try {
            await expect(f.accept("accept-1")).rejects.toThrow();
            expect(gate.reached()).toBe(true);
          } finally {
            gate.close();
          }
          expect(f.branches()).toBe("");
        },
        "branch made and failed completion": async (f) => {
          await failing(f, '"acceptedAt" IS NULL');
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

    const walkSeeds = (process.env.ACCEPT_WALK_SEEDS ?? "1").split(",").map(Number);
    for (const seed of walkSeeds) {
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
        /** A new accept that succeeds leaves its name holding the change, unless the person moved an accepted branch. */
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
        /** A new undo of a branch I4 lets it delete deletes it. */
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
              faultyAccept(taskId, '"acceptedRef" IS NULL').then(
                (r) => `failed intent write; ${r}`,
              ),
          ],
          [
            1,
            (taskId) =>
              faultyAccept(taskId, '"acceptedAt" IS NULL').then(
                (r) => `failed completion write; ${r}`,
              ),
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
        expect([...fixture.seenStates].sort()).toEqual(["gone", "moved", "present"]);
      }, 1_800_000);
    }
  },
);
