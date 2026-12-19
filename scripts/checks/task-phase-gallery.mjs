// Every phase the server names for a task has sample data carrying that phase, a Projects gallery
// scenario and a place in the loop that takes the pictures, so each one stays pictured. Comments
// are blanked first, and string contents too wherever the check reads code rather than names.

import { stripCommentsAndStrings } from "./source-text.mjs";

export const PHASES_FILE = "packages/contracts/src/dev-workspace/dev-workspace.ts";
export const WEB_PHASES_FILE = "apps/web/src/pages/projects/task-phase.ts";
export const GALLERY_FILE = "apps/web/e2e/fixtures/gallery-projects.tsx";
export const FIXTURES_FILE = "apps/web/e2e/fixtures/projects-fixtures.ts";
export const SPEC_FILE = "apps/web/e2e/gallery-projects.spec.ts";

/**
 * The names in DEV_TASK_PHASES. Refuses a list written in another form, an empty list and an empty
 * entry between two commas; one trailing comma is allowed.
 */
export function taskPhases(source) {
  const list = /\bconst DEV_TASK_PHASES = \[([^\]]*)\]\s*as const\s*;/.exec(
    stripCommentsAndStrings(source, { keepStrings: true }),
  );
  if (!list) {
    throw new Error(
      `Cannot read DEV_TASK_PHASES from ${PHASES_FILE}: keep it one list of names ending "] as const;".`,
    );
  }
  const entries = list[1].split(",").map((entry) => entry.trim());
  if (entries.at(-1) === "") entries.pop();
  if (entries.length === 0) {
    throw new Error(
      `DEV_TASK_PHASES in ${PHASES_FILE} names no phase: list every phase the server names.`,
    );
  }
  if (entries.includes("")) {
    throw new Error(
      `DEV_TASK_PHASES in ${PHASES_FILE} has an empty entry between two commas: remove the extra comma.`,
    );
  }
  return entries.map((entry) => {
    const name = /^"(\w+)"$/.exec(entry);
    if (!name) {
      throw new Error(
        `Task phase ${entry} in ${PHASES_FILE} must be a double-quoted word of letters, digits and underscores.`,
      );
    }
    return name[1];
  });
}

/** Whether the web's TASK_PHASES, which the gallery and the capture loop walk, is the contract's. */
export function webUsesContractPhases(source) {
  return /\bexport const TASK_PHASES = DevTaskPhaseSchema\.options\s*;/.test(
    stripCommentsAndStrings(source),
  );
}

/**
 * The bracket or brace that `opening` ends with: its code with nested brackets blanked (`body`),
 * the same span untouched (`raw`, equal in length), where it starts (`from`) and the code after it
 * (`rest`). `form` is how the declaration has to be written, for the message when it is not.
 */
function topLevel(code, opening, file, form) {
  const start = opening.exec(code);
  if (!start) throw new Error(`Cannot read ${file}: write it as \`${form}\`.`);
  const from = start.index + start[0].length;
  let depth = 0;
  let body = "";
  for (let i = from; i < code.length; i += 1) {
    const ch = code[i];
    if (")]}".includes(ch)) {
      if (depth === 0) return { body, raw: code.slice(from, i), from, rest: code.slice(i + 1) };
      depth -= 1;
    }
    body += depth === 0 || ch === "\n" ? ch : " ";
    if ("([{".includes(ch)) depth += 1;
  }
  throw new Error(`Cannot read ${file}: \`${form}\` is never closed.`);
}

const CAPTURE_LOOP = /\bfor\s*\(\s*const\s+\w+\s+of\s+TASK_PHASES\s*\)\s*\{/;

/** Whether the spec that takes the pictures loops over the whole of TASK_PHASES, skipping none. */
export function specCapturesPhases(source) {
  const code = stripCommentsAndStrings(source);
  if (!CAPTURE_LOOP.test(code)) return false;
  const { raw } = topLevel(
    code,
    CAPTURE_LOOP,
    SPEC_FILE,
    "for (const phase of TASK_PHASES) { ... }",
  );
  return !/\b(?:continue|break|return)\b/.test(raw);
}

/** Whether one whole entry of the exported scenario list is the spread mapping of TASK_PHASES. */
export function galleryMapsPhases(source) {
  const { body, raw, rest } = topLevel(
    stripCommentsAndStrings(source),
    /export const projectsScenarios\b[^=]*=\s*\[/,
    GALLERY_FILE,
    "export const projectsScenarios = [ ... ];",
  );
  // A call chained on the list (a slice, a filter) could drop phases.
  if (!/^\s*;/.test(rest)) return false;
  let at = 0;
  for (const blanked of body.split(",")) {
    const entry = raw.slice(at, at + blanked.length);
    at += blanked.length + 1;
    if (/^\s*\.\.\.\s*TASK_PHASES\s*\.\s*map\s*\(\s*taskScenario\s*\)\s*$/.test(entry)) return true;
  }
  return false;
}

/** Each sample task's key, and the phase it passes first to `fixture` (null when it passes none). */
export function fixturePhases(source) {
  const { body, from } = topLevel(
    stripCommentsAndStrings(source),
    /export const TASK_PHASE_FIXTURES\b[^=]*=\s*\{/,
    FIXTURES_FILE,
    "export const TASK_PHASE_FIXTURES = { ... };",
  );
  const withStrings = stripCommentsAndStrings(source, { keepStrings: true });
  const entries = [];
  let at = from;
  for (const blanked of body.split(",")) {
    const entry = withStrings.slice(at, at + blanked.length);
    at += blanked.length + 1;
    const key = /^\s*(\w+)\s*(?=:|$)/.exec(blanked);
    if (!key) continue;
    const phase = /^\s*\w+\s*:\s*fixture\s*\(\s*"(\w+)"\s*,/.exec(entry);
    entries.push({ key: key[1], phase: phase ? phase[1] : null });
  }
  return entries;
}

/** What keeps a phase out of the gallery, one line each, naming the file to edit. */
export function galleryProblems({ phases, web, gallery, fixtures, spec }) {
  const all = taskPhases(phases);
  const problems = webUsesContractPhases(web)
    ? []
    : [
        `The web's task phases are not the server's: write "export const TASK_PHASES = DevTaskPhaseSchema.options;" in ${WEB_PHASES_FILE}.`,
      ];
  if (!galleryMapsPhases(gallery)) {
    problems.push(
      `No task phase is pictured: add ...TASK_PHASES.map(taskScenario) to projectsScenarios in ${GALLERY_FILE}.`,
    );
  }
  if (!specCapturesPhases(spec)) {
    problems.push(
      `Not every task phase is captured: loop "for (const phase of TASK_PHASES)" in ${SPEC_FILE}, with no continue, break or return in it.`,
    );
  }
  const samples = fixturePhases(fixtures);
  const keys = new Set(samples.map((sample) => sample.key));
  for (const phase of all.filter((name) => !keys.has(name))) {
    problems.push(
      `Task phase "${phase}" has no sample task: add ${phase} to TASK_PHASE_FIXTURES in ${FIXTURES_FILE}.`,
    );
  }
  for (const { key, phase } of samples.filter((sample) => sample.phase !== sample.key)) {
    problems.push(
      `Sample task "${key}" ${phase ? `carries phase "${phase}"` : "does not say its phase"}: write ${key}: fixture("${key}", ...) in ${FIXTURES_FILE}.`,
    );
  }
  return problems;
}
