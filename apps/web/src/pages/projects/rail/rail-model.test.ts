import { describe, expect, it } from "vitest";
import {
  sampleProject,
  summaryOf,
  TASK_PHASE_FIXTURES,
} from "../../../../e2e/fixtures/projects-fixtures";
import { TASK_PHASES } from "../task-phase";
import { railRepositories } from "./rail-model";

const other = { ...sampleProject, id: "proj-2", repositoryKey: "root0:other", name: "other" };

function rows(phase: (typeof TASK_PHASES)[number], open = false) {
  const { task, snapshot } = TASK_PHASE_FIXTURES[phase];
  const runStatus = snapshot.run?.status ?? null;
  return railRepositories(
    [sampleProject, other],
    [summaryOf(task)],
    open ? { task, runStatus } : null,
  );
}

describe("rail rows", () => {
  it.each(TASK_PHASES)("reads %s for the open task", (phase) => {
    expect(rows(phase, true)[0]!.tasks[0]!.phase).toBe(phase);
  });

  it("puts each task under its own project", () => {
    const [mine, theirs] = rows("changed");
    expect(mine!.tasks).toHaveLength(1);
    expect(theirs!.tasks).toEqual([]);
  });

  it("reports the checks only once they passed or failed", () => {
    expect(rows("verified", true)[0]!.tasks[0]!.checks).toBe("passed");
    expect(rows("check_failed", true)[0]!.tasks[0]!.checks).toBe("failed");
    expect(rows("checking", true)[0]!.tasks[0]!.checks).toBeNull();
    expect(rows("changed", true)[0]!.tasks[0]!.checks).toBeNull();
  });

  it("counts changed lines for the open task, whose full record has them", () => {
    expect(rows("changed", true)[0]!.tasks[0]!.stats).toEqual({ additions: 1, deletions: 0 });
    expect(rows("changed")[0]!.tasks[0]!.stats).toBeNull();
  });
});
