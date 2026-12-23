import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRouterClient } from "@orpc/server";
import {
  createArtifactStore,
  InMemoryJobQueue,
  SpaceMemoryProviderResolver,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { BACKGROUND_HELPER_TRIGGER, HELPER_RESULT_TRIGGER } from "@rakazo/core";
import {
  createDb,
  createThreadEvents,
  createThreadMessage,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { MarkdownMemoryStore } from "@rakazo/memory";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

function openDatabase() {
  return createDb(databaseUrl!, { encryptContent: true });
}

describePostgres("Projects read-only answers (PostgreSQL)", () => {
  const suffix = randomUUID();
  const userId = `owner-${suffix}`;
  const organizationId = `org-${suffix}`;
  const spaceId = `space-${suffix}`;
  const botId = `bot-${suffix}`;
  const actor: Actor = {
    userId,
    spaceId,
    email: `${userId}@example.test`,
    isDeploymentOwner: false,
  };
  let root: string;
  let db: ReturnType<typeof openDatabase>;

  let projectId: string;
  beforeAll(async () => {
    root = mkdtempSync(path.join(os.tmpdir(), "rakazo-answers-"));
    const cwd = path.join(root, "roots", "sample");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(path.join(root, "state"));
    mkdirSync(path.join(root, "data"));
    const env = {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const git = (...args: string[]) => execFileSync("git", args, { cwd, env });
    git("init", "-b", "main");
    writeFileSync(path.join(cwd, "README.md"), "Sample project\n");
    git("add", "README.md");
    git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "Initial");

    db = openDatabase();
    await runAsSystem("seed the Projects answer test", async () => {
      const { prisma } = db;
      const createdAt = new Date();
      await prisma.user.create({
        data: {
          id: userId,
          email: actor.email,
          name: "Owner",
          emailVerified: true,
          labs: ["projects"],
        },
      });
      await prisma.organization.create({
        data: { id: organizationId, name: "Projects", slug: organizationId, createdAt },
      });
      await prisma.space.create({
        data: { id: spaceId, organizationId, name: "Team", createdByUserId: userId },
      });
      await prisma.spacePolicy.create({ data: { spaceId, allowDevWorkspaces: true } });
      const membership = { organizationId, userId, role: "owner", createdAt };
      await prisma.member.create({ data: { ...membership, id: `member-${suffix}` } });
      await prisma.spaceMember.create({ data: { ...membership, spaceId, id: `sm-${suffix}` } });
      const computer = await prisma.computer.create({
        data: {
          id: `computer-${suffix}`,
          spaceId,
          userId,
          scopeKey: `shared:${spaceId}`,
          kind: "fake",
          scope: "team",
          homeKey: `home-${suffix}`,
          state: "stopped",
        },
      });
      const secret = await prisma.secret.create({
        data: { userId, kind: "model", ciphertext: "fixture" },
      });
      const credential = await prisma.userModelCredential.create({
        data: {
          id: `cred-${suffix}`,
          userId,
          provider: "openai",
          label: "Test",
          secretId: secret.id,
        },
      });
      await prisma.bot.create({
        data: {
          id: botId,
          spaceId,
          userId,
          name: "Chief",
          color: "blue",
          instructions: "Answer questions about the repository.",
          computerId: computer.id,
          modelProvider: "openai",
          modelId: "gpt-default-base",
          modelCredentialId: credential.id,
        },
      });
      await prisma.thread.create({ data: { spaceId, botId, userId } });
    });
    await runAsTenant(actor, async () => {
      const { capabilities, projects } = makeClient(db).devWorkspace;
      const [repo] = (await capabilities()).authorizedRepositories;
      projectId = (await projects.create({ name: "Sample", repositoryKey: repo!.repositoryKey }))
        .id;
    });
  });

  afterAll(async () => {
    try {
      if (db) {
        await runAsSystem("remove the Projects answer fixture", async () => {
          await db.prisma.space.deleteMany({ where: { id: spaceId } });
          await db.prisma.organization.deleteMany({ where: { id: organizationId } });
          await db.prisma.user.deleteMany({ where: { id: userId } });
        });
      }
    } finally {
      await db?.pool.end();
      if (root) rmSync(root, { recursive: true, force: true });
    }
  });

  function makeClient({ prisma }: typeof db) {
    const dataDir = path.join(root, "data");
    const deps = {
      prisma,
      events: createThreadEvents(prisma),
      jobs: new InMemoryJobQueue(),
      artifacts: createArtifactStore(dataDir, prisma, {}),
      memory: new MarkdownMemoryStore(prisma),
      dataDir,
      sandbox: {
        describe: () => ({ id: "fake", capabilities: { graphical: false, unavailable: true } }),
      },
      secrets: {
        load: async () => "fixture",
        isRemote: () => false,
        redact: (text: string) => text,
      },
      connectors: { list: () => [] },
      pushTokens: { list: async () => [] },
      env: {
        agentRuntime: "scripted",
        defaultProvider: "openai",
        defaultModel: "gpt-default-base",
        deploymentModelConfigured: true,
        webOrigin: "http://127.0.0.1:5173",
        sandboxProvider: "fake",
        deploymentLabs: ["projects"],
        workspaceRoots: [path.join(root, "roots")],
        workspaceStateDir: path.join(root, "state"),
      },
    } as unknown as RouterDeps;
    deps.memoryProviders = new SpaceMemoryProviderResolver(prisma, deps.secrets);
    return createRouterClient(createRouter(deps), { context: { actor, userLabs: ["projects"] } });
  }

  it("identifies a read-only answer in list and detail while B is selected", async () => {
    await runAsTenant(actor, async () => {
      const client = makeClient(db);
      const { tasks } = client.devWorkspace;
      const a = await tasks.create({ projectId, botId, title: "Inspect documentation" });
      const b = await tasks.create({ projectId, botId, title: "Other work" });
      const { runId } = await client.threads.send({
        devTaskId: a.id,
        text: "What does the README say?",
      });
      expect((await tasks.get({ taskId: b.id })).id).toBe(b.id);

      const text = "The README says Sample project.";
      await runAsSystem("record Chief's foreground answer in A", async () => {
        const reply = await createThreadMessage(db.prisma, {
          threadId: a.threadId,
          botId,
          runId,
          role: "bot",
          blocks: [{ kind: "text", text }],
        });
        await db.prisma.run.update({
          where: { id: runId },
          data: { status: "completed", completedAt: new Date() },
        });
        const [stored] = await db.prisma.$queryRaw<{ encrypted: boolean }[]>`
          SELECT blocks::text LIKE '%rkz1:%' AS encrypted FROM messages WHERE id = ${reply.id}`;
        expect(stored?.encrypted).toBe(true);
      });

      const list = await tasks.list({ projectId });
      const fresh = openDatabase();
      try {
        const other = makeClient(fresh);
        const coldList = await other.devWorkspace.tasks.list({ projectId });
        const detail = await other.devWorkspace.tasks.get({ taskId: a.id });
        const snapshot = await other.threads.get({ devTaskId: a.id });
        expect(snapshot.messages).toContainEqual(
          expect.objectContaining({ role: "bot", blocks: [{ kind: "text", text }] }),
        );
        for (const rows of [list, coldList]) {
          expect(rows).toHaveLength(2);
          expect(rows.map((row) => row.phase)).toEqual(["new", "new"]);
          expect(JSON.stringify(rows)).not.toContain(text);
          expect.soft(rows.find((row) => row.id === a.id)).toHaveProperty("hasAnswer", true);
          expect.soft(rows.find((row) => row.id === b.id)).toHaveProperty("hasAnswer", false);
        }
        expect(detail.phase).toBe("new");
        expect.soft(detail).toHaveProperty("hasAnswer", true);
      } finally {
        await fresh.pool.end();
      }
    });
  });

  it("clears a reply after a later prompt and ignores invisible or empty activity", async () => {
    await runAsTenant(actor, async () => {
      const client = makeClient(db);
      const { tasks } = client.devWorkspace;
      const task = await tasks.create({ projectId, botId, title: "More questions" });
      const read = async () => (await tasks.list({ projectId })).find((row) => row.id === task.id);
      const send = (text: string) => client.threads.send({ devTaskId: task.id, text });
      const message = (runId: string, text: string) =>
        createThreadMessage(db.prisma, {
          threadId: task.threadId,
          botId,
          runId,
          role: "bot",
          blocks: [{ kind: "text", text }],
        });
      const { runId } = await send("First?");
      await runAsSystem("record the first answer", async () => {
        await message(runId!, "Yes");
        await db.prisma.run.update({
          where: { id: runId },
          data: { status: "completed", completedAt: new Date() },
        });
      });
      expect(await read()).toMatchObject({ phase: "new", hasAnswer: true });
      const next = await send("Second?");
      expect(await read()).toMatchObject({ phase: "planning", hasAnswer: false });
      await runAsSystem("finish without an answer", async () => {
        await message(next.runId!, "   ");
        await createThreadMessage(db.prisma, {
          threadId: task.threadId,
          role: "bot",
          botId,
          runId: next.runId,
          blocks: [{ kind: "steps", steps: [{ label: "Read", count: 1 }] }],
        });
        await createThreadMessage(db.prisma, {
          threadId: task.threadId,
          role: "bot",
          botId,
          runId: next.runId,
          blocks: [
            {
              kind: "app_connect",
              requestedByUserId: "somebody-else",
              provider: "sample",
              name: "Sample",
              description: "Test",
              logo: null,
              status: "pending",
            },
            { kind: "text", text: "Private" },
          ],
        });
        await db.prisma.run.update({
          where: { id: next.runId },
          data: { status: "completed", completedAt: new Date() },
        });
      });
      expect(await read()).toMatchObject({ phase: "new", hasAnswer: false });
      await runAsSystem("record a follow-up and trailing activity", async () => {
        await message(next.runId!, "Second answer");
        await message(next.runId!, " ");
      });
      expect(await read()).toMatchObject({ phase: "new", hasAnswer: true });
      const archived = await tasks.archive({ taskId: task.id, archived: true });
      expect(archived).toMatchObject({ phase: "archived", hasAnswer: false });
      expect(await read()).toBeUndefined();
    });
  });

  it("ignores a helper question without hiding the task bot's later answer", async () => {
    await runAsTenant(actor, async () => {
      const client = makeClient(db);
      const { tasks } = client.devWorkspace;
      const { id, threadId } = await tasks.create({ projectId, botId, title: "Ask a helper" });
      const { runId } = await client.threads.send({ devTaskId: id, text: "What changed?" });
      const { prisma } = db;
      const scope = { spaceId, userId, botId };
      const result = await runAsSystem(
        "record a helper question on its parent thread",
        async () => {
          const card = await createThreadMessage(prisma, {
            threadId,
            botId,
            runId,
            role: "bot",
            blocks: [
              {
                kind: "subagent",
                agentId: randomUUID(),
                name: "Reviewer",
                task: "Read diff",
                status: "completed",
              },
            ],
          });
          const parent = await prisma.run.update({
            where: { id: runId },
            data: { status: "completed", completedAt: new Date() },
          });
          const thread = await prisma.thread.create({
            data: { spaceId, userId, helperBotId: botId, memberUserId: userId },
          });
          const task = await prisma.task.create({
            data: { ...scope, threadId: thread.id, prompt: "Read diff", status: "completed" },
          });
          const helper = await prisma.run.create({
            data: {
              ...scope,
              threadId: thread.id,
              taskId: task.id,
              status: "completed",
              trigger: BACKGROUND_HELPER_TRIGGER,
              sourceMessageId: card.id,
              delegatedFromRunId: runId,
            },
          });
          await createThreadMessage(prisma, {
            threadId,
            botId,
            runId: helper.id,
            role: "bot",
            blocks: [{ kind: "ask", text: "Read this file?", status: "answered" }],
          });
          return {
            ...scope,
            threadId,
            taskId: parent.taskId,
            trigger: HELPER_RESULT_TRIGGER,
            delegatedFromRunId: helper.id,
          };
        },
      );
      expect(await tasks.get({ taskId: id })).toMatchObject({ phase: "new", hasAnswer: false });
      await runAsSystem("post the task bot's answer after the helper finishes", async () => {
        const wake = await prisma.run.create({
          data: { ...result, status: "completed", completedAt: new Date() },
        });
        await createThreadMessage(prisma, {
          threadId,
          botId,
          runId: wake.id,
          role: "bot",
          blocks: [{ kind: "text", text: "Only the README changed." }],
        });
      });
      const expected = { phase: "new", hasAnswer: true };
      expect
        .soft((await tasks.list({ projectId })).find((row) => row.id === id))
        .toMatchObject(expected);
      expect.soft(await tasks.get({ taskId: id })).toMatchObject(expected);
    });
  });

  it("does not count progress text from a cancelled turn as an answer", async () => {
    await runAsTenant(actor, async () => {
      const client = makeClient(db);
      const { tasks } = client.devWorkspace;
      const { id, threadId } = await tasks.create({ projectId, botId, title: "Stopped work" });
      const { runId } = await client.threads.send({ devTaskId: id, text: "What changed?" });
      await runAsSystem("stop the run after a progress update", async () => {
        await createThreadMessage(db.prisma, {
          threadId,
          botId,
          runId,
          role: "bot",
          blocks: [{ kind: "text", text: "Still checking..." }],
        });
        await db.prisma.run.update({
          where: { id: runId },
          data: { status: "cancelled", completedAt: new Date() },
        });
      });
      const expected = { phase: "stopped", hasAnswer: false };
      expect
        .soft((await tasks.list({ projectId })).find((row) => row.id === id))
        .toMatchObject(expected);
      expect.soft(await tasks.get({ taskId: id })).toMatchObject(expected);
    });
  });
});
