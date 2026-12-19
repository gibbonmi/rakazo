import type { DevCandidateFile } from "@rakazo/contracts";
import { Button, Collapsible, CollapsibleContent, CollapsibleTrigger } from "@rakazo/ui-web";
import { ChevronRight, FileText } from "lucide-react";
import { DiffLines } from "./DiffLines";
import { LineCounts } from "./LineCounts";

export function EditRow({ file }: { file: DevCandidateFile }) {
  return (
    <Collapsible>
      <CollapsibleTrigger
        render={
          <Button type="button" variant="ghost" size="sm" className="group w-full justify-start" />
        }
      >
        <FileText aria-hidden />
        <code className="min-w-0 truncate font-mono">{file.path}</code>
        <LineCounts additions={file.additions} deletions={file.deletions} />
        <ChevronRight
          aria-hidden
          className="ms-auto transition-transform duration-150 group-data-panel-open:rotate-90"
        />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="mt-1 max-h-72 overflow-auto rounded-lg border border-border">
          <DiffLines file={file} />
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
