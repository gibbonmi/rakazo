#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { NAMES } from "./build-manifest.mjs";
import { VARIANTS } from "./make-practice-repo.mjs";

export const SHEET_COLUMNS = [
  "participant",
  "condition",
  "order_position",
  "build",
  "model",
  "task",
  "start_state",
  "checks",
  "start",
  "first_message_sent",
  "plan_seen",
  "plan_approved",
  "change_seen",
  "checks_seen",
  "accepted",
  "seconds_to_first_accepted_change",
  "made_by",
  "outcome",
  "assists",
  "stalls_over_30s",
  "ease_rating",
  "notes",
];
export const STALL_COLUMNS = [
  "participant",
  "condition",
  "start",
  "end",
  "step",
  "looking_for",
  "said",
];
export const PAUSE_COLUMNS = ["participant", "condition", "start", "end", "reason"];

export const PLAN = {
  P1: ["new A", "old B", "t3 C"],
  P2: ["old C", "t3 A", "new B"],
  P3: ["t3 B", "new C", "old A"],
  P4: ["new B", "t3 A", "old C"],
  P5: ["old A", "new C", "t3 B"],
};
export const CAP_SECONDS = 720;
const CONDITIONS = ["old", "new", "t3"];
const CONDITION_NAMES = {
  old: "Rakazo before the redesign",
  new: "Rakazo with the redesign",
  t3: "T3 Code",
};
const OUTCOMES = ["unfinished", "aided", "unaided"];
const START_STATE = {
  old: "account+model+projects-on",
  new: "account+model+projects-on",
  t3: "model+repo-added",
};
const CHECKS = ["whitespace", "repo-tests"];
const STEPS = ["open", "add repository", "describe", "plan", "watch", "review", "accept"];
const DONE_AT_START = { old: [], new: [], t3: ["open", "add repository"] };
const MILESTONE_ORDER = [
  ["start", "first_message_sent"],
  ["first_message_sent", "plan_seen"],
  ["first_message_sent", "plan_approved"],
  ["first_message_sent", "change_seen"],
];
const AFTER_REQUEST = ["plan_seen", "plan_approved", "change_seen"];
const MILESTONES = [
  "first_message_sent",
  "plan_seen",
  "plan_approved",
  "change_seen",
  "checks_seen",
  "accepted",
];
const EXAMPLE_PARTICIPANT = "P0";
const LONG_STALL_SECONDS = 60;
const LADDER_SECONDS = 120;
function closingLine(count) {
  return `These are counts from ${count} ${count === 1 ? "person" : "people"}, with learning between conditions, not rates.`;
}

export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"' && field === "") quoted = true;
    else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += char;
  }
  if (quoted) throw new Error("A quoted field is never closed");
  if (field !== "" || row.length > 0) rows.push([...row, field]);
  return rows.filter((cells) => cells.some((cell) => cell.trim() !== ""));
}

function records(text, columns, label) {
  const [header, ...rows] = parseCsv(text);
  if (header?.join(",") !== columns.join(",")) {
    throw new Error(`${label}: the header row must be exactly\n${columns.join(",")}`);
  }
  return rows
    .map((cells, index) => {
      const line = index + 2;
      if (cells.length !== columns.length) {
        throw new Error(
          `${label} row ${line}: ${cells.length} cells, expected ${columns.length}. Quote any cell that contains a comma.`,
        );
      }
      return { line, ...Object.fromEntries(columns.map((name, at) => [name, cells[at].trim()])) };
    })
    .filter((row) => row.participant !== EXAMPLE_PARTICIPANT);
}

