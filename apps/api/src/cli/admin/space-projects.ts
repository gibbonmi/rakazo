import { moveDevProjectBase, workspaceRootsForSpace } from "@rakazo/adapters";
import { createThreadEvents } from "@rakazo/db";
import type { AdminCommand, AdminContext, AdminResult } from "./admin-command.js";
import { AdminCommandError } from "./admin-command.js";

export const spaceProjectsCommand: AdminCommand = {
  path: ["space", "projects"],
  usage: "<spaceId> enable|disable|status | <spaceId> move-base [<projectId>]",
  flags: [],
  parse([spaceId, action, projectId, ...extra]) {
    if (!spaceId || extra.length) return null;
    if (action === "move-base") return (context) => moveBase(context, spaceId, projectId);
    if (projectId || !["enable", "disable", "status"].includes(action ?? "")) return null;
    return async ({ prisma, realtime }) => {
      const space = await prisma.space.findUnique({
        where: { id: spaceId },
        select: { name: true },
      });
      if (!space) throw new AdminCommandError("No Space has that id");
      const enabled = await prisma.$transaction(async (tx) => {
        if (action === "status") {
          const policy = await tx.spacePolicy.findUnique({
            where: { spaceId },
            select: { allowDevWorkspaces: true },
          });
          return policy?.allowDevWorkspaces === true;
        }
        const allowDevWorkspaces = action === "enable";
        await tx.spacePolicy.upsert({
          where: { spaceId },
          create: { spaceId, allowDevWorkspaces },
          update: { allowDevWorkspaces },
        });
        if (!allowDevWorkspaces) {
          await tx.devPlanGrant.updateMany({
            where: { spaceId, status: { in: ["granted", "consumed"] } },
            data: {
              status: "invalidated",
              invalidatedAt: new Date(),
              invalidationReason: "Projects disabled for this Space.",
            },
          });
        }
        return allowDevWorkspaces;
      });
      if (action !== "status")
        await createThreadEvents(prisma, realtime).publishSpaceChange?.(spaceId, "projects");
      return {
        text: `Projects ${enabled ? "enabled" : "disabled"} for ${space.name} (${spaceId}).`,
        json: { spaceId, enabled },
      };
    };
  },
};

async function moveBase(
  { prisma, realtime, env }: AdminContext,
  spaceId: string,
  projectId: string | undefined,
): Promise<AdminResult> {
  const space = await prisma.space.findUnique({
    where: { id: spaceId },
    select: { name: true, devProjects: { orderBy: { name: "asc" } } },
  });
  if (!space) throw new AdminCommandError("No Space has that id");
  const project = space.devProjects.find((candidate) => candidate.id === projectId);
  if (!project) {
    const choices = space.devProjects.map(({ id, name }) => `\n  ${id}  ${name}`).join("");
    throw new AdminCommandError(
      choices
        ? `Give the id of a project in ${space.name}:${choices}`
        : `${space.name} has no projects`,
    );
  }
  const { from, to, refusedChecks } = await moveDevProjectBase(
    {
      prisma,
      events: createThreadEvents(prisma, realtime),
      config: {
        authorizedRoots: workspaceRootsForSpace(
          spaceId,
          env.workspaceRoots,
          env.workspaceRootsBySpace,
        ),
      },
    },
    project,
  );
  const ref = project.defaultBaseRef;
  const base =
    from === to
      ? `Nothing to move. ${project.name} already starts new tasks from ${to}, where ${ref} is in ${project.repositoryPath}.`
      : `${project.name} now starts new tasks from ${ref} at ${to}. It was ${from}. Existing tasks keep their base.`;
  const refused = refusedChecks.length
    ? `\nNew tasks cannot run these saved checks, because ${ref} no longer defines them the same way: ${refusedChecks.join(", ")}.`
    : "";
  return {
    text: base + refused,
    json: {
      spaceId,
      projectId: project.id,
      baseRef: ref,
      from,
      to,
      changed: from !== to,
      refusedChecks,
    },
  };
}
