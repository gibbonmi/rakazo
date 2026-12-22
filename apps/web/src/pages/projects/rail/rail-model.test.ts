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
  it("only marks a confirmed reply on a new task without changing its turn", () => {
    expect(row("new").answered).toBe(false);
    for (const phase of [
      "new",
      "asking",
      "failed",
      "planning",
      "plan_ready",
      "checking",
      "accepted",
      "archived",
    ] as const) {
      const summary = { ...summaryOf(TASK_PHASE_FIXTURES[phase].task), hasAnswer: true };
      const [repo] = railRepositories([sampleProject], [summary], null, []);
      expect(repo!.tasks[0]).toMatchObject({ answered: phase === "new", turn: row(phase).turn });
    }
  });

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

  it("marks an accepted task as closed with the accepted branch fact", () => {
    expect(row("accepted")).toMatchObject({
      turn: "closed",
      checks: null,
      accepted: "present",
    });
    expect(row("verified")).toMatchObject({
      turn: "you",
      checks: "passed",
      accepted: null,
    });
  });

  it("reflects moved or removed branch state on the open accepted task without changing unopened list rows", () => {
    const accepted = TASK_PHASE_FIXTURES.accepted.task;
    const moved = {
      ...accepted,
      activeCandidate: { ...accepted.activeCandidate!, acceptedRefState: "moved" as const },
    };
    const gone = {
      ...accepted,
      activeCandidate: { ...accepted.activeCandidate!, acceptedRefState: "gone" as const },
    };
    const otherAccepted = {
      ...accepted,
      id: "task-2",
      title: "Other accepted task",
    };

    const movedRows = railRepositories(
      [sampleProject],
      [summaryOf(moved), summaryOf(otherAccepted)],
      moved,
      [],
    )[0]!.tasks;
    expect(movedRows[0]!.accepted).toBe("moved");
    expect(movedRows[1]!.accepted).toBe("present");

    const goneRows = railRepositories([sampleProject], [summaryOf(gone)], gone, [])[0]!.tasks;
    expect(goneRows[0]!.accepted).toBe("gone");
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

  it("tells rows that would read the same apart by the shortest end of their path", () => {
    const app = (repositoryKey: string, defaultBaseRef = "main") => ({
      ...repository!,
      repositoryKey,
      displayName: "app",
      defaultBaseRef,
    });
    const rows = railRepositories([], [], null, [
      app("work/app"),
      app("personal/app"),
      app("app"),
      app("tools/app", "develop"),
      docs,
    ]);
    expect(rows.map((row) => row.label)).toEqual([
      "work/app",
      "personal/app",
      "app",
      "app",
      "docs-site",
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
  const space = { id: "space-7", name: "Team" };

  it("lists what an operator still has to type, in the order to type it", () => {
    expect(setupLines(unconfigured, space).map((line) => line.kind)).toEqual(["env", "command"]);
  });

  it("says what a repository needs, not a setting, when roots are set but none is listed", () => {
    const empty = { ...unconfigured, workspaceConfigured: true, spaceAllowed: true };
    expect(setupLines(empty, space).map((line) => line.kind)).toEqual(["eligibility"]);
  });

  it("asks only for the command when roots are set and the Space has Projects off", () => {
    const off = { ...unconfigured, workspaceConfigured: true };
    expect(setupLines(off, space).map((line) => line.kind)).toEqual(["command"]);
  });

  it("asks for nothing once a repository is listed", () => {
    expect(setupLines(sampleCapabilities, space)).toEqual([]);
  });
});
