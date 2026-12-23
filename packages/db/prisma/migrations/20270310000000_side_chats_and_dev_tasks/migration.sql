ALTER TABLE "threads"
  DROP CONSTRAINT "threads_owner_chk",
  DROP CONSTRAINT "threads_member_pair_chk",
  ADD CONSTRAINT "threads_owner_chk" CHECK (
    num_nonnulls("botId", "groupId", "externalConversationId", "helperBotId", "memberBotId", "devTaskBotId", "sideChatOfMessageId") = 1
  ) NOT VALID,
  ADD CONSTRAINT "threads_member_pair_chk" CHECK (
    ("memberUserId" IS NOT NULL) = ("memberBotId" IS NOT NULL OR "devTaskBotId" IS NOT NULL OR "sideChatOfMessageId" IS NOT NULL)
    OR "helperBotId" IS NOT NULL
  ) NOT VALID;
