import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Textarea } from "@rakazo/ui-web";
import { MessageSquarePlus, X } from "lucide-react";
import { useEffect, useState } from "react";
import {
  readComposerDraft,
  subscribeComposerDraftAccepted,
  writeComposerDraft,
} from "../../../lib/composer/composer-draft";
import { IconAction } from "../IconAction";

/** A comment on one line. Its words are saved as typed, so nothing but sending takes them away. */
export function CommentBox({
  draftKey,
  pending,
  onSend,
  onClose,
}: {
  draftKey: string;
  pending: boolean;
  onSend: (text: string) => void;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const [text, setText] = useState(() => readComposerDraft(draftKey));
  useEffect(() => subscribeComposerDraftAccepted(draftKey, () => setText("")), [draftKey]);

  return (
    <form
      className="space-y-1.5 border-y border-border bg-background p-2 font-sans"
      onSubmit={(event) => {
        event.preventDefault();
        if (text.trim()) onSend(text);
      }}
    >
      <Textarea
        autoFocus
        rows={2}
        aria-label={t`Comment`}
        value={text}
        onChange={(event) => {
          writeComposerDraft(draftKey, event.target.value);
          setText(event.target.value);
        }}
      />
      <div className="flex justify-end gap-1">
        <IconAction icon={X} name={t`Cancel`} onClick={onClose} />
        <Button type="submit" size="sm" variant="secondary" disabled={pending || !text.trim()}>
          <MessageSquarePlus data-icon="inline-start" aria-hidden />
          <Trans>Comment</Trans>
        </Button>
      </div>
    </form>
  );
}
