import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { Page } from "@playwright/test";
import { test as base, expect } from "@playwright/test";
import type { DedicatedApi } from "../helpers/dedicated-api";
import { startDedicatedApi } from "../helpers/dedicated-api";
import { clickAndWaitForRpc, completeOnboarding, rpc, signup } from "../helpers/helpers";

const execute = promisify(execFile);

const test = base.extend<{ projectsApi: DedicatedApi }>({
  projectsApi: [
    async ({ page: _page }, use, testInfo) => {
      const root = testInfo.outputPath("repositories");
      await mkdir(root);
      const api = await startDedicatedApi(root);
      try {
        await use(api);
      } finally {
        await api.stop();
      }
    },
    { timeout: 120_000 },
  ],
});

test.skip(
  !process.env.E2E_API_DATABASE_URL || process.env.AGENT_RUNTIME !== "scripted",
  "run through pnpm test:e2e, which provides the database and the workspace roots",
);

type ProjectTask = { title: string; file: string; marker: string; line: string };

function projectTask(title: string, file: string): ProjectTask {
  const marker = randomUUID();
  return { title, file, marker, line: `${title} ${marker}` };
}

test("one bot works two Projects tasks in isolation, and both survive an API restart", async ({
  page,
  projectsApi,
}, testInfo) => {
  test.setTimeout(180_000);
  page.setDefaultTimeout(20_000);
  const alpha = projectTask("Alpha notes", "alpha.md");
  const beta = projectTask("Beta notes", "beta.md");
  const feedback = `Shorten this line ${randomUUID()}`;

  await signup(page, `projects-${randomUUID()}@rakazo.test`, "password12", "Projects Journey");
  await completeOnboarding(page);
  await rpc(page, "preferences/update", { labToggle: { feature: "projects", enabled: true } });
  const { current: space } = await rpc<{ current: { id: string; bots: { id: string }[] } }>(
    page,
    "spaces/list",
    {},
  );
  expect(space.bots).toHaveLength(1);
  const botId = space.bots[0]!.id;
  await enableProjectsAsOperator(space.id);
  const repository = await seedRepository(projectsApi.root);

  await projectsApi.serve(page);
  await page.goto("/app/projects");
  const group = page.getByRole("region", { name: repository.name });
  await clickAndWaitForRpc(
    page,
    group.getByRole("button", { name: new RegExp(`^${repository.name}`) }),
    "devWorkspace/projects/create",
  );

  for (const task of [alpha, beta]) {
    await group.getByRole("button", { name: "New task", exact: true }).click();
    await page
      .getByPlaceholder(`What should change in ${repository.name}?`)
      .fill(`${task.title}\nPlan it: create ${task.file} containing "${task.line}".`);
    const created = page.waitForRequest(
      (request) => new URL(request.url()).pathname === "/rpc/devWorkspace/tasks/create",
    );
    await clickAndWaitForRpc(
      page,
      page.getByRole("button", { name: "Send message", exact: true }),
      "devWorkspace/tasks/create",
    );
    expect((await created).postDataJSON().json.botId).toBe(botId);
    await expect(planCard(page).getByText(`Create ${task.file} containing`)).toBeVisible();
  }

  for (const task of [alpha, beta]) {
    await openTask(page, task);
    await expect(review(page).getByRole("region", { name: task.file })).toHaveCount(0);
    await clickAndWaitForRpc(
      page,
      planCard(page).getByRole("button", { name: "Approve", exact: true }),
      "threads/send",
    );
    await expect(review(page).getByRole("button", { name: task.line })).toBeVisible();
  }
  await expectTaskIsolated(page, alpha, beta);
  await expectTaskIsolated(page, beta, alpha);

  await openTask(page, alpha);
  await review(page).getByRole("button", { name: alpha.line }).click();
  await review(page).getByRole("textbox", { name: "Comment" }).fill(feedback);
  await clickAndWaitForRpc(
    page,
    review(page).getByRole("button", { name: "Comment", exact: true }),
    "devWorkspace/feedback/submit",
  );
  await expect(conversation(page).getByText(`Noted on ${alpha.file}: ${feedback}`)).toBeVisible();
  await expectFeedbackAnchored(page, alpha, feedback);

  await runBuiltInCheck(page, 1);

  const patchBeforeRestart = await exportPatch(page);
  expect(patchBeforeRestart).toContain(`+${alpha.line}`);
  expect(patchBeforeRestart).not.toContain(beta.file);
  const patchFile = testInfo.outputPath("alpha.patch");
  await writeFile(patchFile, patchBeforeRestart);
  await git(repository.path, "apply", "--check", patchFile);

  await page.goto("about:blank");
  await projectsApi.restart();
  await page.goto("/app/projects");

  await expectTaskIsolated(page, alpha, beta);
  await expect(conversation(page).getByText(`Noted on ${alpha.file}: ${feedback}`)).toBeVisible();
  await expectFeedbackAnchored(page, alpha, feedback);
  expect(await exportPatch(page)).toBe(patchBeforeRestart);
  // A second run reads the restored worktree, which must still match the saved candidate.
  await runBuiltInCheck(page, 2);
  await expectTaskIsolated(page, beta, alpha, feedback);

  await openTask(page, alpha);
  const actions = page.getByRole("region", { name: "Change actions" });
  await clickAndWaitForRpc(
    page,
    actions.getByRole("button", { name: "Accept", exact: true }),
    "devWorkspace/candidates/accept",
  );
  const acceptedBranch = await git(
    repository.path,
    "for-each-ref",
    "--format=%(refname:short)",
    "refs/heads/rakazo",
  );
  expect(acceptedBranch).toMatch(/^rakazo\/alpha-notes-[0-9a-f]{8}$/);
  expect(await git(repository.path, "show", `${acceptedBranch}:${alpha.file}`)).toBe(alpha.line);
  expect(await git(repository.path, "ls-tree", "--name-only", acceptedBranch)).not.toContain(
    beta.file,
  );
  await expect(actions.getByText(acceptedBranch, { exact: true })).toBeVisible();

  await page.reload();
  await openTask(page, alpha);
  await expect(page.locator("main header").getByText("Accepted", { exact: true })).toBeVisible();
  await expect(actions.getByText(acceptedBranch, { exact: true })).toBeVisible();

  await clickAndWaitForRpc(
    page,
    actions.getByRole("button", { name: "Undo", exact: true }),
    "devWorkspace/candidates/undoAccept",
  );
  expect(await git(repository.path, "for-each-ref", "refs/heads/rakazo")).toBe("");
  await expect(actions.getByRole("button", { name: "Accept", exact: true })).toBeEnabled();

  expect(await git(repository.path, "status", "--porcelain")).toBe("");
  expect(await git(repository.path, "rev-parse", "HEAD")).toBe(repository.head);
});

