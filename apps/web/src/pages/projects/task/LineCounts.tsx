import { Badge, cn } from "@rakazo/ui-web";

const COUNT = "h-auto border-0 p-0 font-mono text-caption font-normal";

/** Lines added and removed, as a diff reads them. */
export function LineCounts({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <span className="flex shrink-0 gap-1.5">
      {additions > 0 ? (
        <Badge variant="outline" className={cn(COUNT, "text-success")}>{`+${additions}`}</Badge>
      ) : null}
      {deletions > 0 ? (
        <Badge variant="outline" className={cn(COUNT, "text-destructive")}>{`−${deletions}`}</Badge>
      ) : null}
    </span>
  );
}
