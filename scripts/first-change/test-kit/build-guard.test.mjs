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
import { LABEL, POSTGRES_IMAGE, TOKEN_LABEL } from "./build-docker.mjs";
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
import { acquireLock, LOCK_FILE, MANIFEST_FILE } from "./build-manifest.mjs";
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
  "stop removes only the build's container, with its database, and nothing in the folders or the checkout";
const ADOPTS = "start adopts the one container that carries the build's label and token";
const ALL_BUT_STOP = { start: REFUSES, stop: STOP_TOUCHES_DOCKER_ONLY, enable: REFUSES };

const outsideDocker = (ctx) => {
  const { files, worktrees, pnpm } = JSON.parse(snapshot(ctx));
  return {
    files: files.filter((entry) => !entry.startsWith(`build-1/${MANIFEST_FILE} `)),
    worktrees,
    pnpm,
  };
};
const EFFECTS = {
  [STOP_TOUCHES_DOCKER_ONLY]: (ctx, before) => {
    assert.deepEqual([ctx.state.containers, ctx.state.volumes], [[], []]);
    assert.equal(readJson(manifestPath(ctx.study)).stage, "stopped");
    assert.deepEqual(outsideDocker(ctx), before);
  },
  [NO_LOCK]: (ctx, before) =>
    assert.deepEqual(ctx.state.pnpm.slice(before.pnpm.length), [
      {
        cwd: path.join(base(ctx.study), "checkout"),
        args: "--filter @rakazo/api exec node --import tsx src/cli/admin.ts space projects space-1 enable",
      },
    ]),
  [ADOPTS]: (ctx) => {
    const { stage, containerId } = readJson(manifestPath(ctx.study));
    assert.deepEqual([stage, containerId], ["container", ctx.recorded]);
  },
};
const refusedFor = (message, [object, reason], ctx) =>
  assert.ok(
    message.split("\n").some((line) => line.includes(object(ctx)) && line.includes(reason)),
    `${message}\ndoes not name ${object(ctx)} with "${reason}"`,
  );

const moveAway = (study, folder) =>
  renameSync(path.join(base(study), folder), path.join(study, `moved-${folder}`));
const relabel = (labels, label, value) => {
  if (value === undefined) delete labels[label];
  else labels[label] = value;
};
const labelledContainer = ({ state, study }, ...flags) =>
  docker(state, ["create", "--label", `${LABEL}=${base(study)}`, ...flags, POSTGRES_IMAGE]);
const manifestOf = ({ study }) => manifestPath(study);
const inBuild =
  (name) =>
  ({ study }) =>
    path.join(base(study), name);
const recorded = (ctx) => ctx.recorded.slice(0, 12);
const newest = ({ state }) => state.containers.at(-1).Id.slice(0, 12);

