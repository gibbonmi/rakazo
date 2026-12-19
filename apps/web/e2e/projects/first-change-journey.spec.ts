import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { Page, TestInfo } from "@playwright/test";
import { test as base, expect } from "@playwright/test";
import type { DedicatedApi } from "../helpers/dedicated-api";
import { startDedicatedApi } from "../helpers/dedicated-api";
import {
  chooseOption,
  clickAndWaitForRpc,
  completeOnboarding,
  rpc,
  signup,
} from "../helpers/helpers";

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

// The job a first-time engineer does: open the app, add a repository, describe a change, see the
// plan, watch the work, read the diff and the checks, then take the change. Each step is captured
// in both themes so a redesign can be compared against it.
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

  await page.goto("/app/projects");
  await expect(
    page.getByRole("button", { name: "Open project", exact: true }).first(),
  ).toBeVisible();
  await capture(page, testInfo, "03-projects-empty");

  await page.getByRole("button", { name: "Open project", exact: true }).first().click();
  const openDialog = page.getByRole("dialog");
  await chooseOption(openDialog.locator("#dev-project-repo"), `${repository.name} (main)`);
  await capture(page, testInfo, "04-open-project-dialog");
  await clickAndWaitForRpc(
    page,
    openDialog.getByRole("button", { name: "Open project", exact: true }),
    "devWorkspace/projects/create",
  );
  await expect(page.getByRole("button", { name: "New task", exact: true }).first()).toBeVisible();
  await capture(page, testInfo, "05-project-without-tasks");

  await page.getByRole("button", { name: "New task", exact: true }).first().click();
  const taskDialog = page.getByRole("dialog");
  await taskDialog.locator("#dev-task-title").fill("Add release notes");
  await taskDialog
    .locator("#dev-task-prompt")
    .fill(`Plan it: create ${file} containing "${line}".`);
  await capture(page, testInfo, "06-new-task-dialog");
  await clickAndWaitForRpc(
    page,
    taskDialog.getByRole("button", { name: "Create task", exact: true }),
    "devWorkspace/tasks/create",
  );
  await expect(inspector(page).getByText(`Create ${file} containing`)).toBeVisible();
  await expect(conversation(page).getByText("Plan saved for your approval.")).toBeVisible();
  await capture(page, testInfo, "07-plan-waiting-for-approval");

  await clickAndWaitForRpc(
    page,
    inspector(page).getByRole("button", { name: "Approve plan v1", exact: true }),
    "devWorkspace/plans/approve",
  );
  await expect(
    inspector(page).getByRole("button", { name: "Continue implementing", exact: true }),
  ).toBeVisible();
  await capture(page, testInfo, "08-plan-approved");

  await clickAndWaitForRpc(
    page,
    inspector(page).getByRole("button", { name: "Continue implementing", exact: true }),
    "threads/send",
  );
  await expect(conversation(page).getByText(`Created ${file}. Ready for review.`)).toBeVisible();
  await expect(inspector(page).getByRole("tab", { name: "Changes (1)" })).toBeVisible();
  await capture(page, testInfo, "09-work-finished");

  await inspector(page).getByRole("tab", { name: "Changes (1)" }).click();
  await expect(inspector(page).getByRole("button", { name: line })).toBeVisible();
  await capture(page, testInfo, "10-changes");

  await inspector(page).getByRole("button", { name: line }).click();
  await inspector(page).getByLabel("Line feedback comment").fill("Use a shorter line");
  await capture(page, testInfo, "11-line-feedback");
  await inspector(page).getByRole("button", { name: "Cancel", exact: true }).click();

  await inspector(page).getByRole("tab", { name: "Checks" }).click();
  await expect(
    inspector(page).getByRole("button", { name: "Approve checks", exact: true }),
  ).toBeVisible();
  await capture(page, testInfo, "12-checks-need-approval");

  await clickAndWaitForRpc(
    page,
    inspector(page).getByRole("button", { name: "Approve checks", exact: true }),
    "devWorkspace/plans/approve",
  );
  await expect(inspector(page).getByRole("button", { name: "Run", exact: true })).toBeEnabled();
  await capture(page, testInfo, "13-checks-approved");

  await clickAndWaitForRpc(
    page,
    inspector(page).getByRole("button", { name: "Run", exact: true }),
    "devWorkspace/checks/run",
  );
  await expect(inspector(page).getByText("Passed", { exact: true })).toHaveCount(1);
  await capture(page, testInfo, "14-check-passed");

  await inspector(page).getByRole("tab", { name: "Changes (1)" }).click();
  const download = page.waitForEvent("download");
  await inspector(page).getByRole("button", { name: "Export patch", exact: true }).click();
  const patch = await readFile(await (await download).path(), "utf8");
  await capture(page, testInfo, "15-patch-exported");

  // Today the change reaches the repository only by hand, outside the app.
  const patchFile = testInfo.outputPath("first-change.patch");
  await writeFile(patchFile, patch);
  expect(await git(repository.path, "status", "--porcelain")).toBe("");
  await git(repository.path, "apply", patchFile);
  expect(await readFile(path.join(repository.path, file), "utf8")).toBe(`${line}\n`);
});

function inspector(page: Page) {
  return page.getByRole("complementary", { name: "Task workspace" });
}

function conversation(page: Page) {
  return page.getByRole("region", { name: "Task conversation" });
}

async function capture(page: Page, testInfo: TestInfo, name: string) {
  // The words on screen at this step, so the count can be compared across designs.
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
  // Startup logs may precede the result, which is the last line.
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
