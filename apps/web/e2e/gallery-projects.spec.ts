import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import type { Page, TestInfo } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { hasReview } from "../src/pages/projects/task/task-view";
import type { TaskPhase } from "../src/pages/projects/task-phase";
import { TASK_PHASE_TURN, TASK_PHASES } from "../src/pages/projects/task-phase";
import type { SetupState } from "./fixtures/projects-fixtures";
import { now, SETUP_FIXTURES, TASK_PHASE_FIXTURES } from "./fixtures/projects-fixtures";
import { captureScreenshot } from "./helpers/helpers";

test.use({ viewport: { width: 1440, height: 900 } });

const SETUP_TEXT: Record<SetupState, string> = {
  "space-not-enabled": "Development workspaces are disabled by this Space policy.",
  "no-workspace-roots": "No repository to open",
  "no-repository":
    "A Git repository shows here once it has a commit and is in a folder this server may open.",
  "no-project": "What should change in sample-repo?",
  "no-tasks-unopened-repository": "What should change in sample-repo?",
};

for (const theme of ["dark", "light"] as const) {
  test(`pictures every Projects state in ${theme}`, async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    // A live screen counts seconds, and two pictures of one state must be the same picture.
    await page.clock.setFixedTime(Date.parse(now) + 5 * 60_000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));

    const looks = new Map<string, TaskPhase[]>();
    for (const phase of TASK_PHASES) {
      const scenario = `projects-task-${phase}`;
      await open(page, scenario, theme);
      await settledTask(page, phase);
      const look = await picture(page, testInfo, scenario, theme);
      await writeFile(
        testInfo.outputPath(`${scenario}.json`),
        `${JSON.stringify({ waitingFor: TASK_PHASE_TURN[phase], ...(await visibleForm(page)) }, null, 2)}\n`,
      );
      looks.set(look, [...(looks.get(look) ?? []), phase]);
      expect(errors, scenario).toEqual([]);
    }
    expect(
      [...looks.values()].filter((phases) => phases.length > 1),
      "task phases that look the same",
    ).toEqual([]);

    for (const state of Object.keys(SETUP_FIXTURES) as SetupState[]) {
      const scenario = `projects-setup-${state}`;
      await open(page, scenario, theme);
      const text = SETUP_TEXT[state];
      await expect(
        page.getByText(text, { exact: true }).or(page.getByPlaceholder(text)),
      ).toBeVisible();
      await expect(spinners(page)).toHaveCount(0);
      await picture(page, testInfo, scenario, theme);
      expect(errors, scenario).toEqual([]);
    }

    await open(page, "projects-task-accepted-moved", theme);
    await expect(
      page.locator("main header").getByText("Accepted, branch moved", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("Branch moved since accept. Undo leaves it in place.", { exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Copy git switch", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Undo", exact: true })).toBeVisible();
    await expect(spinners(page)).toHaveCount(0);
    await picture(page, testInfo, "projects-task-accepted-moved", theme);
    expect(errors, "projects-task-accepted-moved").toEqual([]);

    await open(page, "projects-task-accepted-gone", theme);
    await expect(
      page.locator("main header").getByText("Accepted, branch removed", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText("Branch removed from repository", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Copy git switch", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Accept", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Clear accepted", exact: true })).toBeVisible();
    await expect(spinners(page)).toHaveCount(0);
    await picture(page, testInfo, "projects-task-accepted-gone", theme);
    expect(errors, "projects-task-accepted-gone").toEqual([]);

    await open(page, "projects-task-accepted-leftover", theme);
    await expect(
      page.getByText("Branch still exists in repository", { exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Copy git switch", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Accept", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Remove branch", exact: true })).toBeVisible();
    await expect(spinners(page)).toHaveCount(0);
    await picture(page, testInfo, "projects-task-accepted-leftover", theme);
    expect(errors, "projects-task-accepted-leftover").toEqual([]);

    await open(page, "projects-task-changed-no-checks", theme);
    await expect(page.getByRole("button", { name: "Accept", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Run checks", exact: true })).toHaveCount(0);
    await expect(spinners(page)).toHaveCount(0);
    await picture(page, testInfo, "projects-task-changed-no-checks", theme);
    expect(errors, "projects-task-changed-no-checks").toEqual([]);

    await open(page, "projects-task-verified", theme);
    await page.getByRole("button", { name: "Preferences", exact: true }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await picture(page, testInfo, "projects-preferences", theme);
    expect(errors, "projects-preferences").toEqual([]);

    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, "projects-setup-space-not-enabled", theme);
    await expect(page.getByRole("button", { name: "Copy command", exact: true })).toBeVisible();
    await expect(page.getByText("Product", { exact: true })).toBeVisible();
    await picture(page, testInfo, "projects-narrow-setup", theme);

    await open(page, "projects-setup-no-repository", theme);
    await expect(page.getByText(SETUP_TEXT["no-repository"], { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Copy setting", exact: true })).toHaveCount(0);
    await picture(page, testInfo, "projects-narrow-no-repository", theme);

    await open(page, "projects-task-verified", theme);
    await page.getByRole("button", { name: "Tasks", exact: true }).click();
    await picture(page, testInfo, "projects-narrow-rail", theme);
    expect(errors, "projects-narrow-rail").toEqual([]);

    await open(page, "projects-task-accepted", theme);
    await expect(page.getByRole("button", { name: "Copy git switch", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Undo", exact: true })).toBeVisible();
    await expect(spinners(page)).toHaveCount(0);
    await picture(page, testInfo, "projects-narrow-accepted", theme);
    expect(errors, "projects-narrow-accepted").toEqual([]);
  });
}

async function open(page: Page, scenario: string, theme: "dark" | "light") {
  await page.goto(`/e2e/fixtures/gallery.html?scenario=${scenario}&theme=${theme}`);
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
}

async function settledTask(page: Page, phase: TaskPhase) {
  const { task, snapshot } = TASK_PHASE_FIXTURES[phase];
  if (task.archivedAt) {
    await expect(page.getByText("Task unavailable", { exact: true })).toBeVisible();
    await expect(spinners(page)).toHaveCount(0);
    return;
  }
  await expect(selectedRow(page)).toBeVisible();
  await expect(review(page)).toHaveCount(hasReview(task) ? 1 : 0);
  await expect(permissions(page)).toBeVisible();
  const last = snapshot.messages.at(-1)!.blocks.at(-1)!;
  if (last.kind === "text" || last.kind === "progress" || last.kind === "ask") {
    await expect(conversation(page).getByText(last.text)).toBeVisible();
  }
  if (TASK_PHASE_TURN[phase] !== "agent" && snapshot.run?.status !== "running") {
    await expect(spinners(page)).toHaveCount(0);
  }
}

async function picture(page: Page, testInfo: TestInfo, scenario: string, theme: "dark" | "light") {
  await page.evaluate(() => document.fonts.ready);
  await captureScreenshot(page, testInfo, `${scenario}-${theme}`);
  const png = await readFile(testInfo.outputPath(`${scenario}-${theme}.png`));
  await writeFile(
    testInfo.outputPath(`${scenario}.txt`),
    // biome-ignore lint/performance/useDomNodeTextContent: only text a reader can see counts
    await page.evaluate(() => document.body.innerText),
  );
  return createHash("sha256").update(png).digest("hex");
}

async function visibleForm(page: Page) {
  const header = page.locator("main header");
  const shown = (await selectedRow(page).count()) > 0;
  return {
    taskRow: shown ? await renderedText(selectedRow(page)) : null,
    headerBadges: await header.locator('[data-slot="badge"]').allInnerTexts(),
    headerButtons: await enabledButtons(header),
    permissions: shown ? await renderedText(permissions(page)) : null,
    conversationButtons: await enabledButtons(conversation(page)),
    reviewBadges: await review(page).locator('[data-slot="badge"]').allInnerTexts(),
    reviewButtons: await enabledButtons(review(page)),
    changeButtons: await enabledButtons(page.getByRole("region", { name: "Change actions" })),
  };
}

async function enabledButtons(within: ReturnType<Page["locator"]>) {
  const names: string[] = [];
  for (const button of await within.getByRole("button", { disabled: false }).all()) {
    names.push((await button.getAttribute("aria-label")) ?? (await renderedText(button)));
  }
  return names;
}

async function renderedText(element: ReturnType<Page["locator"]>) {
  const [text = ""] = await element.allInnerTexts();
  return text.replace(/\s+/g, " ").trim();
}

function spinners(page: Page) {
  return page.locator('[data-slot="spinner"]');
}

function selectedRow(page: Page) {
  return page
    .getByRole("complementary", { name: "Repositories and tasks" })
    .locator('button[aria-current="page"]');
}

function permissions(page: Page) {
  return page.getByRole("region", { name: "Agent permissions" });
}

function conversation(page: Page) {
  return page.getByRole("region", { name: "Task conversation" });
}

function review(page: Page) {
  return page.getByRole("complementary", { name: "Review" });
}
