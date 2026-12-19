// Docker is asked each time: the stage is never proof that a container or volume exists.
export const LABEL = "rakazo.first-change-kit";
export const TOKEN_LABEL = "rakazo.first-change-kit.token";
export const POSTGRES_IMAGE = "postgres:18";
// The postgres image declares this volume; mounting the named one here leaves no anonymous one.
export const DATA_PATH = "/var/lib/postgresql";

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
