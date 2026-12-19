// The manifest's stage is never taken as proof that a container or volume exists.
import { STAGES } from "./build-manifest.mjs";

export const LABEL = "rakazo.first-change-kit";
export const TOKEN_LABEL = "rakazo.first-change-kit.token";
const POSTGRES_IMAGE = "postgres:18";
// The postgres image declares this volume; mounting the named one here leaves no anonymous one.
const DATA_PATH = "/var/lib/postgresql";

const short = (id) => String(id).slice(0, 12);

export function volumeName(manifest) {
  return `${manifest.container.name}-data`;
}

function inspect(tools, kind, name) {
  const result = tools.exec("docker", [kind, "inspect", name]);
  if (result.error) return { answered: false, reason: result.error.message };
  if (result.status === 0) {
    try {
      return { answered: true, found: JSON.parse(result.stdout)[0] ?? null };
    } catch {
      return {
        answered: false,
        reason: `docker ${kind} inspect printed something other than JSON`,
      };
    }
  }
  if (new RegExp(`no such ${kind}`, "i").test(result.stderr ?? ""))
    return { answered: true, found: null };
  return {
    answered: false,
    reason: (result.stderr ?? "").trim() || `docker ${kind} inspect exited with ${result.status}`,
  };
}

function labelled(tools, kind, base) {
  const args =
    kind === "container"
      ? [
          "ps",
          "--all",
          "--no-trunc",
          "--filter",
          `label=${LABEL}=${base}`,
          "--format",
          "{{.ID}} {{.Names}}",
        ]
      : ["volume", "ls", "--filter", `label=${LABEL}=${base}`, "--format", "{{.Name}}"];
  const result = tools.exec("docker", args);
  if (result.error || result.status !== 0)
    return {
      answered: false,
      reason:
        (result.stderr || result.error?.message || "").trim() ||
        `docker exited with ${result.status}`,
    };
  return { answered: true, found: result.stdout.split("\n").filter(Boolean) };
}

export function dockerState(manifest, base, tools) {
  const answers = {
    container: inspect(tools, "container", manifest.container.name),
    volume: inspect(tools, "volume", volumeName(manifest)),
    labelledContainers: labelled(tools, "container", base),
    labelledVolumes: labelled(tools, "volume", base),
  };
  const silent = Object.values(answers).find((answer) => !answer.answered);
  if (silent) return { answered: false, reason: silent.reason };
  return {
    answered: true,
    ...Object.fromEntries(Object.entries(answers).map(([key, answer]) => [key, answer.found])),
  };
}

function strangers(manifest, state) {
  const problems = [];
  for (const line of state.labelledContainers) {
    const [id, name] = line.split(" ");
    if (name !== manifest.container.name)
      problems.push(
        `container ${short(id)}, named ${name}, carries this build's label but not its name. See it: docker container inspect ${short(id)}`,
      );
  }
  for (const name of state.labelledVolumes)
    if (name !== volumeName(manifest))
      problems.push(
        `volume ${name} carries this build's label but not its name. See it: docker volume inspect ${name}`,
      );
  return problems;
}

function volumeLabelProblems(manifest, base, volume) {
  const labels = volume.Labels ?? {};
  if (labels[LABEL] === base && labels[TOKEN_LABEL] === manifest.token) return [];
  return [
    `volume ${volume.Name} does not carry this build's labels, so the kit did not make it. See it: docker volume inspect ${volume.Name}`,
  ];
}

function containerProblems(manifest, base, container) {
  const { name } = manifest.container;
  const problems = [];
  if (container.Name !== `/${name}`)
    problems.push(`container ${short(container.Id)} is named ${container.Name}, not ${name}`);
  const labels = container.Config?.Labels ?? {};
  if (labels[LABEL] !== base)
    problems.push(`container ${name} does not carry the label ${LABEL}=${base}`);
  if (labels[TOKEN_LABEL] !== manifest.token)
    problems.push(`container ${name} does not carry this build's token`);
  if (container.Config?.Image !== POSTGRES_IMAGE)
    problems.push(`container ${name} runs ${container.Config?.Image}, not ${POSTGRES_IMAGE}`);
  const binding = JSON.stringify(container.HostConfig?.PortBindings?.["5432/tcp"] ?? null);
  const expected = JSON.stringify([{ HostIp: "127.0.0.1", HostPort: String(manifest.ports.db) }]);
  if (binding !== expected)
    problems.push(`container ${name} publishes ${binding}, not 127.0.0.1:${manifest.ports.db}`);
  const mounts = (container.Mounts ?? []).map(
    (mount) => `${mount.Type} ${mount.Name ?? mount.Source} at ${mount.Destination}`,
  );
  const want = `volume ${volumeName(manifest)} at ${DATA_PATH}`;
  if (mounts.join() !== want)
    problems.push(`container ${name} mounts ${mounts.join(", ") || "nothing"}, not only ${want}`);
  return problems;
}

/**
 * An interrupted start's container or volume is adopted only when it carries the build's names,
 * label and token.
 */
