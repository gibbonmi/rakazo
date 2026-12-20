import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { devWorkspaceRpc } from "@rakazo/contracts";
import { Button, FieldError, Textarea } from "@rakazo/ui-web";
import { MessageSquarePlus, X } from "lucide-react";
import { useEffect, useId, useState } from "react";
import {
  readComposerDraft,
  subscribeComposerDraftAccepted,
  writeComposerDraft,
} from "../../../lib/composer/composer-draft";
import { IconAction } from "../IconAction";

const COMMENT_LIMIT =
  devWorkspaceRpc.devWorkspace.feedback.submit["~orpc"].inputSchema?.shape.comment.maxLength ??
  8_000;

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
  const errorId = useId();
  const [text, setText] = useState(() => readComposerDraft(draftKey));
  useEffect(() => subscribeComposerDraftAccepted(draftKey, () => setText("")), [draftKey]);
  const over = Math.max(0, text.trim().length - COMMENT_LIMIT);

  return (
    <form
      className="space-y-1.5 border-y border-border bg-background p-2 font-sans"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
        }
      }}
      onSubmit={(event) => {
        event.preventDefault();
        if (text.trim() && over === 0) onSend(text);
      }}
    >
      <Textarea
        autoFocus
        rows={2}
        aria-label={t`Comment`}
        aria-invalid={over > 0 ? true : undefined}
        aria-describedby={over > 0 ? errorId : undefined}
        value={text}
        onChange={(event) => {
          writeComposerDraft(draftKey, event.target.value);
          setText(event.target.value);
        }}
      />
      {over > 0 ? (
        <FieldError id={errorId} role="status" className="text-caption">
          {t`${plural(over, { one: "# character over the limit", other: "# characters over the limit" })}`}
        </FieldError>
      ) : null}
      <div className="flex justify-end gap-1">
        <IconAction icon={X} name={t`Cancel`} onClick={onClose} />
        <Button
          type="submit"
          size="sm"
          variant="secondary"
          disabled={pending || !text.trim() || over > 0}
        >
          <MessageSquarePlus data-icon="inline-start" aria-hidden />
          <Trans>Comment</Trans>
        </Button>
      </div>
    </form>
  );
}
