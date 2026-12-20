import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { Page, TestInfo } from "@playwright/test";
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

test.use({ viewport: { width: 1440, height: 900 } });

test.skip(
  !process.env.E2E_API_DATABASE_URL || process.env.AGENT_RUNTIME !== "scripted",
  "run through pnpm test:e2e, which provides the database and the workspace roots",
);

test("a first change goes from an empty app to the engineer's repository", async ({
  page,
  projectsApi,
}, testInfo) => {
  test.setTimeout(180_000);
  page.setDefaultTimeout(20_000);
  const file = "notes.md";
  const line = `First change ${randomUUID()}`;

  await signup(page, `first-change-${randomUUID()}@rakazo.test`, "password12", "First Change");
  await completeOnboarding(page);
  await capture(page, testInfo, "01-home-after-onboarding");

  await rpc(page, "preferences/update", { labToggle: { feature: "projects", enabled: true } });
  const { current: space } = await rpc<{ current: { id: string } }>(page, "spaces/list", {});
  await enableProjectsAsOperator(space.id);
  const repository = await seedRepository(projectsApi.root);
  await projectsApi.serve(page);
  await page.reload();
  await expect(page.getByText("Chief").first()).toBeVisible();
  await capture(page, testInfo, "02-home-with-projects-enabled");

  await page.goto("/");
  await expect(page).toHaveURL(/\/app\/projects$/);
  const message = page.getByPlaceholder(`What should change in ${repository.name}?`);
  await expect(message).toBeVisible();
  await capture(page, testInfo, "03-projects-empty");
  await page.getByRole("link", { name: "Chats", exact: true }).click();
  await expect(page.getByText("Chief").first()).toBeVisible();
  await expect(page).not.toHaveURL(/\/app\/projects/);
  await page.getByRole("link", { name: "Projects", exact: true }).click();

  await clickAndWaitForRpc(
    page,
    page
      .getByRole("region", { name: repository.name })
      .getByRole("button", { name: new RegExp(`^${repository.name}`) }),
    "devWorkspace/projects/create",
  );
  await expect(page).toHaveURL(/\/app\/projects\/.+/);
  await expect(message).toBeVisible();
  await capture(page, testInfo, "05-project-without-tasks");

  await message.fill(`Add release notes\nPlan it: create ${file} containing "${line}".`);
  await capture(page, testInfo, "06-describe-change");
  await clickAndWaitForRpc(
    page,
    page.getByRole("button", { name: "Send message", exact: true }),
    "devWorkspace/tasks/create",
  );
  const plan = page.getByRole("region", { name: "Plan", exact: true });
  const permissions = page.getByRole("region", { name: "Agent permissions" });
  await expect(plan.getByText(`Create ${file} containing`)).toBeVisible();
  await expect(conversation(page).getByText("Plan saved for your approval.")).toBeVisible();
  await expect(permissions).toHaveText("Read only");
  await capture(page, testInfo, "07-plan-waiting-for-approval");

  await clickAndWaitForRpc(
    page,
    plan.getByRole("button", { name: "Approve plan", exact: true }),
    "threads/send",
  );
  await expect(conversation(page).getByText(`Created ${file}. Ready for review.`)).toBeVisible();
  await expect(permissions.getByText(file, { exact: true })).toBeVisible();
  await expect(review(page).getByRole("region", { name: file })).toBeVisible();
  await capture(page, testInfo, "09-work-finished");

  await expect(review(page).getByRole("button", { name: line })).toBeVisible();
  await capture(page, testInfo, "10-changes");

  await review(page).getByRole("button", { name: line }).click();
  await review(page).getByRole("textbox", { name: "Comment" }).fill("Use a shorter line");
  await capture(page, testInfo, "11-line-feedback");
  await review(page).getByRole("button", { name: "Cancel", exact: true }).click();

  const runChecks = changeActions(page).getByRole("button", { name: "Run checks", exact: true });
  await expect(runChecks).toBeEnabled();
  await capture(page, testInfo, "12-checks-ready");

  await clickAndWaitForRpc(page, runChecks, "devWorkspace/checks/run");
  await expect(review(page).getByRole("img", { name: "Passed" })).toHaveCount(1);
  await capture(page, testInfo, "14-check-passed");

  const accept = changeActions(page).getByRole("button", {
    name: "Accept on new branch",
    exact: true,
  });
  await expect(accept).toBeEnabled();
  await expect(accept).toHaveAccessibleDescription(/Only whitespace was checked/);
  await clickAndWaitForRpc(page, accept, "devWorkspace/candidates/accept");

  const branch = await git(
    repository.path,
    "for-each-ref",
    "--format=%(refname:short)",
    "refs/heads/rakazo",
  );
  expect(branch).toMatch(/^rakazo\/add-release-notes-[0-9a-f]{8}$/);
  const commit = await git(repository.path, "rev-parse", branch);
  await expect(page.locator("main header").getByText("Accepted", { exact: true })).toBeVisible();
  await expect(changeActions(page).getByText(branch, { exact: true })).toBeVisible();
  await expect(changeActions(page).getByText(commit.slice(0, 7), { exact: true })).toBeVisible();
  await expect(
    changeActions(page).getByRole("button", { name: "Copy git switch", exact: true }),
  ).toBeVisible();
  await expect(
    changeActions(page).getByRole("button", { name: "Undo", exact: true }),
  ).toBeVisible();
  await capture(page, testInfo, "15-accepted");

  expect(await git(repository.path, "status", "--porcelain")).toBe("");
  expect(await git(repository.path, "branch", "--show-current")).toBe("main");
  expect(await git(repository.path, "show", `${branch}:${file}`)).toBe(line);

  await clickAndWaitForRpc(
    page,
    changeActions(page).getByRole("button", { name: "Undo", exact: true }),
    "devWorkspace/candidates/undoAccept",
  );
  expect(await git(repository.path, "for-each-ref", "refs/heads/rakazo")).toBe("");
  await expect(accept).toBeEnabled();

  await clickAndWaitForRpc(page, accept, "devWorkspace/candidates/accept");
  expect(
    await git(repository.path, "for-each-ref", "--format=%(refname:short)", "refs/heads/rakazo"),
  ).toBe(branch);
  expect(await git(repository.path, "status", "--porcelain")).toBe("");
});