export function startFacts(manifest, base, tools) {
  const facts = { problems: [], adoptContainer: null, volumeMade: false, running: false };
  const { problems } = facts;
  const state = dockerState(manifest, base, tools);
  if (!state.answered) {
    problems.push(`Docker did not answer (${state.reason}). See why: docker info`);
    return facts;
  }
  problems.push(...strangers(manifest, state));
  const { name, id } = manifest.container;
  const reached = (stage) => STAGES.indexOf(manifest.stage) >= STAGES.indexOf(stage);
  const see = `See it: docker container inspect ${name}`;
  if (state.volume) {
    if (!reached("creating-container"))
      problems.push(
        `a volume named ${volumeName(manifest)} exists, and this build did not make it. See it: docker volume inspect ${volumeName(manifest)}`,
      );
    else {
      problems.push(...volumeLabelProblems(manifest, base, state.volume));
      facts.volumeMade = true;
    }
  } else if (manifest.stage === "container")
    problems.push(
      `the build's database volume ${volumeName(manifest)} is gone. Take this build down with --stop and start a new one in a new folder`,
    );
  const container = state.container;
  if (!container) {
    if (manifest.stage === "container")
      problems.push(
        `the build's container ${name} (${short(id)}) is gone. Take this build down with --stop and start a new one in a new folder`,
      );
    return facts;
  }
  if (!reached("creating-container")) {
    problems.push(`a container named ${name} exists, and this build did not make it. ${see}`);
    return facts;
  }
  const wrong = containerProblems(manifest, base, container);
  if (id && container.Id !== id)
    wrong.push(
      `container ${name} is ${short(container.Id)}, but the manifest records ${short(id)}`,
    );
  if (wrong.length) problems.push(...wrong.map((line) => `${line}. ${see}`));
  else {
    if (!id) facts.adoptContainer = container.Id;
    facts.running = container.State?.Running === true;
  }
  return facts;
}

/**
 * The container goes only when Docker's id for the build's name and label is the id the manifest
 * records; the volume only when it carries the build's label and token.
 */
export function stopProblems(manifest, base, state) {
  const { name, id } = manifest.container;
  const problems = strangers(manifest, state);
  const container = state.container;
  if (container) {
    const see = `See it: docker container inspect ${short(container.Id)}`;
    if (!id)
      problems.push(
        `Docker has a container ${name}, ${short(container.Id)}, and the manifest records none: an interrupted start may have made it. Run the build's start command again to adopt it, then --stop. ${see}`,
      );
    else if (container.Id !== id)
      problems.push(
        `Docker's container ${name} is ${short(container.Id)}, but the manifest records ${short(id)}. ${see}`,
      );
    if (container.Config?.Labels?.[LABEL] !== base)
      problems.push(`container ${name} does not carry the label ${LABEL}=${base}. ${see}`);
  }
  if (state.volume) problems.push(...volumeLabelProblems(manifest, base, state.volume));
  return problems;
}

export function dockerCommands(manifest, base) {
  const labels = ["--label", `${LABEL}=${base}`, "--label", `${TOKEN_LABEL}=${manifest.token}`];
  return {
    volume: ["docker", "volume", "create", ...labels, volumeName(manifest)],
    // The password goes to Docker by name; its value is only in Docker's own environment.
    run: [
      "docker",
      "run",
      "-d",
      "--name",
      manifest.container.name,
      ...labels,
      "--mount",
      `type=volume,source=${volumeName(manifest)},target=${DATA_PATH}`,
      "-e",
      "POSTGRES_USER=rakazo",
      "-e",
      "POSTGRES_PASSWORD",
      "-e",
      "POSTGRES_DB=rakazo",
      "-p",
      `127.0.0.1:${manifest.ports.db}:5432`,
      POSTGRES_IMAGE,
    ],
  };
}

export function removeDatabase(manifest, state, tools) {
  const removed = [];
  const failed = [];
  const said = (result) =>
    (result.stderr || result.error?.message || "").trim() || `exit ${result.status}`;
  if (state.container) {
    const target = state.container.Id;
    const stop = tools.exec("docker", ["stop", target]);
    const rm = stop.status === 0 ? tools.exec("docker", ["rm", target]) : stop;
    const after = rm.status === 0 ? inspect(tools, "container", target) : null;
    if (after?.answered && !after.found)
      removed.push(`Removed the container ${manifest.container.name} (${short(target)}).`);
    else
      failed.push(
        `Docker did not remove the container ${short(target)}: ${after?.reason ?? said(rm)}`,
      );
  }
  if (state.volume && failed.length === 0) {
    const name = volumeName(manifest);
    const rm = tools.exec("docker", ["volume", "rm", name]);
    const after = rm.status === 0 ? inspect(tools, "volume", name) : null;
    if (after?.answered && !after.found) removed.push(`Removed the database volume ${name}.`);
    else failed.push(`Docker did not remove the volume ${name}: ${after?.reason ?? said(rm)}`);
  }
  return { removed, failed };
}
