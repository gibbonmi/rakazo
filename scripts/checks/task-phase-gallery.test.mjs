import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  FIXTURES_FILE,
  GALLERY_FILE,
  galleryProblems,
  PHASES_FILE,
  SPEC_FILE,
  taskPhases,
  WEB_PHASES_FILE,
} from "./task-phase-gallery.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (file) => readFileSync(path.join(root, file), "utf8");

test("every task phase has a sample task and a gallery scenario", () => {
  const problems = galleryProblems({
    phases: read(PHASES_FILE),
    web: read(WEB_PHASES_FILE),
    gallery: read(GALLERY_FILE),
    fixtures: read(FIXTURES_FILE),
    spec: read(SPEC_FILE),
  });
  assert.deepEqual(problems, [], problems.join("\n"));
});

const phases = `const DEV_TASK_PHASES = [
  "new",
  "plan_ready",
  // "retired",
] as const;`;

const web = "export const TASK_PHASES = DevTaskPhaseSchema.options;";

const fixtures = `export const TASK_PHASE_FIXTURES: Record<TaskPhase, TaskFixture> = {
  new: fixture("new", created, [request]),
  plan_ready: fixture("plan_ready", { ...created, status: "ready" }, planned),
};`;

const gallery = `export const projectsScenarios: PageScenario[] = [
  ...TASK_PHASES.map(taskScenario),
  setupScenario("projects-setup-no-tasks-unopened-repository"),
];`;

const spec = `for (const theme of ["dark", "light"] as const) {
  test(\`pictures every Projects state in \${theme}\`, async ({ page }) => {
    for (const phase of TASK_PHASES) {
      await open(page, \`projects-task-\${phase}\`, theme);
    }
  });
}`;

const problems = (overrides) =>
  galleryProblems({ phases, web, gallery, fixtures, spec, ...overrides });

test("reads the phase names and skips commented ones", () => {
  assert.deepEqual(taskPhases(phases), ["new", "plan_ready"]);
  assert.throws(() => taskPhases("export const PHASES = [];"), /Cannot read DEV_TASK_PHASES/);
  assert.deepEqual(problems({}), []);
});

const unpictured = [
  `No task phase is pictured: add ...TASK_PHASES.map(taskScenario) to projectsScenarios in ${GALLERY_FILE}.`,
];

test("a mapping in a trailing comment does not count", () => {
  const commented = `export const projectsScenarios: PageScenario[] = [
  setupScenario("projects-setup-no-tasks-unopened-repository"), // ...TASK_PHASES.map(taskScenario),
];`;
  assert.deepEqual(problems({ gallery: commented }), unpictured);
});

test("a mapping inside a string does not count", () => {
  const quoted = `export const projectsScenarios: PageScenario[] = [
  setupScenario("...TASK_PHASES.map(taskScenario)"),
];`;
  assert.deepEqual(problems({ gallery: quoted }), unpictured);
});

test("a mapping cut short after the fact does not count", () => {
  const sliced = `export const projectsScenarios: PageScenario[] = [
  ...TASK_PHASES.map(taskScenario).slice(1),
];`;
  assert.deepEqual(problems({ gallery: sliced }), unpictured);
});

test("a list cut short after the fact does not count", () => {
  const sliced = `export const projectsScenarios: PageScenario[] = [
  ...TASK_PHASES.map(taskScenario),
].slice(1);`;
  assert.deepEqual(problems({ gallery: sliced }), unpictured);
});

test("a mapping that pictures something else does not count", () => {
  const other = `export const projectsScenarios: PageScenario[] = [
  ...TASK_PHASES.map(() => taskScenario("new")),
];`;
  assert.deepEqual(problems({ gallery: other }), unpictured);
});

test("a mapping outside the exported list does not count", () => {
  const outside = `const tasks = [...TASK_PHASES.map(taskScenario)];
export const projectsScenarios: PageScenario[] = [
  setupScenario("projects-setup-no-tasks-unopened-repository"),
];
const later = [...TASK_PHASES.map(taskScenario)];`;
  assert.deepEqual(problems({ gallery: outside }), unpictured);
});

