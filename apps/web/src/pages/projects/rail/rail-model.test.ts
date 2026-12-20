import type { DevTaskSummary } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  sampleProject,
  summaryOf,
  TASK_PHASE_FIXTURES,
} from "../../../../e2e/fixtures/projects-fixtures";
import type { TaskPhase } from "../task-phase";
import { railRepositories } from "./rail-model";

function row(phase: TaskPhase, open = false) {
  const { task } = TASK_PHASE_FIXTURES[phase];
  return railRepositories([sampleProject], [summaryOf(task)], open ? task : null)[0]!.tasks[0]!;
}

describe("rail rows", () => {
  it("claims no turn for a task whose server sends no phase", () => {
    const { phase: _phase, ...older } = summaryOf(TASK_PHASE_FIXTURES.working.task);
    const [repository] = railRepositories(
      [sampleProject],
      [older as DevTaskSummary],
      TASK_PHASE_FIXTURES.working.task,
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
