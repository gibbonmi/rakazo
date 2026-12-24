import { randomUUID } from "node:crypto";
import type {
  DevProject,
  DevWorkspaceCapabilities,
  ProjectCheckCommand,
  ProjectPreference,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import {
  IsolationError,
  isUniqueViolation,
  requireSpaceOwner,
  safeIsSpaceOwner,
  visibleBotWhere,
} from "@rakazo/db";
import { skillReadFromTool } from "../tools/skill-tools.js";
import { isCommitAncestor } from "./workspace-accept-git.js";
import { resolveBaseCommit } from "./workspace-git.js";
import {
  checkCommandsEqual,
  detectAuthorizedChecksAtCommit,
  listAuthorizedRepositories,
  resolveAuthorizedProjectChecks,
  resolveAuthorizedRepository,
  resolveProjectRepository,
} from "./workspace-security.js";
import type {
  DevWorkspaceConfig,
  DevWorkspaceDeps,
  WorkspaceActor,
} from "./workspace-service-shared.js";
import {
  assertAuthorizedDevTask,
  assertSpaceWorkspaceAccess,
  mapProject,
  parseProjectCheckCommands,
  parseProjectPreferences,
} from "./workspace-service-shared.js";

export async function getDevWorkspaceCapabilities(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
): Promise<DevWorkspaceCapabilities> {
  const [membership, policy] = await Promise.all([
    deps.prisma.spaceMember.findUnique({
      where: { spaceId_userId: { spaceId: actor.spaceId, userId: actor.userId } },
      select: { userId: true },
    }),
    deps.prisma.spacePolicy.findUnique({
      where: { spaceId: actor.spaceId },
      select: { allowDevWorkspaces: true },
    }),
  ]);
  if (!membership) throw new IsolationError();
  const spaceAllowed = policy?.allowDevWorkspaces === true;
  const [authorized, newTaskModels] = spaceAllowed
    ? await Promise.all([
        listAuthorizedRepositories(deps.config.authorizedRoots),
        readNewTaskModels(deps, actor),
      ])
    : [[], []];
  return {
    enabled: spaceAllowed,
    spaceAllowed,
    workspaceConfigured: deps.config.authorizedRoots.length > 0,
    authorizedRepositories: authorized.map(({ canonicalPath: _hidden, ...repo }) => repo),
    newTaskModels,
  };
}

async function readNewTaskModels(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
): Promise<DevWorkspaceCapabilities["newTaskModels"]> {
  if (!deps.nextRunModels) return undefined;
  const bots = await deps.prisma.bot.findMany({
    where: {
      spaceId: actor.spaceId,
      archivedAt: null,
      ...visibleBotWhere(actor.userId, await safeIsSpaceOwner(deps.prisma, actor)),
    },
    select: {
      id: true,
      modelProvider: true,
      modelId: true,
      modelCredentialId: true,
      thinkingLevel: true,
    },
  });
  const models = await deps.nextRunModels(
    actor,
    bots.map((bot) => ({ bot })),
  );
  return models.map((model, index) => ({ ...model, botId: bots[index]!.id }));
}

export async function listDevProjects(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  options: { includeArchived?: boolean } = {},
): Promise<DevProject[]> {
  await assertSpaceWorkspaceAccess(deps.prisma, actor);
  const rows = await deps.prisma.devProject.findMany({
    where: {
      spaceId: actor.spaceId,
      ...(options.includeArchived ? {} : { archivedAt: null }),
    },
    include: {
      _count: {
        select: {
          tasks: {
            where: { ownerUserId: actor.userId, archivedAt: null },
          },
        },
      },
    },
    orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
  });
  return rows.map(mapProject);
}

export async function getDevProject(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  projectId: string,
): Promise<DevProject> {
  await assertSpaceWorkspaceAccess(deps.prisma, actor);
  const row = await deps.prisma.devProject.findFirst({
    where: { id: projectId, spaceId: actor.spaceId },
    include: {
      _count: {
        select: {
          tasks: {
            where: { ownerUserId: actor.userId, archivedAt: null },
          },
        },
      },
    },
  });
  if (!row) throw new IsolationError();
  return mapProject(row);
}

export async function createDevProject(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: {
    name: string;
    repositoryKey: string;
    defaultBaseRef?: string;
    checkCommands?: ProjectCheckCommand[];
  },
): Promise<DevProject> {
  await assertSpaceWorkspaceAccess(deps.prisma, actor);
  const repo = await resolveAuthorizedRepository(deps.config.authorizedRoots, input.repositoryKey);
  const baseRef = input.defaultBaseRef?.trim() || repo.defaultBaseRef;
  const baseCommit = await resolveBaseCommit(repo.canonicalPath, baseRef);
  const authorizedChecks = await detectAuthorizedChecksAtCommit(repo.canonicalPath, baseCommit);
  const checkCommands = resolveAuthorizedProjectChecks(authorizedChecks, input.checkCommands);

  let created: Awaited<ReturnType<typeof deps.prisma.devProject.create>>;
  try {
    created = await deps.prisma.devProject.create({
      data: {
        spaceId: actor.spaceId,
        createdByUserId: actor.userId,
        name: input.name.trim(),
        repositoryKey: repo.repositoryKey,
        repositoryPath: repo.canonicalPath,
        defaultBaseRef: baseRef,
        defaultBaseCommit: baseCommit,
        checkCommands,
        preferences: [],
      },
    });
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const existing = await deps.prisma.devProject.findUnique({
      where: {
        spaceId_repositoryKey: { spaceId: actor.spaceId, repositoryKey: repo.repositoryKey },
      },
    });
    if (!existing) throw error;
    if (existing.archivedAt !== null) {
      if (existing.createdByUserId !== actor.userId) await requireSpaceOwner(deps.prisma, actor);
      created = await deps.prisma.devProject.update({
        where: { id: existing.id },
        data: {
          repositoryPath: repo.canonicalPath,
          archivedAt: null,
        },
      });
    } else {
      created = existing;
    }
  }
  await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
  return mapProject(created);
}

export async function updateDevProject(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: {
    projectId: string;
    name?: string;
    defaultBaseRef?: string;
    checkCommands?: ProjectCheckCommand[];
    requiredSkill?: string | null;
  },
): Promise<DevProject> {
  await assertSpaceWorkspaceAccess(deps.prisma, actor);
  const existing = await deps.prisma.devProject.findFirst({
    where: { id: input.projectId, spaceId: actor.spaceId },
  });
  if (!existing) throw new IsolationError();
  if (existing.createdByUserId !== actor.userId) await requireSpaceOwner(deps.prisma, actor);
  const repo = await resolveProjectRepository(deps.config.authorizedRoots, existing);
  const requestedBaseRef = input.defaultBaseRef?.trim();
  const baseRefChanged = Boolean(requestedBaseRef && requestedBaseRef !== existing.defaultBaseRef);
  const nextBaseRef = baseRefChanged ? requestedBaseRef! : existing.defaultBaseRef;
  const nextBaseCommit = baseRefChanged
    ? await resolveBaseCommit(repo.canonicalPath, nextBaseRef)
    : existing.defaultBaseCommit;
  let nextChecks: ProjectCheckCommand[] | undefined;
  if (input.checkCommands) {
    const authorizedChecks = await detectAuthorizedChecksAtCommit(
      repo.canonicalPath,
      nextBaseCommit,
      nextBaseCommit === existing.defaultBaseCommit
        ? parseProjectCheckCommands(existing.id, existing.checkCommands)
        : [],
    );
    nextChecks = resolveAuthorizedProjectChecks(authorizedChecks, input.checkCommands);
  }
  const requiredSkill =
    input.requiredSkill && (await readableSkillName(deps, actor, input.requiredSkill));
  const updated = await deps.prisma.devProject.update({
    where: { id: existing.id },
    data: {
      ...(input.name ? { name: input.name.trim() } : {}),
      ...(baseRefChanged ? { defaultBaseRef: nextBaseRef, defaultBaseCommit: nextBaseCommit } : {}),
      ...(nextChecks ? { checkCommands: nextChecks } : {}),
      ...(requiredSkill !== undefined ? { requiredSkill } : {}),
    },
  });
  await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
  return mapProject(updated);
}

export async function moveDevProjectBase(
  deps: Pick<DevWorkspaceDeps, "prisma" | "events"> & {
    config: Pick<DevWorkspaceConfig, "authorizedRoots">;
  },
  project: {
    id: string;
    spaceId: string;
    repositoryKey: string;
    repositoryPath: string;
    defaultBaseRef: string;
    defaultBaseCommit: string;
    checkCommands: Prisma.JsonValue;
  },
): Promise<{ from: string; to: string; refusedChecks: string[] }> {
  const { defaultBaseRef: ref, defaultBaseCommit: from } = project;
  const { canonicalPath } = await resolveProjectRepository(deps.config.authorizedRoots, project);
  const commitInClone = (wanted: string) =>
    resolveBaseCommit(canonicalPath, wanted).catch((cause: unknown) => {
      throw new ClientError(
        "CONFLICT",
        `Git finds no commit for "${wanted}" in ${canonicalPath}. Fetch it there, then run this again.`,
        undefined,
        { cause },
      );
    });
  await commitInClone(from);
  const to = await commitInClone(ref);
  const savedChecks = parseProjectCheckCommands(project.id, project.checkCommands);
  const authorizedChecks = await detectAuthorizedChecksAtCommit(canonicalPath, to, savedChecks);
  const refusedChecks = savedChecks
    .filter((saved) => !authorizedChecks.some((allowed) => checkCommandsEqual(allowed, saved)))
    .map((check) => check.name);
  if (to === from) return { from, to, refusedChecks };
  if (!(await isCommitAncestor(canonicalPath, from, to))) {
    throw new ClientError(
      "CONFLICT",
      `"${ref}" in ${canonicalPath} is at ${to}, which does not descend from the current base ${from}. Move "${ref}" to a commit that does, or fetch the full history if the clone is shallow, then run this again.`,
    );
  }
  const moved = await deps.prisma.devProject.updateMany({
    where: { id: project.id, defaultBaseRef: ref, defaultBaseCommit: from },
    data: { defaultBaseCommit: to },
  });
  if (moved.count === 0) {
    throw new ClientError(
      "CONFLICT",
      "The project's base changed while this ran. Run it again to use the new one.",
    );
  }
  await deps.events?.publishSpaceChange?.(project.spaceId, "projects");
  return { from, to, refusedChecks };
}

async function readableSkillName(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  name: string,
): Promise<string> {
  const skill = await skillReadFromTool(deps.prisma, actor, { name });
  if (typeof skill.name !== "string")
    throw new ClientError("BAD_REQUEST", `You have no skill "${name}" in this space.`);
  return skill.name;
}

export async function promoteProjectPreference(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: { projectId: string; label: string; value: string; sourceTaskId?: string },
): Promise<DevProject> {
  await assertSpaceWorkspaceAccess(deps.prisma, actor);
  const existing = await deps.prisma.devProject.findFirst({
    where: { id: input.projectId, spaceId: actor.spaceId, archivedAt: null },
  });
  if (!existing) throw new IsolationError();
  if (existing.createdByUserId !== actor.userId) await requireSpaceOwner(deps.prisma, actor);
  await resolveProjectRepository(deps.config.authorizedRoots, existing);
  if (input.sourceTaskId) {
    const task = await assertAuthorizedDevTask(deps, actor, input.sourceTaskId, {
      authorizedRoots: deps.config.authorizedRoots,
    });
    if (task.projectId !== existing.id) throw new IsolationError();
  }
  const current = parseProjectPreferences(existing.id, existing.preferences);
  const normalizedLabel = input.label.trim();
  const nextPreference: ProjectPreference = {
    id: `pref_${randomUUID().slice(0, 12)}`,
    label: normalizedLabel,
    value: input.value.trim(),
    ...(input.sourceTaskId ? { sourceTaskId: input.sourceTaskId } : {}),
    promotedByUserId: actor.userId,
    promotedAt: new Date().toISOString(),
  };
  const updatedPreferences = [
    ...current.filter((item) => item.label.toLowerCase() !== normalizedLabel.toLowerCase()),
    nextPreference,
  ];
  const updated = await deps.prisma.devProject.update({
    where: { id: existing.id },
    data: { preferences: updatedPreferences },
  });
  await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
  return mapProject(updated);
}

export async function removeProjectPreference(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: { projectId: string; preferenceId: string },
): Promise<DevProject> {
  await assertSpaceWorkspaceAccess(deps.prisma, actor);
  const existing = await deps.prisma.devProject.findFirst({
    where: { id: input.projectId, spaceId: actor.spaceId },
  });
  if (!existing) throw new IsolationError();
  if (existing.createdByUserId !== actor.userId) await requireSpaceOwner(deps.prisma, actor);
  const current = parseProjectPreferences(existing.id, existing.preferences);
  const updated = await deps.prisma.devProject.update({
    where: { id: existing.id },
    data: { preferences: current.filter((item) => item.id !== input.preferenceId) },
  });
  await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
  return mapProject(updated);
}

export async function archiveDevProject(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  projectId: string,
  archived = true,
): Promise<DevProject> {
  await assertSpaceWorkspaceAccess(deps.prisma, actor);
  const existing = await deps.prisma.devProject.findFirst({
    where: { id: projectId, spaceId: actor.spaceId },
  });
  if (!existing) throw new IsolationError();
  if (existing.createdByUserId !== actor.userId) await requireSpaceOwner(deps.prisma, actor);
  const updated = await deps.prisma.devProject.update({
    where: { id: existing.id },
    data: { archivedAt: archived ? new Date() : null },
  });
  if (archived) {
    await deps.prisma.devPlanGrant.updateMany({
      where: { task: { projectId: existing.id }, status: { in: ["granted", "consumed"] } },
      data: {
        status: "invalidated",
        invalidatedAt: new Date(),
        invalidationReason: "Project archived.",
      },
    });
  }
  await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
  return mapProject(updated);
}
