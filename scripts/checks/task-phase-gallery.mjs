// Every phase a task can be in has sample data, a Projects gallery scenario and a place in the
// loop that takes the pictures, so each one stays pictured. Comments and string contents are
// blanked first: only code counts.

import { stripCommentsAndStrings } from "./source-text.mjs";

export const PHASES_FILE = "apps/web/src/pages/projects/task-phase.ts";
export const GALLERY_FILE = "apps/web/e2e/fixtures/gallery-projects.tsx";
export const FIXTURES_FILE = "apps/web/e2e/fixtures/projects-fixtures.ts";
export const SPEC_FILE = "apps/web/e2e/gallery-projects.spec.ts";

/** The names in TASK_PHASES. Refuses a list it cannot read whole, so no phase goes unseen. */
export function taskPhases(source) {
  const list = /export const TASK_PHASES = \[([^\]]*)\]\s*as const\s*;/.exec(
    stripCommentsAndStrings(source, { keepStrings: true }),
  );
  if (!list) {
    throw new Error(
      `Cannot read TASK_PHASES from ${PHASES_FILE}: keep it one list of names ending "] as const;".`,
    );
  }
  const entries = list[1].split(",").map((entry) => entry.trim());
  return entries.filter(Boolean).map((entry) => {
    const name = /^"(\w+)"$/.exec(entry);
    if (!name) {
      throw new Error(
        `Task phase ${entry} in ${PHASES_FILE} must be a double-quoted word of letters, digits and underscores.`,
      );
    }
    return name[1];
  });
}

/**
 * The bracket or brace that `opening` ends with: its code with nested brackets blanked (`body`),
 * the same span untouched (`raw`, equal in length) and the code after it (`rest`). `form` is how
 * the declaration has to be written, for the message when it is not.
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
      if (depth === 0) return { body, raw: code.slice(from, i), rest: code.slice(i + 1) };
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

export function fixtureKeys(source) {
  const { body } = topLevel(
    stripCommentsAndStrings(source),
    /export const TASK_PHASE_FIXTURES\b[^=]*=\s*\{/,
    FIXTURES_FILE,
    "export const TASK_PHASE_FIXTURES = { ... };",
  );
  return [...body.matchAll(/(?:^|,)\s*(\w+)\s*(?=[:,]|$)/g)].map((match) => match[1]);
}

/** What keeps a phase out of the gallery, one line each, naming the file to edit. */
export function galleryProblems({ phases, gallery, fixtures, spec }) {
  const all = taskPhases(phases);
  const problems = galleryMapsPhases(gallery)
    ? []
    : [
        `No task phase is pictured: add ...TASK_PHASES.map(taskScenario) to projectsScenarios in ${GALLERY_FILE}.`,
      ];
  if (!specCapturesPhases(spec)) {
    problems.push(
      `Not every task phase is captured: loop "for (const phase of TASK_PHASES)" in ${SPEC_FILE}, with no continue, break or return in it.`,
    );
  }
  const keys = new Set(fixtureKeys(fixtures));
  for (const phase of all.filter((name) => !keys.has(name))) {
    problems.push(
      `Task phase "${phase}" has no sample task: add ${phase} to TASK_PHASE_FIXTURES in ${FIXTURES_FILE}.`,
    );
  }
  return problems;
}