test("a phase missing from the fixtures is named, even when a comment keeps it", () => {
  const removed = fixtures.replace("  plan_ready:", "  // plan_ready:");
  assert.deepEqual(problems({ fixtures: removed }), [
    `Task phase "plan_ready" has no sample task: add plan_ready to TASK_PHASE_FIXTURES in ${FIXTURES_FILE}.`,
  ]);
});

test("a phase name the check cannot match to a sample task is refused", () => {
  for (const name of ['"in-review"', "'review'", "REVIEW"]) {
    const added = phases.replace('"new",', `"new",\n  ${name},`);
    assert.throws(() => problems({ phases: added }), /must be a double-quoted word/, name);
  }
});

test("an empty phase list is refused", () => {
  assert.throws(
    () => problems({ phases: "const DEV_TASK_PHASES = [] as const;" }),
    /DEV_TASK_PHASES in .* names no phase: list every phase the server names/,
  );
});

test("a hole between two phase names is refused", () => {
  const holed = phases.replace('"new",', '"new",,');
  assert.throws(() => problems({ phases: holed }), /DEV_TASK_PHASES in .* has an empty entry/);
});

test("a phase list cut short after the fact is refused", () => {
  const sliced = phases.replace("] as const;", "].slice(1);");
  assert.throws(() => problems({ phases: sliced }), /Cannot read DEV_TASK_PHASES/);
});

test("a web phase list of its own is refused", () => {
  const own = `export const TASK_PHASES = ["new", "plan_ready"] as const;`;
  assert.deepEqual(problems({ web: own }), [
    `The web's task phases are not the server's: write "export const TASK_PHASES = DevTaskPhaseSchema.options;" in ${WEB_PHASES_FILE}.`,
  ]);
  const commented = `// export const TASK_PHASES = DevTaskPhaseSchema.options;\n${own}`;
  assert.equal(problems({ web: commented }).length, 1);
});

test("a sample task whose phase is not its key is named", () => {
  const other = fixtures.replace('fixture("plan_ready",', 'fixture("new",');
  assert.deepEqual(problems({ fixtures: other }), [
    `Sample task "plan_ready" carries phase "new": write plan_ready: fixture("plan_ready", ...) in ${FIXTURES_FILE}.`,
  ]);
  const unsaid = fixtures.replace('fixture("plan_ready", ', "fixture(");
  assert.deepEqual(problems({ fixtures: unsaid }), [
    `Sample task "plan_ready" does not say its phase: write plan_ready: fixture("plan_ready", ...) in ${FIXTURES_FILE}.`,
  ]);
  const commented = fixtures.replace('fixture("plan_ready", ', 'fixture(/* "plan_ready", */ ');
  assert.equal(problems({ fixtures: commented }).length, 1);
});

test("a capture loop over part of the phases does not count", () => {
  const part = spec.replace("of TASK_PHASES)", "of TASK_PHASES.slice(1))");
  assert.deepEqual(problems({ spec: part }), [
    `Not every task phase is captured: loop "for (const phase of TASK_PHASES)" in ${SPEC_FILE}, with no continue, break or return in it.`,
  ]);
  const skipping = spec.replace(
    "for (const phase of TASK_PHASES) {",
    'for (const phase of TASK_PHASES) {\n      if (phase === "archived") {\n        continue;\n      }',
  );
  assert.equal(problems({ spec: skipping }).length, 1);
  const commented = spec.replace(
    "for (const phase of TASK_PHASES) {",
    "{ // for (const phase of TASK_PHASES)",
  );
  assert.equal(problems({ spec: commented }).length, 1);
});

test("a list the check cannot read says how to write it", () => {
  const frozen = gallery
    .replace("PageScenario[] = [", "PageScenario[] = Object.freeze([")
    .replace("];", "]);");
  assert.throws(
    () => problems({ gallery: frozen }),
    /write it as `export const projectsScenarios = \[ \.\.\. \];`/,
  );
});
