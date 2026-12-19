import { useLingui } from "@lingui/react/macro";
import { Spinner, Textarea } from "@rakazo/ui-web";
import { ArrowUp } from "lucide-react";
import type { ReactNode, Ref } from "react";
import { IconAction } from "../IconAction";

/** The message box: what it will act on above the text, and what can be changed below it. */
export function TaskComposer({
  value,
  onChange,
  onSend,
  placeholder,
  pending = false,
  disabled = false,
  chips,
  footer,
  inputRef,
}: {
  value: string;
  onChange: (value: string) => void;
  onSend: (text: string) => void;
  /** Also the box's accessible name. */
  placeholder: string;
  /** A send is on its way. */
  pending?: boolean;
  /** Nothing can be sent yet, though the person may already write. */
  disabled?: boolean;
  chips?: ReactNode;
  footer?: ReactNode;
  inputRef?: Ref<HTMLTextAreaElement>;
}) {
  const { t } = useLingui();
  const text = value.trim();
  const sendable = Boolean(text) && !pending && !disabled;
  const send = () => {
    if (sendable) onSend(text);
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
          aria-label={placeholder}
          placeholder={placeholder}
          autoFocus
          rows={2}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              send();
            }
          }}
          className="min-w-0 flex-1 resize-none"
        />
        {pending ? (
          <Spinner className="m-2" />
        ) : (
          <IconAction
            icon={ArrowUp}
            name={t`Send message`}
            type="submit"
            variant="default"
            disabled={!sendable}
          />
        )}
      </div>
      {footer}
    </form>
  );
}
