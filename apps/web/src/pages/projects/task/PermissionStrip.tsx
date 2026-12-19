import { Trans, useLingui } from "@lingui/react/macro";
import { Lock, Pencil, Play } from "lucide-react";
import { Chip } from "./Chip";
import type { Permission } from "./task-view";

/** What the agent may do without asking: a lock while it can only read, else paths and commands. */
export function PermissionStrip({ permission }: { permission: Permission }) {
  const { t } = useLingui();
  const { paths, commands } = permission;
  return (
    <section
      aria-label={t`Agent permissions`}
      className="flex min-w-0 flex-wrap items-center justify-end gap-1.5 text-muted-foreground"
    >
      {paths.length === 0 && commands.length === 0 ? (
        <span className="flex items-center gap-1.5 text-caption">
          <Lock aria-hidden className="size-3.5" />
          <Trans>Read only</Trans>
        </span>
      ) : null}
      {paths.length > 0 ? (
        <Pencil role="img" aria-label={t`May edit`} className="size-3.5 shrink-0" />
      ) : null}
      {paths.map((path) => (
        <Chip key={path}>{path}</Chip>
      ))}
      {commands.length > 0 ? (
        <Play role="img" aria-label={t`May run`} className="ms-2 size-3.5 shrink-0" />
      ) : null}
      {commands.map((command) => (
        <Chip key={command}>{command}</Chip>
      ))}
    </section>
  );
}
