import { writeFile } from "node:fs/promises";
import type { Page, TestInfo } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { TaskPhase } from "../src/pages/projects/task-phase";
import { TASK_PHASE_TURN, TASK_PHASES } from "../src/pages/projects/task-phase";
import type { SetupState } from "./fixtures/projects-fixtures";
import { SETUP_FIXTURES, TASK_PHASE_FIXTURES } from "./fixtures/projects-fixtures";
import { captureScreenshot } from "./helpers/helpers";

test.use({ viewport: { width: 1440, height: 900 } });

const SETUP_TEXT: Record<SetupState, string> = {
  "space-not-enabled": "Development workspaces are disabled by this Space policy.",
  "no-workspace-roots": "Open an authorized project",
  "no-repository": "Open an authorized project",
  "no-project": "Open an authorized project",
  "no-tasks": "Create your first task in sample-repo",
};

for (const theme of ["dark", "light"] as const) {
  test(`pictures every Projects state in ${theme}`, async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));

    for (const phase of TASK_PHASES) {
      const scenario = `projects-task-${phase}`;
      await open(page, scenario, theme);
      await settledTask(page, phase);
      await picture(page, testInfo, scenario, theme);
      await writeFile(
        testInfo.outputPath(`${scenario}.json`),
        `${JSON.stringify({ waitingFor: TASK_PHASE_TURN[phase], ...(await visibleForm(page)) }, null, 2)}\n`,
      );
      expect(errors, scenario).toEqual([]);
    }

    for (const state of Object.keys(SETUP_FIXTURES) as SetupState[]) {
      const scenario = `projects-setup-${state}`;
      await open(page, scenario, theme);
      await expect(page.getByText(SETUP_TEXT[state], { exact: true })).toBeVisible();
      // With the Space off the page never reads its projects, so the task list stays loading.
      await expect(spinners(page)).toHaveCount(state === "space-not-enabled" ? 1 : 0);
      await picture(page, testInfo, scenario, theme);
      expect(errors, scenario).toEqual([]);
    }
  });
}

async function open(page: Page, scenario: string, theme: "dark" | "light") {
  await page.goto(`/e2e/fixtures/gallery.html?scenario=${scenario}&theme=${theme}`);
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
}

/** Waits until the task's row, conversation and inspector show what the fixture holds. */
async function settledTask(page: Page, phase: TaskPhase) {
  const { task, snapshot } = TASK_PHASE_FIXTURES[phase];
  // The task list leaves archived tasks out, so its page has no task to show.
  if (task.archivedAt) {
    await expect(page.getByText("Task unavailable", { exact: true })).toBeVisible();
    await expect(spinners(page)).toHaveCount(0);
    return;
  }
  await expect(selectedRow(page)).toBeVisible();
  await expect(inspector(page).getByRole("tabpanel")).toBeVisible();
  // The header names the model once the catalog and credentials have loaded.
  await expect(conversation(page).getByText("Claude Sonnet 4.6")).toBeVisible();
  const last = snapshot.messages.at(-1)!.blocks.at(-1)!;
  if (last.kind === "text" || last.kind === "progress" || last.kind === "ask") {
    await expect(conversation(page).getByText(last.text)).toBeVisible();
  }
  // A working agent's own spinner stays; only loading spinners have to finish.
  if (snapshot.run?.status !== "running") await expect(spinners(page)).toHaveCount(0);
}

async function picture(page: Page, testInfo: TestInfo, scenario: string, theme: "dark" | "light") {
  await page.evaluate(() => document.fonts.ready);
  await captureScreenshot(page, testInfo, `${scenario}-${theme}`);
  await writeFile(
    testInfo.outputPath(`${scenario}.txt`),
    // biome-ignore lint/performance/useDomNodeTextContent: only text a reader can see counts
    await page.evaluate(() => document.body.innerText),
  );
}

/** What a person has to tell this task's state by. Empty where the page shows no task. */
async function visibleForm(page: Page) {
  const header = conversation(page).locator("header");
  const panel = inspector(page).getByRole("tabpanel");
  const shown = (await inspector(page).count()) > 0;
  const tab = inspector(page).getByRole("tab", { selected: true });
  return {
    taskRow: shown ? await renderedText(selectedRow(page)) : null,
    headerBadges: await header.locator('[data-slot="badge"]').allInnerTexts(),
    headerButtons: await enabledButtons(header),
    inspectorBadges: await inspector(page).locator('[data-slot="badge"]').allInnerTexts(),
    openTab: shown ? await renderedText(tab) : null,
    openTabButtons: await enabledButtons(panel),
    // Buttons on the warning above the tabs, shown for an interrupted or drifted workspace.
    warningButtons: await enabledButtons(
      inspector(page).locator(':scope > div:not([data-slot="tabs"])'),
    ),
  };
}

async function enabledButtons(within: ReturnType<Page["locator"]>) {
  const names: string[] = [];
  for (const button of await within.getByRole("button", { disabled: false }).all()) {
    names.push((await button.getAttribute("aria-label")) ?? (await renderedText(button)));
  }
  return names;
}

/** The text a reader sees in one element, on one line. */
async function renderedText(element: ReturnType<Page["locator"]>) {
  const [text = ""] = await element.allInnerTexts();
  return text.replace(/\s+/g, " ").trim();
}

function spinners(page: Page) {
  return page.locator('[data-slot="spinner"]');
}

function selectedRow(page: Page) {
  return page
    .getByRole("complementary", { name: "Projects and tasks" })
    .locator('button[aria-current="page"]');
}

function conversation(page: Page) {
  return page.getByRole("region", { name: "Task conversation" });
}

function inspector(page: Page) {
  return page.getByRole("complementary", { name: "Task workspace" });
}
