import { useLingui } from "@lingui/react/macro";
import { thinkingLevelLabel } from "@rakazo/i18n/thinking-level";
import { Field, FieldLabel, OptionSelect } from "@rakazo/ui-web";
import { FolderGit2, GitBranch } from "lucide-react";
import type { Ref } from "react";
import { useId } from "react";
import { Notice } from "../../../components/Notice";
import type { RailRepository } from "../rail/rail-model";
import type { useStartTask } from "../screen/use-start-task";
import { TaskComposer } from "../task/TaskComposer";

/** The message box for a new change, naming the repository and branch it will act on. */
export function FirstRun({
  repository,
  start,
  inputRef,
}: {
  repository: RailRepository;
  start: ReturnType<typeof useStartTask>;
  inputRef: Ref<HTMLTextAreaElement>;
}) {
  const { t } = useLingui();
  const { name } = repository;
  return (
    <div className="m-auto w-full max-w-2xl space-y-3 p-4">
      {start.botsError ? <Notice tone="error">{start.botsError}</Notice> : null}
      {start.noBot ? (
        <Notice tone="warning">{t`Create a bot in Chats first to assign it to a task.`}</Notice>
      ) : null}
      <TaskComposer
        inputRef={inputRef}
        value={start.draft(repository)}
        onChange={(text) => start.setDraft(repository, text)}
        onSend={(text) => start.send(repository, text)}
        placeholder={t`What should change in ${name}?`}
        pending={start.pending}
        disabled={!start.botId}
        chips={
          <div className="flex items-center gap-3 px-1 font-mono text-body-sm">
            <span className="flex min-w-0 items-center gap-1.5">
              <FolderGit2 aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span className="truncate">{repository.name}</span>
            </span>
            <span className="flex min-w-0 items-center gap-1 text-muted-foreground">
              <GitBranch aria-hidden className="size-3.5 shrink-0" />
              <span className="truncate">{repository.branch}</span>
            </span>
          </div>
        }
        footer={<Choices start={start} />}
      />
    </div>
  );
}

/** Bot and model, each shown only when there is something to choose between. */
function Choices({ start }: { start: ReturnType<typeof useStartTask> }) {
  const { t } = useLingui();
  const { botModelLabel, defaultThinkingLevel } = start;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-1 empty:hidden">
      {start.bots.length > 1 ? (
        <Choice
          label={t`Bot`}
          value={start.botId}
          options={start.bots.map((bot) => ({ value: bot.id, label: bot.name }))}
          onChange={start.setBotId}
        />
      ) : null}
      {start.modelOptions.length > 0 ? (
        <Choice
          label={t`Model`}
          value={start.modelKey}
          options={[
            {
              value: "",
              label: botModelLabel ? t`Bot default (${botModelLabel})` : t`Bot default`,
            },
            ...start.modelOptions.map((option) => ({ value: option.key, label: option.label })),
          ]}
          onChange={start.setModelKey}
        />
      ) : null}
      {defaultThinkingLevel && start.thinkingLevels.length > 0 ? (
        <Choice
          label={t`Thinking`}
          value={start.thinkingLevel}
          options={[
            { value: "", label: t`Default (${thinkingLevelLabel(defaultThinkingLevel)})` },
            ...start.thinkingLevels.map((level) => ({
              value: level,
              label: thinkingLevelLabel(level),
            })),
          ]}
          onChange={start.setThinkingLevel}
        />
      ) : null}
    </div>
  );
}

function Choice({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string | null;
  options: readonly { value: string; label: string }[];
  onChange: (value: string) => void;
}) {
  const id = useId();
  return (
    <Field orientation="horizontal" className="w-auto gap-1.5">
      <FieldLabel htmlFor={id} className="text-caption text-muted-foreground">
        {label}
      </FieldLabel>
      <OptionSelect
        id={id}
        size="sm"
        className="w-auto max-w-56"
        value={value}
        options={options}
        onValueChange={onChange}
      />
    </Field>
  );
}
