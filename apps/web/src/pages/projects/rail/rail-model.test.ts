import type { DevTaskSummary } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  sampleCapabilities,
  sampleProject,
  summaryOf,
  TASK_PHASE_FIXTURES,
} from "../../../../e2e/fixtures/projects-fixtures";
import type { TaskPhase } from "../task-phase";
import { railRepositories, setupLines } from "./rail-model";

function row(phase: TaskPhase, open = false) {
  const { task } = TASK_PHASE_FIXTURES[phase];
  return railRepositories([sampleProject], [summaryOf(task)], open ? task : null, [])[0]!.tasks[0]!;
}

describe("rail rows", () => {
  it("claims no turn for a task whose server sends no phase", () => {
    const { phase: _phase, ...older } = summaryOf(TASK_PHASE_FIXTURES.working.task);
    const [repository] = railRepositories(
      [sampleProject],
      [older as DevTaskSummary],
      TASK_PHASE_FIXTURES.working.task,
      [],
    );
    expect(repository!.tasks[0]!.turn).toBe("unknown");
  });

  it("reports the checks only once they passed or failed", () => {
    expect(row("verified").checks).toBe("passed");
    expect(row("check_failed").checks).toBe("failed");
    expect(row("checking").checks).toBeNull();
    expect(row("changed").checks).toBeNull();
  });

  it("counts changed lines for the open task, whose full record has them", () => {
    expect(row("changed", true).stats).toEqual({ additions: 1, deletions: 0 });
    expect(row("changed").stats).toBeNull();
  });
});

describe("repositories not opened yet", () => {
  const [repository] = sampleCapabilities.authorizedRepositories;
  const docs = { ...repository!, repositoryKey: "root0:docs-site", displayName: "docs-site" };

  it("follows the opened ones, without listing an opened one twice", () => {
    const rows = railRepositories([sampleProject], [], null, [repository!, docs]);
    expect(rows.map((row) => [row.name, row.projectId])).toEqual([
      ["sample-repo", "proj-1"],
      ["docs-site", null],
    ]);
  });
});

describe("setup lines", () => {
  const unconfigured = {
    ...sampleCapabilities,
    workspaceConfigured: false,
    spaceAllowed: false,
    authorizedRepositories: [],
  };

  it("lists what an operator still has to type, in the order to type it", () => {
    const lines = setupLines(unconfigured, "space-7");
    expect(lines.map((line) => line.kind)).toEqual(["env", "command"]);
    expect(lines[1]!.text).toContain("space-7");
  });

  it("asks for a repository root when everything is on but no repository is listed", () => {
    const empty = { ...unconfigured, workspaceConfigured: true, spaceAllowed: true };
    expect(setupLines(empty, "space-7").map((line) => line.kind)).toEqual(["env"]);
  });

  it("asks only for the command when roots are set and the Space has Projects off", () => {
    const off = { ...unconfigured, workspaceConfigured: true };
    expect(setupLines(off, "space-7").map((line) => line.kind)).toEqual(["command"]);
  });

  it("asks for nothing once a repository is listed", () => {
    expect(setupLines(sampleCapabilities, "space-7")).toEqual([]);
  });
});
