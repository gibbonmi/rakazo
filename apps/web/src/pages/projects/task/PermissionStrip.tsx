import { Trans, useLingui } from "@lingui/react/macro";
import { Lock, Pencil, Play } from "lucide-react";
import { Chip } from "./Chip";
import type { Permission } from "./task-view";

export function PermissionStrip({ permission }: { permission: Permission }) {
  const { t } = useLingui();
  const { paths, commands } = permission;
  const [firstPath, ...restPaths] = paths;
  const [firstCommand, ...restCommands] = commands;
  return (
    <section
      aria-label={t`Agent permissions`}
      className="flex min-w-0 flex-wrap items-center justify-end gap-x-3 gap-y-1.5 text-muted-foreground"
    >
      {paths.length === 0 && commands.length === 0 ? (
        <span className="flex items-center gap-1.5 text-caption">
          <Lock aria-hidden className="size-3.5" />
          <Trans>Read only</Trans>
        </span>
      ) : null}
      {firstPath !== undefined ? (
        <span className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
          <span className="flex min-w-0 max-w-full items-center gap-1.5">
            <Pencil role="img" aria-label={t`May edit`} className="size-3.5 shrink-0" />
            <Chip>{firstPath}</Chip>
          </span>
          {restPaths.map((path) => (
            <Chip key={path}>{path}</Chip>
          ))}
        </span>
      ) : null}
      {firstCommand !== undefined ? (
        <span className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
          <span className="flex min-w-0 max-w-full items-center gap-1.5">
            <Play role="img" aria-label={t`May run`} className="size-3.5 shrink-0" />
            <Chip>{firstCommand.command}</Chip>
          </span>
          {restCommands.map(({ name, command }) => (
            <Chip key={name}>{command}</Chip>
          ))}
        </span>
      ) : null}
    </section>
  );
}
