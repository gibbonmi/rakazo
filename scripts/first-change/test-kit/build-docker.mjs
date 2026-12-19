export const LABEL = "rakazo.first-change-kit";
export const TOKEN_LABEL = "rakazo.first-change-kit.token";
export const POSTGRES_IMAGE = "postgres:18";

export const said = (result) =>
  (result.stderr || result.error?.message || "").trim() || `exit ${result.status}`;

function inspect(tools, id) {
  const result = tools.exec("docker", ["container", "inspect", id]);
  if (result.error) return { answered: false, reason: result.error.message };
  if (result.status === 0) {
    try {
      return { answered: true, found: JSON.parse(result.stdout)[0] ?? null };
    } catch {
      return {
        answered: false,
        reason: "docker container inspect printed something other than JSON",
      };
    }
  }
  if (/no such container/i.test(result.stderr ?? "")) return { answered: true, found: null };
  return { answered: false, reason: said(result) };
}

export function dockerState(manifest, base, tools) {
  const result = tools.exec("docker", [
    "ps",
    "--all",
    "--no-trunc",
    "--filter",
    `label=${LABEL}=${base}`,
    "--format",
    "{{.ID}}",
  ]);
  if (result.error || result.status !== 0) return { answered: false, reason: said(result) };
  const labelled = result.stdout.split("\n").filter(Boolean);
  // Only an interrupted first start leaves a container whose id the manifest does not record.
  const unrecorded =
    manifest.stage === "creating-container" && !manifest.containerId && labelled.length === 1;
  const id = manifest.containerId ?? (unrecorded ? labelled[0] : null);
  const container = id ? inspect(tools, id) : { answered: true, found: null };
  if (!container.answered) return container;
  return { answered: true, container: container.found, labelled };
}

export function createCommand(manifest, base) {
  // The password goes to Docker by name; its value is only in Docker's own environment.
  return [
    "docker",
    "create",
    "--label",
    `${LABEL}=${base}`,
    "--label",
    `${TOKEN_LABEL}=${manifest.token}`,
    "-e",
    "POSTGRES_USER=rakazo",
    "-e",
    "POSTGRES_PASSWORD",
    "-e",
    "POSTGRES_DB=rakazo",
    "-p",
    `127.0.0.1:${manifest.ports.db}:5432`,
    POSTGRES_IMAGE,
  ];
}