function review(page: Page) {
  return page.getByRole("complementary", { name: "Review" });
}

function changeActions(page: Page) {
  return page.getByRole("region", { name: "Change actions" });
}

function conversation(page: Page) {
  return page.getByRole("region", { name: "Task conversation" });
}

async function capture(page: Page, testInfo: TestInfo, name: string) {
  await writeFile(
    testInfo.outputPath(`${name}.txt`),
    // biome-ignore lint/performance/useDomNodeTextContent: only text a reader can see is counted
    await page.evaluate(() => document.body.innerText),
  );
  for (const theme of ["dark", "light"] as const) {
    await page.evaluate((next) => {
      document.documentElement.dataset.theme = next;
      document.documentElement.style.colorScheme = next;
    }, theme);
    const screenshotPath = testInfo.outputPath(`${name}-${theme}.png`);
    await page.screenshot({ animations: "disabled", caret: "hide", path: screenshotPath });
    await testInfo.attach(`${name}-${theme}`, { contentType: "image/png", path: screenshotPath });
  }
}

async function enableProjectsAsOperator(spaceId: string) {
  const admin = ["--filter", "@rakazo/api", "exec", "tsx", "src/cli/admin.ts"];
  const { stdout } = await execute(
    "pnpm",
    [...admin, "space", "projects", spaceId, "enable", "--json"],
    { timeout: 60_000 },
  );
  expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toMatchObject({ spaceId, enabled: true });
}

async function seedRepository(root: string) {
  const name = `first-change-${randomUUID().slice(0, 8)}`;
  const repositoryPath = path.join(root, name);
  await mkdir(repositoryPath);
  await writeFile(path.join(repositoryPath, "README.md"), "# First change fixture\n");
  await git(repositoryPath, "init", "--quiet", "-b", "main");
  await git(repositoryPath, "add", "README.md");
  await git(repositoryPath, "commit", "--quiet", "-m", "Seed the fixture");
  return { name, path: repositoryPath };
}

async function git(repositoryPath: string, ...args: string[]) {
  const { stdout } = await execute("git", ["-C", repositoryPath, ...args], {
    env: {
      PATH: process.env.PATH,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "First Change",
      GIT_AUTHOR_EMAIL: "first-change@rakazo.test",
      GIT_COMMITTER_NAME: "First Change",
      GIT_COMMITTER_EMAIL: "first-change@rakazo.test",
    },
  });
  return stdout.trim();
}
