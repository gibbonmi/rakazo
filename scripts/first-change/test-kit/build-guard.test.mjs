import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { LABEL, POSTGRES_IMAGE, TOKEN_LABEL, volumeName } from "./build-docker.mjs";
import {
  base,
  editManifest,
  gitOk,
  manifestPath,
  readJson,
  snapshot,
  withStudy,
} from "./build-fixture.test-support.mjs";
import { CHECKS, COMMANDS } from "./build-guard.mjs";
import { acquireLock, containerName, LOCK_FILE, MANIFEST_FILE } from "./build-manifest.mjs";
import { docker } from "./docker-stand-in.mjs";
import { enableProjects, startBuild, stopBuild } from "./start-build.mjs";

const RUN = {
  start: async ({ request, tools }) => (await startBuild(request(), tools))?.lock.release(),
  stop: ({ study, tools }) => stopBuild(base(study), tools),
  enable: ({ study, tools }) => enableProjects(base(study), tools),
};
const REFUSES = "refuses, nothing changed";
const ALL_REFUSE = { start: REFUSES, stop: REFUSES, enable: REFUSES };
const NO_LOCK = "enable runs while the app's own run holds the lock";
const STOP_TOUCHES_DOCKER_ONLY =
  "stop removes only the build's container and volume, and nothing in the folders or the checkout";
const ALL_BUT_STOP = { start: REFUSES, stop: STOP_TOUCHES_DOCKER_ONLY, enable: REFUSES };

const moveAway = (study, folder) =>
  renameSync(path.join(base(study), folder), path.join(study, `moved-${folder}`));
const relabel = (labels, label, value) => {
  if (value === undefined) delete labels[label];
  else labels[label] = value;
};

