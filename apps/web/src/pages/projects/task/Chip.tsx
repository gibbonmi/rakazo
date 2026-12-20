import type { ReactNode } from "react";

export function Chip({ children, mark }: { children: ReactNode; mark?: ReactNode }) {
  return (
    <span className="flex min-w-0 max-w-full items-center gap-1 rounded-md border border-border px-1.5 py-0.5">
      <code className="truncate font-mono text-caption">{children}</code>
      {mark}
    </span>
  );
}