const ROWS = [
  {
    check: "regularFile",
    violation: "the manifest is gone",
    make: ({ study }) => moveAway(study, MANIFEST_FILE),
    names: [({ study }) => base(study), `holds no ${MANIFEST_FILE}`],
    ...ALL_REFUSE,
  },
  {
    check: "regularFile",
    violation: "the manifest is a link to a copy",
    make: ({ study }) => {
      moveAway(study, MANIFEST_FILE);
      symlinkSync(path.join(study, `moved-${MANIFEST_FILE}`), manifestPath(study));
    },
    names: [manifestOf, "is not a regular file"],
    ...ALL_REFUSE,
  },
  {
    check: "ownerOnly",
    violation: "others can read the manifest",
    make: ({ study }) => chmodSync(manifestPath(study), 0o644),
    names: [manifestOf, "has mode 644"],
    ...ALL_REFUSE,
  },
  {
    check: "schemaValid",
    violation: "the manifest is not JSON",
    make: ({ study }) => writeFileSync(manifestPath(study), "{"),
    names: [manifestOf, "is not valid JSON"],
    ...ALL_REFUSE,
  },
  {
    check: "schemaValid",
    violation: "the manifest records a container id at stage worktree",
    make: ({ study }) => editManifest(study, (manifest) => (manifest.stage = "worktree")),
    names: [manifestOf, "its stage is worktree, but it records a container id"],
    ...ALL_REFUSE,
  },
  {
    check: "noLeftoverTemp",
    violation: "an interrupted write left the manifest's temporary file",
    make: ({ study }) => writeFileSync(`${manifestPath(study)}.tmp`, "{"),
    names: [({ study }) => `${manifestPath(study)}.tmp`, "is left from an interrupted write"],
    ...ALL_REFUSE,
  },
  {
    check: "takesTheLock",
    violation: "a live run holds the lock",
    make: ({ study }) => acquireLock(base(study)),
    names: [inBuild(LOCK_FILE), `Another run of the kit, process ${process.pid}, holds`],
    start: REFUSES,
    stop: REFUSES,
    enable: NO_LOCK,
  },
  {
    check: "takesTheLock",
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
    names: [inBuild(LOCK_FILE), "which has ended"],
    start: REFUSES,
    stop: REFUSES,
    enable: NO_LOCK,
  },
  {
    check: "notALink",
    violation: "the data folder is gone",
    make: ({ study }) => moveAway(study, "data"),
    names: [inBuild("data"), "is missing"],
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
    names: [inBuild("data"), "is a symbolic link"],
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
    names: [inBuild("data"), "does not hold this build's marker for its data folder"],
    ...ALL_BUT_STOP,
  },
  {
    check: "markerHasToken",
    violation: "the build's own data and repos folders are swapped",
    make: ({ study }) => {
      moveAway(study, "data");
      renameSync(path.join(base(study), "repos"), path.join(base(study), "data"));
      renameSync(path.join(study, "moved-data"), path.join(base(study), "repos"));
    },
    names: [inBuild("data"), "does not hold this build's marker for its data folder"],
    ...ALL_BUT_STOP,
  },
  {
    check: "noFilterDriver",
    violation: "the clone configures a Git filter driver",
    make: ({ clone }) => gitOk(clone, "config", "filter.demo.smudge", "cat"),
    names: [({ clone }) => clone, "configures a Git filter driver"],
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
    names: [inBuild("checkout"), "Git holds no lock on it with this build's token"],
    ...ALL_BUT_STOP,
  },
  {
    check: "lockedWithToken",
    violation: "a plain folder is at the checkout's path, and Git's record is the kit's",
    make: ({ study }) => {
      moveAway(study, "checkout");
      mkdirSync(path.join(base(study), "checkout"));
    },
    names: [inBuild("checkout"), "is not the worktree the kit made"],
    ...ALL_BUT_STOP,
  },
  {
    check: "lockedWithToken",
    violation: "the checkout's folder is gone, and Git still records it",
    make: ({ study }) => moveAway(study, "checkout"),
    names: [inBuild("checkout"), "its folder is missing"],
    ...ALL_BUT_STOP,
  },
  {
    check: "lockedWithToken",
    violation: "the checkout and Git's record of it are gone",
    make: ({ clone, study }) => {
      const checkout = path.join(base(study), "checkout");
      gitOk(clone, "worktree", "unlock", checkout);
      gitOk(clone, "worktree", "remove", "--force", checkout);
    },
    names: [inBuild("checkout"), "is gone, and Git no longer records it"],
    ...ALL_BUT_STOP,
  },
  {
    check: "onlyCommittedFiles",
    violation: "a tracked file in the checkout is edited",
    make: ({ study }) =>
      writeFileSync(
        path.join(base(study), "checkout/apps/web/main.js"),
        "export const changed = 1;\n",
      ),
    names: [() => "apps/web/main.js", "has changes to tracked files"],
    ...ALL_BUT_STOP,
  },
  {
    check: "onlyCommittedFiles",
    violation: "a file Git does not track is added to the checkout",
    make: ({ study }) =>
      writeFileSync(
        path.join(base(study), "checkout/apps/web/vite.config.js"),
        "export default {};\n",
      ),
    names: [() => "apps/web/vite.config.js", "has files Git does not track"],
    ...ALL_BUT_STOP,
  },
  {
    check: "onlyCommittedFiles",
    violation: "a tracked file is marked assume-unchanged, then edited",
    make: ({ study }) => {
      const checkout = path.join(base(study), "checkout");
      gitOk(checkout, "update-index", "--assume-unchanged", "apps/web/main.js");
      writeFileSync(path.join(checkout, "apps/web/main.js"), "export const changed = 1;\n");
    },
    names: [() => "apps/web/main.js", "marks tracked files assume-unchanged or skip-worktree"],
    ...ALL_BUT_STOP,
  },
  {
    check: "noForbiddenEnvFile",
    violation: "an ignored .env.local is in the checkout",
    make: ({ study }) => writeFileSync(path.join(base(study), "checkout/.env.local"), "PORT=1\n"),
    names: [inBuild("checkout/.env.local"), "is a .env file"],
    ...ALL_BUT_STOP,
  },
  {
    check: "dockerAnswers",
    violation: "Docker does not answer",
    make: ({ state }) => Object.assign(state, { answering: false }),
    names: [() => "Docker", "did not answer"],
    ...ALL_REFUSE,
  },
  {
    check: "noStrangers",
    violation: "another container carries the build's label",
    make: (ctx) => labelledContainer(ctx),
    names: [newest, "carries this build's label, and the manifest does not record it"],
    ...ALL_REFUSE,
  },
  {
    check: "noStrangers",
    violation:
      "the manifest is reset to stage worktree, with no container id, while the container stays",
    make: ({ study }) =>
      editManifest(study, (manifest) => {
        manifest.stage = "worktree";
        manifest.containerId = null;
      }),
    names: [recorded, "carries this build's label, and the manifest does not record it"],
    ...ALL_REFUSE,
  },
  {
    check: "containerIdMatches",
    violation: "a container named with the recorded id stands in for the removed one",
    make: (ctx) => {
      const { Id, Config } = ctx.state.containers[0];
      docker(ctx.state, ["rm", "--force", "--volumes", Id]);
      labelledContainer(
        ctx,
        "--name",
        Id,
        "--label",
        `${TOKEN_LABEL}=${Config.Labels[TOKEN_LABEL]}`,
        "-p",
        "127.0.0.1:3252:5432",
      );
    },
    names: [recorded, "with another one"],
    ...ALL_REFUSE,
  },
  {
    check: "containerIdMatches",
    violation: "the manifest records no container, as after an interrupted start",
    make: ({ study }) =>
      editManifest(study, (manifest) => {
        manifest.stage = "creating-container";
        manifest.containerId = null;
      }),
    names: [recorded, "an interrupted start made it"],
    start: ADOPTS,
    stop: REFUSES,
    enable: REFUSES,
  },
  {
    check: "containerHasBothLabels",
    violation: "the container lacks the token label",
    make: ({ state }) => relabel(state.containers[0].Config.Labels, TOKEN_LABEL, undefined),
    names: [recorded, "does not carry this build's token"],
    ...ALL_REFUSE,
  },
  {
    check: "containerHasBothLabels",
    violation: "the container carries another build's token",
    make: ({ state }) => relabel(state.containers[0].Config.Labels, TOKEN_LABEL, "0".repeat(64)),
    names: [recorded, "does not carry this build's token"],
    ...ALL_REFUSE,
  },
  {
    check: "containerHasBothLabels",
    violation: "the container's build label names another folder",
    make: ({ state }) => relabel(state.containers[0].Config.Labels, LABEL, "/elsewhere"),
    names: [recorded, `does not carry the label ${LABEL}=`],
    ...ALL_REFUSE,
  },
  {
    check: "containerShape",
    violation: "the container runs another image",
    make: ({ state }) => Object.assign(state.containers[0].Config, { Image: "postgres:9" }),
    names: [recorded, `runs postgres:9, not ${POSTGRES_IMAGE}`],
    ...ALL_REFUSE,
  },
  {
    check: "containerShape",
    violation: "the container publishes the database on every address",
    make: ({ state }) =>
      (state.containers[0].HostConfig.PortBindings["5432/tcp"] = [
        { HostIp: "0.0.0.0", HostPort: "3252" },
      ]),
    names: [recorded, "not 127.0.0.1:3252"],
    ...ALL_REFUSE,
  },
];