// Each row breaks one check of a running build; each cell is what that command does then.
const ROWS = [
  {
    check: "regularFile",
    violation: "the manifest is gone",
    make: ({ study }) => moveAway(study, MANIFEST_FILE),
    said: /holds no first-change-build\.json, so this kit did not make it/,
    ...ALL_REFUSE,
  },
  {
    check: "regularFile",
    violation: "the manifest is a link to a copy",
    make: ({ study }) => {
      moveAway(study, MANIFEST_FILE);
      symlinkSync(path.join(study, `moved-${MANIFEST_FILE}`), manifestPath(study));
    },
    said: /first-change-build\.json is not a regular file/,
    ...ALL_REFUSE,
  },
  {
    check: "ownerOnly",
    violation: "others can read the manifest",
    make: ({ study }) => chmodSync(manifestPath(study), 0o644),
    said: /has mode 644, and it holds the build's passwords.*chmod 600/,
    ...ALL_REFUSE,
  },
  {
    check: "schemaValid",
    violation: "the manifest is not JSON",
    make: ({ study }) => writeFileSync(manifestPath(study), "{"),
    said: /first-change-build\.json is not valid JSON/,
    ...ALL_REFUSE,
  },
  {
    check: "schemaValid",
    violation: "the manifest records a container id at stage worktree",
    make: ({ study }) =>
      editManifest(study, (manifest) => Object.assign(manifest, { stage: "worktree" })),
    said: /its stage is worktree, but it records a container id/,
    ...ALL_REFUSE,
  },
  {
    check: "noLeftoverTemp",
    violation: "an interrupted write left the manifest's temporary file",
    make: ({ study }) => writeFileSync(`${manifestPath(study)}.tmp`, "{"),
    said: /first-change-build\.json\.tmp is left from an interrupted write/,
    ...ALL_REFUSE,
  },
  {
    check: "notHeldByAnotherRun",
    violation: "a live run holds the lock",
    make: ({ study }) => acquireLock(base(study)),
    said: new RegExp(`Another run of the kit, process ${process.pid}, holds`),
    start: REFUSES,
    stop: REFUSES,
    enable: NO_LOCK,
  },
  {
    check: "notHeldByAnotherRun",
    violation: "a run that ended left the lock",
    make: ({ study }) => {
      const ended = spawnSync(
        process.execPath,
        ["-e", "process.stdout.write(String(process.pid))"],
        {
          encoding: "utf8",
        },
      ).stdout;
      writeFileSync(path.join(base(study), LOCK_FILE), `${ended} 00\n`);
    },
    said: /was left by process \d+, which has ended\..*then clear the lock: rm /,
    start: REFUSES,
    stop: REFUSES,
    enable: NO_LOCK,
  },
  {
    check: "notALink",
    violation: "the data folder is gone",
    make: ({ study }) => moveAway(study, "data"),
    said: /data is missing\. If you moved it, move it back/,
    ...ALL_BUT_STOP,
  },
  {
    check: "notALink",
    violation: "the data folder is a link to a copy that holds the marker",
    make: ({ study }) => {
      cpSync(path.join(base(study), "data"), path.join(study, "copy"), { recursive: true });
      moveAway(study, "data");
      symlinkSync(path.join(study, "copy"), path.join(base(study), "data"));
    },
    said: /data is a symbolic link, so the kit did not make it/,
    ...ALL_BUT_STOP,
  },
  {
    check: "markerHasToken",
    violation: "another folder is swapped in at the data folder's path",
    make: ({ study }) => {
      moveAway(study, "data");
      mkdirSync(path.join(base(study), "data"));
      writeFileSync(path.join(base(study), "data", "someone-else.txt"), "keep\n");
    },
    said: /data does not hold this build's marker, so the kit did not make it/,
    ...ALL_BUT_STOP,
  },
  {
    check: "lockedWithToken",
    violation: "another worktree is swapped in at the checkout's path",
    make: ({ clone, commit, study }) => {
      const checkout = path.join(base(study), "checkout");
      gitOk(clone, "worktree", "unlock", checkout);
      gitOk(clone, "worktree", "move", checkout, path.join(study, "moved-checkout"));
      gitOk(clone, "worktree", "add", "--quiet", "--detach", checkout, commit);
    },
    said: /Git holds no lock on it with this build's token/,
    ...ALL_BUT_STOP,
  },
  {
    check: "lockedWithToken",
    violation: "a plain folder is at the checkout's path, and Git's record is the kit's",
    make: ({ study }) => {
      moveAway(study, "checkout");
      mkdirSync(path.join(base(study), "checkout"));
    },
    said: /the folder there is not the worktree the kit made/,
    ...ALL_BUT_STOP,
  },
  {
    check: "lockedWithToken",
    violation: "the checkout's folder is gone, and Git still records it",
    make: ({ study }) => moveAway(study, "checkout"),
    said: /is registered in .*, but its folder is missing\. If you moved it, move it back/,
    ...ALL_BUT_STOP,
  },
  {
    check: "noTrackedEdit",
    violation: "a tracked file in the checkout is edited",
    make: ({ study }) =>
      writeFileSync(
        path.join(base(study), "checkout/apps/web/main.js"),
        "export const changed = 1;\n",
      ),
    said: /has changes to tracked files, so it is not the build's commit: apps\/web\/main\.js/,
    ...ALL_BUT_STOP,
  },
  {
    check: "noForbiddenEnvFile",
    violation: "an ignored .env.local is in the checkout",
    make: ({ study }) => writeFileSync(path.join(base(study), "checkout/.env.local"), "PORT=1\n"),
    said: /checkout\/\.env\.local is a \.env file/,
    ...ALL_BUT_STOP,
  },
  {
    check: "dockerAnswers",
    violation: "Docker does not answer",
    make: ({ state }) => Object.assign(state, { answering: false }),
    said: /Docker did not answer \(Cannot connect to the Docker daemon/,
    ...ALL_REFUSE,
  },
  {
    check: "noStrangers",
    violation: "the build's container is renamed",
    make: ({ state }) => Object.assign(state.containers[0], { Name: "/renamed" }),
    said: /container \w{12}, named renamed, carries this build's label but not its name/,
    ...ALL_REFUSE,
  },
  {
    check: "containerIdMatches",
    violation: "the manifest records another container id",
    make: ({ study }) =>
      editManifest(study, (manifest) => Object.assign(manifest.container, { id: "2".repeat(64) })),
    said: /Docker's container first-change-build-1-\w+ is \w{12}, but the manifest records 222222222222/,
    ...ALL_REFUSE,
  },
  {
    check: "containerIdMatches",
    violation: "the manifest records no container, as after an interrupted start",
    make: ({ study }) =>
      editManifest(study, (manifest) => {
        manifest.stage = "creating-container";
        manifest.container.id = null;
      }),
    said: /the manifest records none: an interrupted start may have made it\. Run the build's start command again to adopt it/,
    start: "start adopts a container that carries both of the build's labels",
    stop: REFUSES,
    enable: REFUSES,
  },
  {
    check: "containerHasBothLabels",
    violation: "the container lacks the token label",
    make: ({ state }) => relabel(state.containers[0].Config.Labels, TOKEN_LABEL, undefined),
    said: /container first-change-build-1-\w+ does not carry this build's token/,
    ...ALL_REFUSE,
  },
  {
    check: "containerHasBothLabels",
    violation: "the container carries another build's token",
    make: ({ state }) => relabel(state.containers[0].Config.Labels, TOKEN_LABEL, "0".repeat(64)),
    said: /container first-change-build-1-\w+ does not carry this build's token/,
    ...ALL_REFUSE,
  },
  {
    check: "containerHasBothLabels",
    violation: "the container's build label names another folder",
    make: ({ state }) => relabel(state.containers[0].Config.Labels, LABEL, "/elsewhere"),
    said: /does not carry the label rakazo\.first-change-kit=/,
    ...ALL_REFUSE,
  },
  {
    check: "containerShape",
    violation: "the container runs another image",
    make: ({ state }) => Object.assign(state.containers[0].Config, { Image: "postgres:9" }),
    said: new RegExp(`runs postgres:9, not ${POSTGRES_IMAGE}`),
    ...ALL_REFUSE,
  },
  {
    check: "volumeHasBothLabels",
    violation: "the volume carries another build's token",
    make: ({ state }) => relabel(state.volumes[0].Labels, TOKEN_LABEL, "0".repeat(64)),
    said: /volume first-change-build-1-\w+-data does not carry this build's labels/,
    ...ALL_REFUSE,
  },
  {
    check: "volumeHasBothLabels",
    violation: "the volume lacks the build label",
    make: ({ state }) => relabel(state.volumes[0].Labels, LABEL, undefined),
    said: /volume first-change-build-1-\w+-data does not carry this build's labels/,
    ...ALL_REFUSE,
  },
];

test("every check has a row, and every row says what each command does", () => {
  const checks = Object.values(CHECKS).flatMap((list) => list.map((check) => check.name));
  assert.deepEqual([...new Set(ROWS.map((row) => row.check))].sort(), checks.sort());
  assert.deepEqual(Object.keys(RUN).sort(), Object.keys(COMMANDS).sort());
  for (const row of ROWS)
    for (const command of Object.keys(COMMANDS))
      assert.ok(typeof row[command] === "string", `${row.violation}: no cell for ${command}`);
});

for (const row of ROWS)
  for (const command of Object.keys(COMMANDS))
    test(`${command}, when ${row.violation}: ${row[command]}`, async () => {
      await withStudy(async (ctx) => {
        await ctx.start();
        ctx.state.spaceId = "space-1";
        await row.make(ctx);
        const before = snapshot(ctx);
        let refusal = null;
        try {
          await RUN[command](ctx);
        } catch (error) {
          refusal = error;
        }
        if (row[command] !== REFUSES) {
          assert.equal(refusal, null, `refused, but the table allows it: ${row[command]}`);
          return;
        }
        assert.match(refusal?.message ?? "it went on", /^Refusing to touch the build in /);
        assert.match(refusal.message, row.said);
        assert.equal(snapshot(ctx), before, "the refused command changed something");
      });
    });

const foreignContainer = ({ state, study }, labels) =>
  docker(state, [
    "run",
    "--name",
    containerName(base(study), "build-1"),
    ...Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
    POSTGRES_IMAGE,
  ]);
const hook =
  (script) =>
  ({ clone }) =>
    writeFileSync(path.join(clone, ".git/hooks/post-checkout"), `#!/bin/sh\n${script}\n`, {
      mode: 0o755,
    });

// A first start makes the manifest, the lock and the folders, so their rows do not apply to it.
const FIRST_START = [
  {
    check: "noForbiddenEnvFile",
    violation: "the commit tracks .env.development",
    files: { ".env.development": "PORT=1\n" },
    said: /the build's commit \w{9} tracks \.env\.development, a \.env file/,
  },
  {
    check: "noForbiddenEnvFile",
    violation: "the commit's post-checkout hook writes .env.local",
    make: hook("echo PORT=1 > .env.local"),
    said: /checkout\/\.env\.local is a \.env file/,
    madeCheckout: true,
  },
  {
    check: "noTrackedEdit",
    violation: "the commit's post-checkout hook edits a tracked file",
    make: hook("echo changed > apps/web/main.js"),
    said: /has changes to tracked files, so it is not the build's commit: apps\/web\/main\.js/,
    madeCheckout: true,
  },
  {
    check: "lockedWithToken",
    violation: "Git records a worktree whose folder is gone at the checkout's path",
    make: ({ clone, commit, study }) => {
      gitOk(
        clone,
        "worktree",
        "add",
        "--quiet",
        "--detach",
        path.join(base(study), "checkout"),
        commit,
      );
      rmSync(base(study), { recursive: true });
    },
    said: /is registered in .*, but its folder is missing/,
  },
  {
    check: "dockerAnswers",
    violation: "Docker does not answer",
    make: ({ state }) => Object.assign(state, { answering: false }),
    said: /Docker did not answer/,
  },
  {
    check: "noStrangers",
    violation: "a container carries the build's label under another name",
    make: ({ state, study }) =>
      docker(state, [
        "run",
        "--name",
        "other",
        "--label",
        `${LABEL}=${base(study)}`,
        POSTGRES_IMAGE,
      ]),
    said: /named other, carries this build's label but not its name/,
  },
  {
    check: "containerHasBothLabels",
    violation: "a container with the build's name holds another build's token",
    make: (ctx) =>
      foreignContainer(ctx, { [LABEL]: base(ctx.study), [TOKEN_LABEL]: "0".repeat(64) }),
    said: /does not carry this build's token, so the kit did not make it/,
  },
  {
    check: "volumeHasBothLabels",
    violation: "a volume with the build's name carries no label",
    make: ({ state, study }) => {
      const name = volumeName({ container: { name: containerName(base(study), "build-1") } });
      docker(state, ["volume", "create", name]);
    },
    said: /-data does not carry this build's labels, so the kit did not make it/,
  },
];

for (const row of FIRST_START)
  test(`a first start, when ${row.violation}: refuses before ${row.madeCheckout ? "install" : "it makes anything"}`, async () => {
    await withStudy(async (ctx) => {
      await row.make?.(ctx);
      const { state, study } = ctx;
      const before = JSON.stringify([state.containers, state.volumes]);
      await assert.rejects(startBuild(ctx.request(), ctx.tools), (error) => {
        assert.match(error.message, /^Refusing to touch the build in /);
        assert.match(error.message, row.said);
        return true;
      });
      assert.equal(JSON.stringify([state.containers, state.volumes]), before);
      assert.deepEqual(state.pnpm, [], "nothing ran in the checkout");
      if (!row.madeCheckout) assert.equal(existsSync(base(study)), false);
      else {
        assert.equal(readJson(manifestPath(study)).stage, "worktree");
        assert.equal(existsSync(path.join(base(study), LOCK_FILE)), false);
      }
    }, row.files);
  });
