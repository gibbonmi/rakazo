import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EXAMPLE_ROWS } from "./example-rows.test-support.mjs";
import { VARIANTS } from "./make-practice-repo.mjs";
import {
  PAUSE_COLUMNS,
  PLAN,
  parseCsv,
  SHEET_COLUMNS,
  STALL_COLUMNS,
  summarise as summariseAll,
} from "./summarise.mjs";

const csvCell = (value) => (/[",\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value);
const csv = (columns, rows) =>
  [
    columns.join(","),
    ...rows.map((row) => columns.map((name) => csvCell(row[name] ?? "")).join(",")),
  ].join("\n");

const NAMES = { old: "build-2", new: "build-1", t3: "build-3" };

function session(participant, condition, fields = {}) {
  const position = PLAN[participant].findIndex((entry) => entry.startsWith(`${condition} `));
  const variant = PLAN[participant][position].split(" ")[1];
  const finished = (fields.outcome ?? "unaided") !== "unfinished";
  return {
    participant,
    condition,
    order_position: String(position + 1),
    build: `${NAMES[condition]} ${condition === "t3" ? "T3 Code 1.0, default mode, project folder" : "abc1234"}`,
    model: "example-model",
    task: finished ? `${variant}/${VARIANTS[variant].faults[0].id}` : `${variant}/none`,
    start_state: condition === "t3" ? "model+repo-added" : "account+model+projects-on",
    checks: condition === "t3" ? "none" : "whitespace+repo-tests",
    start: "10:00:00",
    first_message_sent: "10:01:00",
    accepted: finished ? "10:05:00" : "",
    made_by: finished ? "agent" : "none",
    outcome: "unaided",
    assists: "0",
    stalls_over_30s: "0",
    ease_rating: "5",
    ...fields,
  };
}

const clock = (at) =>
  [Math.floor(at / 3600), Math.floor(at / 60) % 60, at % 60]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
const clockSeconds = (time) => time.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);

const stall = (participant, condition, { seconds = 90, ...fields } = {}) => {
  const start = fields.start ?? "10:02:00";
  return {
    participant,
    condition,
    start,
    end: clock(clockSeconds(start) + seconds),
    step: "accept",
    looking_for: "a way to commit",
    said: "",
    ...fields,
  };
};

const pause = (participant, condition, start, end) => ({
  participant,
  condition,
  start,
  end,
  reason: "verifier error",
});

function fullSheet(overrides = {}) {
  return Object.entries(PLAN).flatMap(([participant, conditions]) =>
    conditions.map((entry) => {
      const condition = entry.split(" ")[0];
      return session(participant, condition, overrides[`${participant} ${condition}`]);
    }),
  );
}

const sheet = (rows) => csv(SHEET_COLUMNS, rows);
const stalls = (rows) => csv(STALL_COLUMNS, rows);
const pauses = (rows) => csv(PAUSE_COLUMNS, rows);
const summarise = (sheetText, stallsText, options = {}) =>
  summariseAll(sheetText, stallsText, options.pauses ?? pauses([]), options);

test("the summary keeps first encounters apart and counts only the agent's unaided fix as success", () => {
  const rows = fullSheet({
    "P1 new": { accepted: "10:04:10", stalls_over_30s: "1" },
    "P4 new": { outcome: "unfinished", assists: "2", stalls_over_30s: "1" },
    "P2 new": { made_by: "hand" },
    "P3 new": { outcome: "aided", assists: "1" },
    "P2 old": { stalls_over_30s: "1" },
  });
  const log = [
    stall("P1", "new", { step: "plan", seconds: 61 }),
    stall("P4", "new", { step: "plan", seconds: 120 }),
    stall("P2", "old", { step: "accept" }),
  ];
  const output = summarise(sheet(rows), stalls(log));
  assert.match(output, /^15 sessions from 5 participants, 3 stalls\.\n/);
  const group = (condition, encounter) => {
    const section = output.slice(output.indexOf(`\n${condition}: `)).split("\n\n")[0];
    const lines = section.split("\n");
    const at = lines.findIndex((line) => line.startsWith(`  ${encounter} (`));
    return lines.slice(at, at + 6).join("\n");
  };
  const expect = {
    "old first encounter": [
      "P2, P5",
      "2 of 2",
      "aided 0, typed the fix by hand 0, unfinished 0",
      "P2 300, P5 300",
      "accept 1",
    ],
    "old later encounter": [
      "P1, P3, P4",
      "3 of 3",
      "aided 0, typed the fix by hand 0, unfinished 0",
      "P1 300, P3 300, P4 300",
      "accept 0",
    ],
    "new first encounter": [
      "P1, P4",
      "1 of 2",
      "aided 0, typed the fix by hand 0, unfinished 1",
      "P1 250",
      "plan 2",
    ],
    "new later encounter": [
      "P2, P3, P5",
      "1 of 3",
      "aided 1, typed the fix by hand 1, unfinished 0",
      "P5 300",
      "plan 0",
    ],
    "t3 first encounter": [
      "P3",
      "1 of 1",
      "aided 0, typed the fix by hand 0, unfinished 0",
      "P3 300",
      "open n/a",
    ],
    "t3 later encounter": [
      "P1, P2, P4, P5",
      "4 of 4",
      "aided 0, typed the fix by hand 0, unfinished 0",
      "P1 300, P2 300, P4 300, P5 300",
      "add repository n/a",
    ],
  };
  for (const [name, [people, unaided, others, seconds, step]] of Object.entries(expect)) {
    const [condition, ...encounter] = name.split(" ");
    const lines = group(condition, encounter.join(" ")).split("\n");
    assert.equal(lines[0], `  ${encounter.join(" ")} (${people}):`, name);
    assert.ok(lines[1].includes(`${unaided} committed the agent's fix unaided`), name);
    assert.ok(lines[2].endsWith(others), name);
    assert.ok(lines[3].endsWith(`unaided fix: ${seconds}`), name);
    assert.ok(lines[4].includes(step), name);
  }
  assert.match(
    output,
    /\nnew: .*\n {2}all encounters, steps where 2 or more people stalled over 60 s: plan \(P1, P4\)\n/,
  );
  assert.equal(
    output.match(/all encounters, steps where 2 or more people stalled over 60 s: none/g).length,
    2,
  );
  assert.match(
    output,
    /\nThese are counts from 5 people, with learning between conditions, not rates\.\n$/,
  );
});

test("an incomplete sheet is refused, or with --interim says it decides nothing", () => {
  const rows = [session("P1", "new"), session("P1", "old")];
  assert.throws(
    () => summarise(sheet(rows), stalls([])),
    /^Error: The sheet has 2 of 15 sessions\. Pass --interim to summarise an incomplete sheet\.$/,
  );
  const output = summarise(sheet(rows), stalls([]), { interim: true });
  assert.equal(
    output.split("\n")[0],
    "Interim: 2 of 15 sessions. This summary is incomplete and decides nothing.",
  );
  assert.equal(
    output.trimEnd().split("\n").at(-1),
    "These are counts from 1 person, with learning between conditions, not rates.",
  );
});

test("a step where two people stalled counts across first and later encounters", () => {
  const rows = fullSheet({
    "P1 new": { stalls_over_30s: "1" },
    "P2 new": { stalls_over_30s: "1" },
  });
  const log = [
    stall("P1", "new", { step: "accept", seconds: 65 }),
    stall("P2", "new", { step: "accept", seconds: 65 }),
  ];
  const output = summarise(sheet(rows), stalls(log));
  const newBuild = output.slice(output.indexOf("new: "), output.indexOf("t3: "));
  assert.match(
    newBuild,
    /^ {2}all encounters, steps where 2 or more people stalled over 60 s: accept \(P1, P2\)$/m,
  );
  assert.equal(
    newBuild.match(/^ {4}steps where 2 or more people stalled over 60 s: none$/gm).length,
    2,
  );
});

test("a stall of exactly 60 s is not over 60 s", () => {
  const rows = fullSheet({
    "P1 new": { stalls_over_30s: "1" },
    "P2 new": { stalls_over_30s: "1" },
  });
  const both = (seconds) =>
    summarise(
      sheet(rows),
      stalls([
        stall("P1", "new", { step: "plan", seconds }),
        stall("P2", "new", { step: "plan", seconds }),
      ]),
    );
  const pooled = (steps) =>
    new RegExp(
      `new: Rakazo with the redesign\n  all encounters, steps where 2 or more people stalled over 60 s: ${steps}\n`,
    );
  assert.match(both(60), pooled("none"));
  assert.match(both(61), pooled("plan \\(P1, P2\\)"));
});

test("a step done before the clock starts cannot hold a stall", () => {
  const rows = fullSheet({ "P3 t3": { stalls_over_30s: "1" } });
  assert.throws(
    () => summarise(sheet(rows), stalls([stall("P3", "t3", { step: "open" })])),
    /stalls row 2 \(P3\): step open is done before the clock starts in t3/,
  );
  assert.throws(
    () => summarise(sheet(rows), stalls([stall("P3", "t3", { step: "add repository" })])),
    /step add repository is done before the clock starts in t3/,
  );
});

test("each condition keeps one neutral name across the sheet", () => {
  const refused = (overrides, message) =>
    assert.throws(() => summarise(sheet(fullSheet(overrides)), stalls([])), message);
  refused(
    { "P1 new": { build: "new abc1234" } },
    /row 2 \(P1\): build must start with build-1, build-2 or build-3/,
  );
  refused({ "P1 old": { build: "build-1 abc1234" } }, /build-1 names both new and old/);
  refused({ "P2 old": { build: "build-3 abc1234" } }, /old is build-2 in row \d+ but build-3 here/);
});

test("review 6, medium 4: every session of a Rakazo condition runs one commit", () => {
  assert.throws(
    () => summarise(sheet(fullSheet({ "P4 new": { build: "build-1 def5678" } })), stalls([])),
    /row \d+ \(P4\): new is build-1 abc1234 in row \d+ but build-1 def5678 here/,
  );
  assert.match(
    summarise(
      sheet(fullSheet({ "P4 t3": { build: "build-3 T3 Code 1.0, default mode, another folder" } })),
      stalls([]),
    ),
    /^15 sessions/,
  );
});

test("review 3, medium 6: the script takes pauses out of every duration, so a stall's length is not the facilitator's choice", () => {
  const rows = fullSheet({
    "P1 new": { first_message_sent: "10:00:50", stalls_over_30s: "1" },
    "P2 new": { first_message_sent: "10:00:50", stalls_over_30s: "1" },
  });
  const log = stalls([
    stall("P1", "new", { start: "10:00:50", end: "10:01:55", step: "accept" }),
    stall("P2", "new", { start: "10:00:50", end: "10:01:55", step: "accept" }),
  ]);
  const shared = (output) =>
    output.slice(output.indexOf("new: "), output.indexOf("t3: ")).split("\n")[1];
  assert.equal(
    shared(
      summarise(sheet(rows), log, { pauses: pauses([pause("P1", "new", "10:01:00", "10:01:30")]) }),
    ),
    "  all encounters, steps where 2 or more people stalled over 60 s: none",
  );
  assert.equal(
    shared(summarise(sheet(rows), log)),
    "  all encounters, steps where 2 or more people stalled over 60 s: accept (P1, P2)",
  );
  assert.throws(
    () =>
      summarise(sheet(rows), log, {
        pauses: pauses([pause("P1", "new", "10:00:55", "10:01:35")]),
      }),
    /stalls row 2 \(P1\): from 10:00:50 to 10:01:55 \(40 s of it paused\), it lasts 25 s of working time, under 30 s, so it is not a stall/,
  );
});

test("time the clock was paused does not count toward the cap or the seconds to the fix", () => {
  const late = { "P1 new": { accepted: "10:12:30" } };
  const pausedMinute = pauses([pause("P1", "new", "10:06:00", "10:07:00")]);
  const output = summarise(sheet(fullSheet(late)), stalls([]), { pauses: pausedMinute });
  assert.match(output, /seconds to the agent's unaided fix: P1 690/);
  assert.throws(
    () => summarise(sheet(fullSheet(late)), stalls([])),
    /accepted 10:12:30 is after 10:12:00, where the 720 s of working time end/,
  );
  assert.match(
    summarise(sheet(fullSheet()), stalls([]), {
      pauses: pauses([pause("P1", "new", "10:05:00", "10:05:40")]),
    }),
    /seconds to the agent's unaided fix: P1 300/,
  );
  const refused = (rows, message) =>
    assert.throws(
      () => summarise(sheet(fullSheet()), stalls([]), { pauses: pauses(rows) }),
      message,
    );
  refused(
    [pause("P1", "new", "10:02:00", "10:03:00"), pause("P1", "new", "10:02:30", "10:03:30")],
    /pauses row 3 \(P1\): it overlaps the pause in pauses row 2 of P1 new/,
  );
  refused(
    [pause("P1", "new", "09:59:00", "10:00:30")],
    /start 09:59:00 is before the session's start 10:00:00/,
  );
  refused([pause("P1", "new", "10:03:00", "10:03:00")], /end 10:03:00 is not after start 10:03:00/);
  refused(
    [pause("P6", "new", "10:03:00", "10:04:00")],
    /pauses row 2 \(P6\): no sheet row for P6 new/,
  );
});

test("an approval may come before a plan is seen, never before the first message", () => {
  const order = {
    first_message_sent: "10:00:15",
    plan_approved: "10:00:30",
    plan_seen: "10:00:40",
  };
  assert.match(summarise(sheet(fullSheet({ "P1 new": order })), stalls([])), /^15 sessions/);
  assert.throws(
    () =>
      summarise(
        sheet(fullSheet({ "P1 new": { ...order, plan_approved: "10:00:10" } })),
        stalls([]),
      ),
    /plan_approved 10:00:10 is before first_message_sent 10:00:15/,
  );
});

test("start_state must be what the guide's table says its condition starts with", () => {
  const refused = (overrides, message) =>
    assert.throws(() => summarise(sheet(fullSheet(overrides)), stalls([])), message);
  refused(
    { "P1 new": { start_state: "none" } },
    /row 2 \(P1\): start_state for new is account\+model\+projects-on, from the guide's table/,
  );
  refused(
    { "P1 t3": { start_state: "account+model+projects-on" } },
    /start_state for t3 is model\+repo-added/,
  );
  refused(
    { "P1 old": { start_state: "account+model" } },
    /start_state for old is account\+model\+projects-on/,
  );
  assert.match(
    summarise(
      sheet(fullSheet({ "P1 old": { start_state: "projects-on+account+model" } })),
      stalls([]),
    ),
    /^15 sessions/,
  );
});

test("the stall log must match the sheet's stall counts", () => {
  const counted = fullSheet({
    "P1 new": { stalls_over_30s: "1" },
    "P4 new": { stalls_over_30s: "1" },
  });
  assert.throws(
    () => summarise(sheet(counted), stalls([])),
    /sheet row 2 \(P1\): stalls_over_30s is 1, but the stall log has 0 rows for P1 new/,
  );
  assert.throws(
    () => summarise(sheet(fullSheet()), stalls([stall("P3", "new")])),
    /sheet row \d+ \(P3\): stalls_over_30s is 0, but the stall log has 1 rows for P3 new/,
  );
  assert.throws(
    () => summarise(sheet(fullSheet()), stalls([stall("P6", "new")])),
    /stalls row 2 \(P6\): no sheet row for P6 new/,
  );
});

test("review 4, medium 5: a stall that overlaps or repeats another of its session is refused; one may end where the next starts", () => {
  const twoStalls = (second) =>
    summarise(
      sheet(fullSheet({ "P1 new": { stalls_over_30s: "2" } })),
      stalls([stall("P1", "new", { start: "10:01:00", end: "10:02:00", step: "review" }), second]),
    );
  const overlap = /stalls row 3 \(P1\): it overlaps the stall in stalls row 2 of P1 new/;
  assert.throws(
    () => twoStalls(stall("P1", "new", { start: "10:01:30", end: "10:02:40", step: "accept" })),
    overlap,
  );
  assert.throws(
    () => twoStalls(stall("P1", "new", { start: "10:01:00", end: "10:02:00", step: "review" })),
    overlap,
  );
  assert.match(
    twoStalls(stall("P1", "new", { start: "10:02:00", end: "10:02:40", step: "accept" })),
    /^15 sessions from 5 participants, 2 stalls\./,
  );
  assert.match(
    summarise(sheet(fullSheet()), stalls([]), {
      pauses: pauses([
        pause("P1", "new", "10:02:00", "10:03:00"),
        pause("P1", "new", "10:03:00", "10:03:30"),
      ]),
    }),
    /seconds to the agent's unaided fix: P1 210/,
  );
});

test("times outside the session or running backwards are refused", () => {
  const refused = (fields, message) =>
    assert.throws(() => summarise(sheet(fullSheet({ "P1 new": fields })), stalls([])), message);
  refused(
    { accepted: "10:12:01" },
    /accepted 10:12:01 is after 10:12:00, where the 720 s of working time end/,
  );
  refused({ accepted: "09:59:59" }, /accepted 09:59:59 is before start 10:00:00/);
  refused(
    { first_message_sent: "10:06:00" },
    /the agent's fix needs a first_message_sent no later than accepted/,
  );
  refused(
    { plan_approved: "10:00:30" },
    /plan_approved 10:00:30 is before first_message_sent 10:01:00/,
  );
  refused(
    { plan_seen: "10:00:20", plan_approved: "10:00:30" },
    /plan_seen 10:00:20 is before first_message_sent 10:01:00/,
  );
  refused(
    { first_message_sent: "", made_by: "hand", plan_approved: "10:02:00" },
    /plan_approved is filled, so first_message_sent must be too/,
  );
  refused(
    { seconds_to_first_accepted_change: "200" },
    /is 200, but the working time from start to accepted is 300/,
  );
  assert.throws(
    () =>
      summarise(
        sheet(fullSheet({ "P1 new": { stalls_over_30s: "1" } })),
        stalls([stall("P1", "new", { start: "10:11:00", seconds: 61 })]),
      ),
    /stalls row 2 \(P1\): the stall ends at \d\d:\d\d:\d\d, after 10:12:00, where the 720 s of working time end/,
  );
});

test("each session names its build, model, task, maker and plan position", () => {
  const refused = (fields, message) =>
    assert.throws(() => summarise(sheet(fullSheet({ "P1 new": fields })), stalls([])), message);
  for (const column of ["build", "model", "task", "made_by"])
    refused({ [column]: "" }, new RegExp(`row 2 \\(P1\\): ${column} is empty`));
  refused(
    { order_position: "2" },
    /order_position must be 1: the plan gives P1 new A, old B, t3 C/,
  );
  refused({ task: "B/truncate" }, /task must start with A\//);
  refused({ task: "A/none" }, /task must name the fault the verifier printed: A\/formatDuration/);
  refused({ made_by: "tool" }, /made_by must be agent or hand/);
  refused(
    { outcome: "unfinished", accepted: "10:05:00" },
    /an unfinished session has no accepted time/,
  );
  refused(
    { outcome: "unfinished", accepted: "", made_by: "agent" },
    /an unfinished session has made_by none/,
  );
  refused({ outcome: "unaided", assists: "1" }, /any assist makes it aided/);
  refused({ start_state: "account+lunch" }, /start_state for new is account\+model\+projects-on/);
  refused({ checks: "lint" }, /checks must be none, or one or more of whitespace, repo-tests/);
  assert.throws(
    () =>
      summarise(
        sheet([session("P1", "new"), { ...session("P1", "new"), participant: "Alex" }]),
        stalls([]),
      ),
    /row 3 \(Alex\): participant must be one of P1, P2, P3, P4, P5, never a name/,
  );
  assert.throws(
    () => summarise(sheet([session("P1", "new"), session("P1", "new")]), stalls([])),
    /row 3 \(P1\): a second row for P1 new/,
  );
});

test("the example rows would pass as real rows", () => {
  const real = (row) => ["P1", ...parseCsv(row)[0].slice(1)].map(csvCell).join(",");
  const output = summariseAll(
    `${SHEET_COLUMNS.join(",")}\n${real(EXAMPLE_ROWS.sheet)}`,
    `${STALL_COLUMNS.join(",")}\n${real(EXAMPLE_ROWS.stalls)}`,
    `${PAUSE_COLUMNS.join(",")}\n${real(EXAMPLE_ROWS.pauses)}`,
    { interim: true },
  );
  assert.match(output, /^Interim: 1 of 15 sessions/);
});

test("the guide's order table is the plan", () => {
  const guide = readFileSync(
    new URL("../../../docs/first-change-test/README.md", import.meta.url),
    "utf8",
  );
  const table = Object.fromEntries(
    [...guide.matchAll(/^\| (P\d) +\| (\w+), (\w) +\| (\w+), (\w) +\| (\w+), (\w) +\|$/gm)].map(
      (match) => [
        match[1],
        [`${match[2]} ${match[3]}`, `${match[4]} ${match[5]}`, `${match[6]} ${match[7]}`],
      ],
    ),
  );
  assert.deepEqual(table, PLAN);
});

test("the command exits 1 with the reason on a malformed sheet", () => {
  const script = fileURLToPath(new URL("./summarise.mjs", import.meta.url));
  const dir = mkdtempSync(path.join(os.tmpdir(), "first-change-sheet-"));
  try {
    writeFileSync(path.join(dir, "sheet.csv"), sheet(fullSheet({ "P1 new": { outcome: "done" } })));
    writeFileSync(path.join(dir, "stalls.csv"), stalls([]));
    writeFileSync(path.join(dir, "pauses.csv"), pauses([]));
    const result = spawnSync(
      process.execPath,
      [script, ...["sheet.csv", "stalls.csv", "pauses.csv"].map((file) => path.join(dir, file))],
      {
        encoding: "utf8",
      },
    );
    assert.equal(result.status, 1);
    assert.equal(
      result.stderr,
      "sheet row 2 (P1): outcome must be one of: unfinished, aided, unaided\n",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("review 5, high 4: a pause or a stall may end after the commit, within the cap, and takes nothing off the time to it", () => {
  const retried = summarise(sheet(fullSheet()), stalls([]), {
    pauses: pauses([pause("P1", "new", "10:05:03", "10:05:15")]),
  });
  assert.match(
    retried,
    /first encounter \(P1, P4\):\n.*\n.*\n {4}seconds to the agent's unaided fix: P1 300, P4 300/,
  );
  const waited = summarise(
    sheet(fullSheet({ "P1 new": { stalls_over_30s: "1" }, "P4 new": { stalls_over_30s: "1" } })),
    stalls([
      stall("P1", "new", { start: "10:05:00", seconds: 65, step: "accept" }),
      stall("P4", "new", { start: "10:05:00", seconds: 65, step: "accept" }),
    ]),
  );
  assert.match(
    waited,
    /^ {2}all encounters, steps where 2 or more people stalled over 60 s: accept \(P1, P4\)$/m,
  );
  assert.match(waited, /seconds to the agent's unaided fix: P1 300, P4 300/);
});

test("review 5, high 5: a stall with a recorded progress time inside it is refused; one may end or start at it", () => {
  const rows = fullSheet({ "P2 new": { first_message_sent: "10:00:42", stalls_over_30s: "1" } });
  assert.throws(
    () =>
      summarise(
        sheet(rows),
        stalls([stall("P2", "new", { start: "10:00:10", end: "10:01:15", step: "describe" })]),
      ),
    /stalls row 2 \(P2\): the sheet records first_message_sent 10:00:42 inside it, and a progress event ends a stall/,
  );
  assert.throws(
    () =>
      summarise(
        sheet(fullSheet({ "P2 new": { stalls_over_30s: "1" } })),
        stalls([stall("P2", "new", { start: "10:04:30", end: "10:05:30", step: "accept" })]),
      ),
    /the sheet records accepted 10:05:00 inside it/,
  );
  assert.match(
    summarise(
      sheet(fullSheet({ "P2 new": { first_message_sent: "10:00:42", stalls_over_30s: "2" } })),
      stalls([
        stall("P2", "new", { start: "10:00:10", end: "10:00:42", step: "describe" }),
        stall("P2", "new", { start: "10:00:42", end: "10:01:15", step: "plan" }),
      ]),
    ),
    /^15 sessions from 5 participants, 2 stalls\./,
  );
});

test("review 6, high 1: a stall's step agrees with the first request", () => {
  const rows = fullSheet({ "P2 new": { stalls_over_30s: "1" } });
  const before = { start: "10:00:00", end: "10:01:00" };
  const after = { start: "10:01:00", end: "10:02:05" };
  const one = (fields) => summarise(sheet(rows), stalls([stall("P2", "new", fields)]));
  assert.match(one({ ...before, step: "describe" }), /^15 sessions/);
  assert.match(one({ ...after, step: "watch" }), /^15 sessions/);
  assert.throws(
    () => one({ ...before, step: "watch" }),
    /stalls row 2 \(P2\): step watch comes after the first request, and the stall starts at 10:00:00, before first_message_sent 10:01:00/,
  );
  assert.throws(
    () => one({ ...after, step: "describe" }),
    /stalls row 2 \(P2\): step describe is complete at first_message_sent 10:01:00, and the stall starts at 10:01:00/,
  );
  const byHand = fullSheet({
    "P2 new": { first_message_sent: "", made_by: "hand", stalls_over_30s: "1" },
  });
  assert.throws(
    () => summarise(sheet(byHand), stalls([stall("P2", "new", { step: "accept" })])),
    /step accept comes after the first request, and the stall starts at 10:02:00, in a session with no first_message_sent/,
  );
});

test("review 6, high 2 and medium 5: a pause after the cap and a check before the first request are both allowed", () => {
  const atCap = fullSheet({ "P1 new": { accepted: "10:12:00" } });
  assert.match(
    summarise(sheet(atCap), stalls([]), {
      pauses: pauses([pause("P1", "new", "10:12:01", "10:12:13")]),
    }),
    /seconds to the agent's unaided fix: P1 720/,
  );
  const checkedFirst = fullSheet({
    "P2 t3": { made_by: "hand", checks_seen: "10:00:50", first_message_sent: "10:01:00" },
  });
  assert.match(summarise(sheet(checkedFirst), stalls([])), /^15 sessions/);
});

test("review 7: a pause that starts at or after the deadline does not move it", () => {
  const atDeadline = pause("P1", "new", "10:12:00", "10:12:10");
  const justAfter = pause("P1", "new", "10:12:01", "10:12:10");
  const withCommitAt = (accepted, row) =>
    summarise(sheet(fullSheet({ "P1 new": { accepted } })), stalls([]), { pauses: pauses([row]) });
  for (const row of [atDeadline, justAfter]) {
    assert.match(withCommitAt("10:12:00", row), /seconds to the agent's unaided fix: P1 720/);
    assert.throws(
      () => withCommitAt("10:12:05", row),
      /sheet row 2 \(P1\): accepted 10:12:05 is after 10:12:00, where the 720 s of working time end\. A commit after that moment does not count/,
    );
  }
  const stalledTo = (end, row) =>
    summarise(
      sheet(fullSheet({ "P1 new": { outcome: "unfinished", stalls_over_30s: "1" } })),
      stalls([stall("P1", "new", { start: "10:11:00", end })]),
      { pauses: pauses([row]) },
    );
  assert.match(stalledTo("10:12:00", atDeadline), /^15 sessions from 5 participants, 1 stalls\./);
  assert.throws(
    () => stalledTo("10:12:01", atDeadline),
    /stalls row 2 \(P1\): the stall ends at 10:12:01, after 10:12:00/,
  );
  const earlier = pause("P1", "new", "10:11:59", "10:12:10");
  assert.match(withCommitAt("10:12:05", earlier), /seconds to the agent's unaided fix: P1 719/);
});

test("review 5, high 5: a stall of 120 s or more with no assist is listed as a script deviation, and the summary still exits 0", () => {
  const rows = fullSheet({
    "P1 new": { stalls_over_30s: "1" },
    "P4 new": { outcome: "aided", assists: "1", stalls_over_30s: "1" },
    "P2 new": { stalls_over_30s: "1" },
  });
  const output = summarise(
    sheet(rows),
    stalls([
      stall("P1", "new", { seconds: 120, step: "accept" }),
      stall("P4", "new", { seconds: 150, step: "accept" }),
      stall("P2", "new", { seconds: 119, step: "plan" }),
    ]),
  );
  const deviations = output.slice(output.indexOf("Script deviations")).split("\n").slice(1, 3);
  assert.match(
    deviations[0],
    /stalls row 2 \(P1 new\): a stall of 120 s of working time at accept/,
  );
  assert.equal(deviations[1], "");
  assert.doesNotMatch(summarise(sheet(fullSheet()), stalls([])), /Script deviations/);
});