test("every check has a row, and every row says what each command does", () => {
  const checks = Object.values(CHECKS).flatMap((list) => list.map((check) => check.name));
  assert.deepEqual([...new Set(ROWS.map((row) => row.check))].sort(), checks.sort());
  assert.deepEqual(Object.keys(RUN).sort(), Object.keys(COMMANDS).sort());
  for (const row of ROWS)
    for (const command of Object.keys(COMMANDS))
      assert.ok(
        row[command] === REFUSES || EFFECTS[row[command]],
        `${row.violation}: no refusal or effect for ${command}`,
      );
});

for (const row of ROWS)
  for (const command of Object.keys(COMMANDS))
    test(`${command}, when ${row.violation}: ${row[command]}`, async () => {
      await withStudy(async (ctx) => {
        await ctx.start();
        ctx.state.spaceId = "space-1";
        ctx.recorded = readJson(manifestPath(ctx.study)).containerId;
        await row.make(ctx);
        const before = snapshot(ctx);
        const outside = outsideDocker(ctx);
        let refusal = null;
        try {
          await RUN[command](ctx);
        } catch (error) {
          refusal = error;
        }
        if (row[command] !== REFUSES) {
          assert.equal(refusal, null, `refused, but the table allows it: ${row[command]}`);
          EFFECTS[row[command]](ctx, outside);
          return;
        }
        assert.match(refusal?.message ?? "it went on", /^Refusing to touch the build in /);
        refusedFor(refusal.message, row.names, ctx);
        assert.equal(snapshot(ctx), before, "the refused command changed something");
      });
    });

