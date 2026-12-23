import type { DevTaskDetail } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { TASK_PHASE_FIXTURES } from "../../../../e2e/fixtures/projects-fixtures";
import {
  acceptanceOf,
  acceptedBranchShortName,
  gitSwitchCommand,
  mayRunChecks,
  taskView,
} from "./task-view";

describe("gitSwitchCommand", () => {
  it("builds a plain command for safe rakazo branch names", () => {
    expect(acceptedBranchShortName("refs/heads/rakazo/add-petabyte-a1b2c3d4")).toBe(
      "rakazo/add-petabyte-a1b2c3d4",
    );
    expect(gitSwitchCommand("refs/heads/rakazo/add-petabyte-a1b2c3d4")).toBe(
      "git switch rakazo/add-petabyte-a1b2c3d4",
    );
  });

  it("quotes unusual or option-like branch names safely with an option separator", () => {
    expect(gitSwitchCommand("refs/heads/-leading-dash")).toBe("git switch -- '-leading-dash'");
    expect(gitSwitchCommand("refs/heads/rakazo/a'b$(id)")).toBe(
      "git switch -- 'rakazo/a'\\''b$(id)'",
    );
    expect(gitSwitchCommand("refs/heads/with space")).toBe("git switch -- 'with space'");
  });

  it("refuses control characters or newlines so pasting cannot execute extra commands", () => {
    expect(gitSwitchCommand("refs/heads/rakazo/ok\nrm -rf /")).toBeNull();
    expect(gitSwitchCommand("refs/heads/rakazo/ok\r")).toBeNull();
    expect(gitSwitchCommand("refs/heads/")).toBeNull();
  });
});

describe("taskView and acceptanceOf", () => {
  it("highlights Accept when verified or when the plan names no checks, and keeps Redo primary on failed checks", () => {
    expect(taskView(TASK_PHASE_FIXTURES.verified.task).next).toBe("accept");
    expect(taskView(TASK_PHASE_FIXTURES.changed.task).next).toBe("run-checks");
    expect(taskView(TASK_PHASE_FIXTURES.check_failed.task).next).toBe("redo");

    const noChecks: DevTaskDetail = {
      ...TASK_PHASE_FIXTURES.changed.task,
      plans: [{ ...TASK_PHASE_FIXTURES.changed.task.plans[0]!, namedChecks: [] }],
    };
    expect(taskView(noChecks).next).toBe("accept");
  });

  it("reads present, moved, gone, and leftover branch states from the active candidate", () => {
    const accepted = TASK_PHASE_FIXTURES.accepted.task;
    const present = taskView(accepted);
    expect(present.turn).toBe("closed");
    expect(present.next).toBe("copy");
    expect(present.acceptance).toMatchObject({
      kind: "accepted",
      branch: "rakazo/add-petabyte-support-a1b2c3d4",
      shortCommit: "abcdef1",
      refState: "present",
    });
    expect(mayRunChecks(accepted, present)).toBe(true);

    const moved: DevTaskDetail = {
      ...accepted,
      activeCandidate: { ...accepted.activeCandidate!, acceptedRefState: "moved" },
    };
    expect(taskView(moved).next).toBe("copy");
    expect(acceptanceOf(moved)).toMatchObject({ kind: "accepted", refState: "moved" });

    const gone: DevTaskDetail = {
      ...accepted,
      activeCandidate: { ...accepted.activeCandidate!, acceptedRefState: "gone" },
    };
    expect(taskView(gone).next).toBe("accept");
    expect(acceptanceOf(gone)).toMatchObject({ kind: "accepted", refState: "gone" });

    const leftover: DevTaskDetail = {
      ...TASK_PHASE_FIXTURES.verified.task,
      acceptedRef: accepted.acceptedRef,
      activeCandidate: {
        ...accepted.activeCandidate!,
        acceptedAt: null,
        acceptedRefState: "present",
      },
    };
    expect(taskView(leftover)).toMatchObject({
      next: "undo",
      acceptance: { kind: "leftover_branch", branch: "rakazo/add-petabyte-support-a1b2c3d4" },
    });

    const leftoverStopped: DevTaskDetail = { ...leftover, phase: "stopped" };
    expect(taskView(leftoverStopped).next).toBe("continue");
  });

  it("offers no go-ahead on a task stopped before it has a plan", () => {
    const stopped: DevTaskDetail = { ...TASK_PHASE_FIXTURES.new.task, phase: "stopped" };
    expect(taskView(stopped).next).toBe("message");
  });
});