function seconds(clock) {
  const match = /^(\d\d):([0-5]\d):([0-5]\d)$/.exec(clock);
  if (!match || Number(match[1]) > 23) return null;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

function clock(at) {
  return [Math.floor(at / 3600), Math.floor(at / 60) % 60, at % 60]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
}

function deadlineOf(start, pauses) {
  let deadline = start + CAP_SECONDS;
  for (const [from, to] of pauses.toSorted((a, b) => a[0] - b[0]))
    if (from < deadline) deadline += to - from;
  return deadline;
}

function working(from, to, pauses) {
  const paused = pauses.reduce(
    (sum, [start, end]) => sum + Math.max(0, Math.min(to, end) - Math.max(from, start)),
    0,
  );
  return { seconds: to - from - paused, paused };
}

const pausedPart = (paused) => (paused ? ` (${paused} s of it paused)` : "");

function wholeNumber(value) {
  return /^\d+$/.test(value) ? Number(value) : null;
}

function refuse(label, row, problem) {
  throw new Error(`${label} row ${row.line} (${row.participant || "no participant"}): ${problem}`);
}

function tokens(value, allowed) {
  const parts = value.split("+");
  return (
    value !== "" &&
    parts.every((part) => allowed.includes(part)) &&
    new Set(parts).size === parts.length
  );
}

function checkSession(row, label) {
  const fail = (problem) => refuse(label, row, problem);
  const plan = PLAN[row.participant];
  if (!plan) fail(`participant must be one of ${Object.keys(PLAN).join(", ")}, never a name`);
  if (!CONDITIONS.includes(row.condition))
    fail(`condition must be one of ${CONDITIONS.join(", ")}`);
  const position = plan.findIndex((entry) => entry.startsWith(`${row.condition} `));
  if (row.order_position !== String(position + 1))
    fail(
      `order_position must be ${position + 1}: the plan gives ${row.participant} ${plan.join(", ")}`,
    );
  for (const column of ["build", "model", "task", "made_by"])
    if (row[column] === "") fail(`${column} is empty`);
  row.buildName = row.build.split(" ")[0];
  if (!NAMES.includes(row.buildName) || row.build.split(" ").length < 2)
    fail(
      `build must start with ${NAMES.slice(0, -1).join(", ")} or ${NAMES.at(-1)}, the condition's name, then the commit id or the T3 Code version`,
    );
  const variant = plan[position].split(" ")[1];
  const task = /^([A-Z])\/(.+)$/.exec(row.task);
  if (!task || task[1] !== variant)
    fail(`task must start with ${variant}/, the plan's variant for this session`);
  const faults = VARIANTS[variant].faults.map((fault) => fault.id);
  const startState = START_STATE[row.condition];
  const sorted = (value) => value.split("+").sort().join("+");
  if (sorted(row.start_state) !== sorted(startState))
    fail(
      `start_state for ${row.condition} is ${startState}, from the guide's table of what is done when the clock starts`,
    );
  if (!tokens(row.checks, CHECKS) && row.checks !== "none")
    fail(`checks must be none, or one or more of ${CHECKS.join(", ")} joined by +`);

  const start = seconds(row.start);
  if (start === null) fail("start must be a clock time such as 14:05:00");
  const at = { start };
  for (const column of MILESTONES) {
    if (row[column] === "") continue;
    at[column] = seconds(row[column]);
    if (at[column] === null) fail(`${column} must be a clock time such as 14:09:30, or empty`);
    if (at[column] < start) fail(`${column} ${row[column]} is before start ${row.start}`);
  }
  row.at = at;
  for (const column of AFTER_REQUEST)
    if (at[column] !== undefined && at.first_message_sent === undefined)
      fail(`${column} is filled, so first_message_sent must be too`);
  for (const [earlier, later] of MILESTONE_ORDER) {
    if (at[earlier] !== undefined && at[later] !== undefined && at[later] < at[earlier])
      fail(`${later} ${row[later]} is before ${earlier} ${row[earlier]}`);
  }

  if (!OUTCOMES.includes(row.outcome)) fail(`outcome must be one of: ${OUTCOMES.join(", ")}`);
  const assists = wholeNumber(row.assists);
  if (assists === null) fail("assists must be a whole number");
  row.assistCount = assists;
  if (row.outcome === "unaided" && assists > 0)
    fail("an unaided session has 0 assists; any assist makes it aided");
  if (row.outcome === "aided" && assists === 0) fail("an aided session has at least 1 assist");
  row.stallCount = wholeNumber(row.stalls_over_30s);
  if (row.stallCount === null) fail("stalls_over_30s must be a whole number");
  if (!/^[1-7]$/.test(row.ease_rating)) fail("ease_rating must be a whole number from 1 to 7");

  if (row.outcome === "unfinished") {
    if (row.accepted !== "" || row.seconds_to_first_accepted_change !== "")
      fail("an unfinished session has no accepted time and no seconds");
    if (row.made_by !== "none") fail("an unfinished session has made_by none");
    if (task[2] !== "none") fail(`an unfinished session has task ${variant}/none`);
    row.seconds = null;
    return;
  }
  if (!["agent", "hand"].includes(row.made_by))
    fail("made_by must be agent or hand for a session with a verified fix");
  if (!faults.includes(task[2]))
    fail(
      `task must name the fault the verifier printed: ${faults.map((id) => `${variant}/${id}`).join(", ")}`,
    );
  if (row.accepted === "") fail(`an ${row.outcome} session needs its accepted time`);
  if (row.made_by === "agent" && !(at.first_message_sent <= at.accepted))
    fail("the agent's fix needs a first_message_sent no later than accepted");
}

function checkWorkingTime(row, label) {
  const fail = (problem) => refuse(label, row, problem);
  const { at } = row;
  row.deadline = deadlineOf(at.start, row.pauses);
  const ends = `${clock(row.deadline)}, where the ${CAP_SECONDS} s of working time end`;
  for (const column of MILESTONES) {
    if (at[column] === undefined || at[column] <= row.deadline) continue;
    fail(
      column === "accepted"
        ? `accepted ${row.accepted} is after ${ends}. A commit after that moment does not count, whenever the verifier reported it. Record the session as unfinished and write the late commit in notes`
        : `${column} ${row[column]} is after ${ends}. Leave it empty`,
    );
  }
  if (row.outcome === "unfinished") return;
  const { seconds: elapsed, paused } = working(at.start, at.accepted, row.pauses);
  row.seconds = elapsed;
  if (
    row.seconds_to_first_accepted_change !== "" &&
    wholeNumber(row.seconds_to_first_accepted_change) !== row.seconds
  )
    fail(
      `seconds_to_first_accepted_change is ${row.seconds_to_first_accepted_change}, but the working time from start to accepted${pausedPart(paused)} is ${row.seconds}`,
    );
}

export function readSheet(text, label = "sheet") {
  const sessions = records(text, SHEET_COLUMNS, label);
  const seen = new Set();
  const names = new Map();
  for (const row of sessions) {
    checkSession(row, label);
    const key = `${row.participant} ${row.condition}`;
    if (seen.has(key)) refuse(label, row, `a second row for ${key}`);
    seen.add(key);
    const first = names.get(row.condition);
    if (first && first.buildName !== row.buildName)
      refuse(
        label,
        row,
        `${row.condition} is ${first.buildName} in row ${first.line} but ${row.buildName} here; each condition keeps one name`,
      );
    const other = [...names.values()].find(
      (entry) => entry.buildName === row.buildName && entry.condition !== row.condition,
    );
    if (other)
      refuse(label, row, `${row.buildName} names both ${other.condition} and ${row.condition}`);
    if (first && row.condition !== "t3" && first.build !== row.build)
      refuse(
        label,
        row,
        `${row.condition} is ${first.build} in row ${first.line} but ${row.build} here; every session of a Rakazo condition runs one commit. Copy the full id that start-build.mjs prints after "at" in its first line`,
      );
    if (!first) names.set(row.condition, row);
  }
  return sessions;
}

function sessionOf(sessions, row, fail) {
  const session = sessions.find(
    (candidate) =>
      candidate.participant === row.participant && candidate.condition === row.condition,
  );
  if (!session) fail(`no sheet row for ${row.participant} ${row.condition}`);
  return session;
}

function intervals(rows, sessions, label, kind) {
  for (const row of rows) {
    const fail = (problem) => refuse(label, row, problem);
    const session = sessionOf(sessions, row, fail);
    const start = seconds(row.start);
    const end = seconds(row.end);
    if (start === null || end === null) fail("start and end must be clock times such as 14:07:10");
    if (end <= start) fail(`end ${row.end} is not after start ${row.start}`);
    if (start < session.at.start)
      fail(`start ${row.start} is before the session's start ${session.start}`);
    const other = rows.find(
      (earlier) => earlier.session === session && start < earlier.span[1] && earlier.span[0] < end,
    );
    if (other)
      fail(
        `it overlaps the ${kind} in ${label} row ${other.line} of ${row.participant} ${row.condition}`,
      );
    Object.assign(row, { session, span: [start, end] });
  }
  return rows;
}

export function readPauses(text, sessions, label = "pauses") {
  const pauses = intervals(records(text, PAUSE_COLUMNS, label), sessions, label, "pause");
  for (const session of sessions)
    session.pauses = pauses.filter((row) => row.session === session).map((row) => row.span);
  for (const session of sessions) checkWorkingTime(session, "sheet");
  return pauses;
}

export function readStalls(text, sessions, label = "stalls") {
  const stalls = intervals(records(text, STALL_COLUMNS, label), sessions, label, "stall");
  for (const row of stalls) {
    const fail = (problem) => refuse(label, row, problem);
    const { session } = row;
    const [start, end] = row.span;
    if (end > session.deadline)
      fail(
        `the stall ends at ${row.end}, after ${clock(session.deadline)}, where the ${CAP_SECONDS} s of working time end. End it there`,
      );
    const { seconds: length, paused } = working(start, end, session.pauses);
    row.duration = length;
    if (length < 30)
      fail(
        `from ${row.start} to ${row.end}${pausedPart(paused)}, it lasts ${length} s of working time, under 30 s, so it is not a stall. Delete its row and lower stalls_over_30s`,
      );
    const progress = MILESTONES.find(
      (column) => start < session.at[column] && session.at[column] < end,
    );
    if (progress)
      fail(
        `the sheet records ${progress} ${session[progress]} inside it, and a progress event ends a stall. End the stall there, or correct ${progress}`,
      );
    if (!STEPS.includes(row.step)) fail(`step must be one of: ${STEPS.join(", ")}`);
    if (DONE_AT_START[row.condition].includes(row.step))
      fail(
        `step ${row.step} is done before the clock starts in ${row.condition}, so it holds no stall`,
      );
    const requested = session.at.first_message_sent <= start;
    if (!requested && STEPS.indexOf(row.step) > STEPS.indexOf("describe"))
      fail(
        `step ${row.step} comes after the first request, and the stall starts at ${row.start}, ${session.first_message_sent ? `before first_message_sent ${session.first_message_sent}` : "in a session with no first_message_sent"}. Until the first request the step is open, add repository or describe`,
      );
    if (requested && row.step === "describe")
      fail(
        `step describe is complete at first_message_sent ${session.first_message_sent}, and the stall starts at ${row.start}. Write the first step that was not complete then`,
      );
    row.firstEncounter = session.order_position === "1";
    row.deviates = length >= LADDER_SECONDS && session.assistCount === 0;
  }
  for (const session of sessions) {
    const logged = stalls.filter((row) => row.session === session).length;
    if (logged !== session.stallCount)
      refuse(
        "sheet",
        session,
        `stalls_over_30s is ${session.stallCount}, but the stall log has ${logged} rows for ${session.participant} ${session.condition}`,
      );
  }
  return stalls;
}

function people(rows) {
  return [...new Set(rows.map((row) => row.participant))].sort();
}

function sessionLines(sessions) {
  const agentUnaided = sessions.filter(
    (row) => row.made_by === "agent" && row.outcome === "unaided",
  );
  const count = (test) => sessions.filter(test).length;
  return [
    `${agentUnaided.length} of ${sessions.length} committed the agent's fix unaided`,
    `aided ${count((row) => row.made_by === "agent" && row.outcome === "aided")}, typed the fix by hand ${count((row) => row.made_by === "hand")}, unfinished ${count((row) => row.outcome === "unfinished")}`,
    `seconds to the agent's unaided fix: ${
      agentUnaided.length
        ? agentUnaided.map((row) => `${row.participant} ${row.seconds}`).join(", ")
        : "none"
    }`,
  ];
}

function sharedStallLine(stalls) {
  const shared = STEPS.map((step) => ({
    step,
    people: people(stalls.filter((row) => row.step === step && row.duration > LONG_STALL_SECONDS)),
  })).filter((entry) => entry.people.length > 1);
  return `steps where 2 or more people stalled over ${LONG_STALL_SECONDS} s: ${
    shared.length
      ? shared.map((entry) => `${entry.step} (${entry.people.join(", ")})`).join("; ")
      : "none"
  }`;
}

function stallLines(stalls, condition) {
  const perStep = STEPS.map((step) =>
    DONE_AT_START[condition].includes(step)
      ? `${step} n/a`
      : `${step} ${stalls.filter((row) => row.step === step).length}`,
  );
  return [`stalls by step: ${perStep.join(", ")}`, sharedStallLine(stalls)];
}

export function summarise(sheetText, stallsText, pausesText, { interim = false } = {}) {
  const sessions = readSheet(sheetText);
  readPauses(pausesText, sessions);
  const stalls = readStalls(stallsText, sessions);
  const expected = Object.keys(PLAN).length * CONDITIONS.length;
  const lines = [];
  if (sessions.length < expected) {
    if (!interim)
      throw new Error(
        `The sheet has ${sessions.length} of ${expected} sessions. Pass --interim to summarise an incomplete sheet.`,
      );
    lines.push(
      `Interim: ${sessions.length} of ${expected} sessions. This summary is incomplete and decides nothing.`,
    );
  }
  lines.push(
    `${sessions.length} sessions from ${people(sessions).length} participants, ${stalls.length} stalls.`,
  );
  for (const condition of CONDITIONS) {
    const here = sessions.filter((row) => row.condition === condition);
    if (here.length === 0) continue;
    lines.push(
      "",
      `${condition}: ${CONDITION_NAMES[condition]}`,
      `  all encounters, ${sharedStallLine(stalls.filter((row) => row.condition === condition))}`,
    );
    for (const [name, first] of [
      ["first encounter", true],
      ["later encounter", false],
    ]) {
      const group = here.filter((row) => (row.order_position === "1") === first);
      const groupStalls = stalls.filter(
        (row) => row.condition === condition && row.firstEncounter === first,
      );
      lines.push(
        `  ${name} (${people(group).join(", ") || "nobody"}):`,
        ...[...sessionLines(group), ...stallLines(groupStalls, condition)].map(
          (line) => `    ${line}`,
        ),
      );
    }
  }
  const deviations = stalls.filter((row) => row.deviates);
  if (deviations.length)
    lines.push(
      "",
      "Script deviations",
      ...deviations.map(
        (row) =>
          `  stalls row ${row.line} (${row.participant} ${row.condition}): a stall of ${row.duration} s of working time at ${row.step}, in a session with no assist. The ladder gives the Level 1 line at ${LADDER_SECONDS} s.`,
      ),
    );
  lines.push("", closingLine(people(sessions).length));
  return `${lines.join("\n")}\n`;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  let parsed;
  try {
    parsed = parseArgs({ allowPositionals: true, options: { interim: { type: "boolean" } } });
  } catch {}
  const [sheetPath, stallsPath, pausesPath, ...extra] = parsed?.positionals ?? [];
  if (!sheetPath || !stallsPath || !pausesPath || extra.length) {
    process.stderr.write(
      "Usage: summarise.mjs <sheet.csv> <stalls.csv> <pauses.csv> [--interim]\n",
    );
    process.exit(2);
  }
  try {
    process.stdout.write(
      summarise(
        readFileSync(sheetPath, "utf8"),
        readFileSync(stallsPath, "utf8"),
        readFileSync(pausesPath, "utf8"),
        { interim: parsed.values.interim },
      ),
    );
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}