const FIRST_START = [
  {
    check: "noForbiddenEnvFile",
    violation: "the commit tracks .env.development",
    files: { ".env.development": "PORT=1\n" },
    names: [({ commit }) => commit.slice(0, 9), "tracks .env.development, a .env file"],
  },
  {
    check: "noForbiddenEnvFile",
    violation: "a .env.local appears in the checkout while Git makes it",
    duringCheckout: (checkout) => writeFileSync(path.join(checkout, ".env.local"), "PORT=1\n"),
    names: [inBuild("checkout/.env.local"), "is a .env file"],
  },
  {
    check: "onlyCommittedFiles",
    violation: "a tracked file changes while Git makes the checkout",
    duringCheckout: (checkout) => writeFileSync(path.join(checkout, "apps/web/main.js"), "1;\n"),
    names: [() => "apps/web/main.js", "has changes to tracked files"],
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
    names: [inBuild("checkout"), "its folder is missing"],
  },
  {
    check: "dockerAnswers",
    violation: "Docker does not answer",
    make: ({ state }) => Object.assign(state, { answering: false }),
    names: [() => "Docker", "did not answer"],
  },
  {
    check: "noStrangers",
    violation: "a container carries the build's label",
    make: (ctx) => labelledContainer(ctx),
    names: [newest, "carries this build's label, and the manifest does not record it"],
  },
];

const changingCheckout = (tools, change) => ({
  ...tools,
  exec(file, args, options) {
    const result = tools.exec(file, args, options);
    if (args.includes("worktree") && args.includes("add")) change(args.at(-2));
    return result;
  },
});

for (const row of FIRST_START)
  test(`a first start, when ${row.violation}: refuses before ${row.duringCheckout ? "install" : "it makes anything"}`, async () => {
    await withStudy(async (ctx) => {
      await row.make?.(ctx);
      const { state, study } = ctx;
      const before = JSON.stringify([state.containers, state.volumes]);
      const tools = row.duringCheckout
        ? changingCheckout(ctx.tools, row.duringCheckout)
        : ctx.tools;
      await assert.rejects(startBuild(ctx.request(), tools), (error) => {
        assert.match(error.message, /^Refusing to touch the build in /);
        refusedFor(error.message, row.names, ctx);
        return true;
      });
      assert.equal(JSON.stringify([state.containers, state.volumes]), before);
      assert.deepEqual(state.pnpm, [], "nothing ran in the checkout");
      if (!row.duringCheckout) assert.equal(existsSync(base(study)), false);
      else {
        assert.equal(readJson(manifestPath(study)).stage, "worktree");
        assert.equal(existsSync(path.join(base(study), LOCK_FILE)), false);
      }
    }, row.files);
  });

test("no hook of the clone runs while the kit makes or checks the checkout", async () => {
  await withStudy(async ({ clone, dir, start }) => {
    const ran = path.join(dir, "hook-ran");
    const hook = `#!/bin/sh\necho "$0" >> ${ran}\n`;
    writeFileSync(path.join(clone, ".git/hooks/post-checkout"), hook, { mode: 0o755 });
    mkdirSync(path.join(dir, "hooks"));
    writeFileSync(path.join(dir, "hooks/post-checkout"), hook, { mode: 0o755 });
    gitOk(clone, "config", "core.hooksPath", path.join(dir, "hooks"));
    await start();
    await start();
    assert.equal(existsSync(ran), false, "a hook ran");
  });
});
