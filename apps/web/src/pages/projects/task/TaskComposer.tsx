import { useLingui } from "@lingui/react/macro";
import { FieldError, Spinner, Textarea } from "@rakazo/ui-web";
import { ArrowUp, Square } from "lucide-react";
import type { ReactNode, Ref } from "react";
import { useId } from "react";
import { IconAction } from "../IconAction";

export function TaskComposer({
  value,
  onChange,
  onSend,
  label,
  placeholder,
  pending,
  disabled,
  chips,
  footer,
  error,
  inputRef,
  stop,
}: {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  label: string;
  placeholder: string;
  pending: boolean;
  disabled: boolean;
  chips: ReactNode;
  footer: ReactNode;
  error: string | null;
  inputRef: Ref<HTMLTextAreaElement>;
  /** Present while the agent has the turn: Stop takes Send's place until there are words to send. */
  stop?: { run: () => void; pending: boolean };
}) {
  const { t } = useLingui();
  const errorId = useId();
  const sendable = Boolean(value.trim()) && !pending && !disabled;
  const send = () => {
    if (sendable) onSend();
  };
  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
    >
      {chips}
      <div className="flex items-end gap-2">
        <Textarea
          ref={inputRef}
          aria-label={label}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          placeholder={placeholder}
          rows={2}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              send();
            }
          }}
          className="max-h-64 min-w-0 flex-1 resize-none overflow-y-auto"
        />
        {pending ? (
          <Spinner className="m-2" />
        ) : stop && !value.trim() ? null : (
          <IconAction
            icon={ArrowUp}
            name={t`Send message`}
            type="submit"
            variant="default"
            disabled={!sendable}
          />
        )}
        {stop ? (
          <IconAction
            icon={Square}
            name={t`Stop`}
            variant="secondary"
            disabled={stop.pending}
            onClick={stop.run}
          />
        ) : null}
      </div>
      {error ? (
        <FieldError id={errorId} className="px-1 text-body-sm">
          {error}
        </FieldError>
      ) : null}
      {footer}
    </form>
  );
}