function review(page: Page) {
  return page.getByRole("complementary", { name: "Review" });
}

function planCard(page: Page) {
  return page.getByRole("region", { name: "Plan", exact: true });
}

function conversation(page: Page) {
  return page.getByRole("region", { name: "Task conversation" });
}

async function openTask(page: Page, task: ProjectTask) {
  await page
    .getByRole("complementary", { name: "Repositories and tasks" })
    .getByRole("button", { name: task.title })
    .click();
  await expect(page.getByLabel(`Message for ${task.title}`, { exact: true })).toBeVisible();
}

async function expectTaskIsolated(
  page: Page,
  task: ProjectTask,
  other: ProjectTask,
  ...foreignText: string[]
) {
  await openTask(page, task);
  await expect(conversation(page).getByText(task.marker).first()).toBeVisible();
  for (const text of [other.marker, ...foreignText])
    await expect(conversation(page).getByText(text)).toHaveCount(0);
  await expect(review(page).getByRole("region", { name: task.file })).toBeVisible();
  await expect(review(page).getByRole("button", { name: task.line })).toBeVisible();
  await expect(review(page).getByRole("region", { name: other.file })).toHaveCount(0);
}

async function expectFeedbackAnchored(page: Page, task: ProjectTask, comment: string) {
  const file = review(page).getByRole("region", { name: task.file });
  await expect(file.getByText(comment, { exact: true })).toBeVisible();
}

async function runBuiltInCheck(page: Page, expectedReceipts: number) {
  await clickAndWaitForRpc(
    page,
    review(page).getByRole("button", { name: "Run patch-whitespace", exact: true }),
    "devWorkspace/checks/run",
  );
  // The thread keeps every run; the strip beside the diff shows the latest.
  await expect(conversation(page).getByRole("img", { name: "Passed" })).toHaveCount(
    expectedReceipts,
  );
  await expect(review(page).getByRole("img", { name: "Passed" })).toHaveCount(1);
}

async function exportPatch(page: Page) {
  const download = page.waitForEvent("download");
  await page
    .getByRole("region", { name: "Change actions" })
    .getByRole("button", { name: "Download patch" })
    .click();
  return readFile(await (await download).path(), "utf8");
}

async function enableProjectsAsOperator(spaceId: string) {
  const admin = ["--filter", "@rakazo/api", "exec", "tsx", "src/cli/admin.ts"];
  const { stdout } = await execute(
    "pnpm",
    [...admin, "space", "projects", spaceId, "enable", "--json"],
    { timeout: 60_000 },
  );
  // Startup logs may precede the result, which is the last line.
  expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toMatchObject({ spaceId, enabled: true });
}

async function seedRepository(root: string) {
  const name = `projects-${randomUUID().slice(0, 8)}`;
  const repositoryPath = path.join(root, name);
  await mkdir(repositoryPath);
  await writeFile(path.join(repositoryPath, "README.md"), "# Projects fixture\n");
  await git(repositoryPath, "init", "--quiet", "-b", "main");
  await git(repositoryPath, "add", "README.md");
  await git(repositoryPath, "commit", "--quiet", "-m", "Seed the fixture");
  return { name, path: repositoryPath, head: await git(repositoryPath, "rev-parse", "HEAD") };
}

async function git(repositoryPath: string, ...args: string[]) {
  const { stdout } = await execute("git", ["-C", repositoryPath, ...args], {
    env: {
      PATH: process.env.PATH,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Projects Journey",
      GIT_AUTHOR_EMAIL: "projects@rakazo.test",
      GIT_COMMITTER_NAME: "Projects Journey",
      GIT_COMMITTER_EMAIL: "projects@rakazo.test",
    },
  });
  return stdout.trim();
}
