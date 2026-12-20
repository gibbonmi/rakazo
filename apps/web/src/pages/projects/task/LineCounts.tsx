import { Badge, cn } from "@rakazo/ui-web";

const COUNT = "h-auto border-0 p-0 font-mono text-caption font-normal";

const ON_SELECTED_ROW = "text-sidebar-accent-foreground";

export function LineCounts({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <span className="flex shrink-0 gap-1.5">
      {additions > 0 ? (
        <Badge variant="outline" className={cn(COUNT, ON_SELECTED_ROW)}>{`+${additions}`}</Badge>
      ) : null}
      {deletions > 0 ? (
        <Badge variant="outline" className={cn(COUNT, ON_SELECTED_ROW)}>{`−${deletions}`}</Badge>
      ) : null}
    </span>
  );
}
