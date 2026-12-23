import type { MessageBlock, ThreadMessage } from "@rakazo/contracts";
import { BOT_COLOR_LIST } from "@rakazo/contracts";
import { instructionUpdateDiff } from "@rakazo/core";
import type { GroupAvatarMember } from "@rakazo/ui-web";
import { emailDraftAsk, postDraftAsk } from "./draft-fixtures";
import { hotelCards, productCards, restockChat } from "./product-fixtures";
import { BOT } from "./thread-fixture";
import { toolApproval } from "./tool-approval";

const SCOUT = { botId: "bot-2", name: "Scout", color: botColor("green") };
const LEDGER = { botId: "bot-3", name: "Ledger", color: botColor("red") };
const INSTRUCTIONS_BEFORE = [
  "Reply in English.",
  "Sign off as the team, never by name.",
  "Draft replies; ask before sending.",
  "Flag invoices over 500.",
  "Summarize long threads in bullets.",
  "Skip newsletters.",
  "Archive receipts after filing them.",
  "Never share calendar details.",
].join("\n");
const INSTRUCTIONS_AFTER = INSTRUCTIONS_BEFORE.replace(
  "Summarize long threads in bullets.",
  "Keep summaries to one paragraph.",
);

function botColor(id: string) {
  return BOT_COLOR_LIST.find((color) => color.id === id)!.hex;
}

let seq = 0;
function message(
  role: ThreadMessage["role"],
  blocks: MessageBlock[],
  extra: Partial<ThreadMessage> = {},
): ThreadMessage {
  seq += 1;
  return {
    id: `message-${seq}`,
    threadId: "thread-1",
    seq,
    role,
    blocks,
    ...(role === "bot" ? { botId: BOT.botId } : {}),
    createdAt: new Date(Date.UTC(2026, 9, 26, 9, seq)).toISOString(),
    ...extra,
  };
}
const user = (text: string, extra?: Partial<ThreadMessage>) =>
  message("user", [{ kind: "text", text }], extra);
const bot = (blocks: MessageBlock[], extra?: Partial<ThreadMessage>) =>
  message("bot", blocks, extra);
const say = (text: string, extra?: Partial<ThreadMessage>) => bot([{ kind: "text", text }], extra);

type ChatScenario = {
  id: string;
  label: string;
  messages: ThreadMessage[];
  running?: boolean;
  bots?: GroupAvatarMember[];
  inactiveAsks?: string[];
};

const greeting = user("Can you get the Q3 report ready for Monday?");
const reply = say(
  "Sure. Here's the plan:\n\n1. Pull revenue and churn from the **finance sheet**\n2. Draft the summary\n3. Send it to you for review\n\nI'll use the [Q3 template](https://example.test/template) and `report.md` as the starting point.",
);
const conversation: ChatScenario = {
  id: "conversation",
  label: "Conversation",
  messages: [
    greeting,
    reply,
    user("Keep the summary short.", {
      replyToMessageId: reply.id,
      replyQuote: "Draft the summary",
      replyPreview: { role: "bot", botId: BOT.botId, text: "Draft the summary" },
    }),
    say("Got it, one paragraph."),
    bot([
      {
        kind: "card",
        lines: [
          { k: "Report", v: "Q3 summary" },
          { k: "Due", v: "Monday 9:00" },
          { k: "Reviewer", v: "You" },
        ],
      },
    ]),
    bot([{ kind: "meta", text: "Reminder set for Monday 8:30" }]),
    say(
      "| Metric | Q2 | Q3 |\n| --- | ---: | ---: |\n| Revenue | 1.2M | 1.4M |\n| Churn | 3.1% | 2.7% |\n\n```ts\nconst growth = (q3 - q2) / q2;\n```",
    ),
  ],
};

const options = bot([
  {
    kind: "ask",
    text: "Hi there! I'm Chief. What do you want me to help with?",
    status: "pending",
    actions: [
      { id: "lead", label: "Lead and coordinate my team's work" },
      { id: "research", label: "Research and summarize information" },
      { id: "plan", label: "Plan and track projects" },
      { id: "other", label: "Something else (I'll type it)" },
    ],
  },
]);
const stale = bot([
  {
    kind: "ask",
    text: "Which calendar should I use?",
    status: "pending",
    actions: [
      { id: "work", label: "Work" },
      { id: "personal", label: "Personal" },
    ],
  },
]);
const questions: ChatScenario = {
  id: "questions",
  label: "Questions",
  inactiveAsks: [stale.id],
  messages: [
    options,
    bot([
      {
        kind: "ask",
        text: "Which city should I use?",
        status: "answered",
        answer: "seoul",
        actions: [
          { id: "berlin", label: "Berlin" },
          { id: "seoul", label: "Seoul" },
        ],
      },
    ]),
    bot([
      {
        kind: "ask",
        text: "Where should we meet?",
        status: "answered",
        answer: "Paris",
        actions: [
          { id: "berlin", label: "Berlin" },
          { id: "seoul", label: "Seoul" },
        ],
      },
    ]),
    user("Paris"),
    stale,
    bot([
      {
        kind: "ask",
        text: "Here's the reply I drafted. Send it?",
        detail: "Thanks Sam, Tuesday at 2 pm works for me.",
        detailFormat: "text",
        status: "pending",
      },
    ]),
    bot([
      {
        kind: "ask",
        text: "Acme Deals (deals@example.test): “Spring sale”, today 10:01 AM. What should happen?",
        detail:
          "**Sender verified:** SPF, DKIM and DMARC pass.\n\nNothing happens unless you pick an option.\n- **Delete:** moves this newsletter to Deleted Items\n- **Approve:** adds deals@example.test to your approved list",
        detailFormat: "text",
        detailMarkdown: true,
        status: "pending",
        actions: [
          { id: "choice-1", label: "Delete" },
          { id: "choice-2", label: "Approve" },
        ],
      },
    ]),
    bot([
      {
        kind: "choice",
        question: "What do you want me on first?",
        options: [
          { id: "inbox", letter: "A", label: "Inbox & email" },
          { id: "calendar", letter: "B", label: "Calendar" },
          { id: "research", letter: "C", label: "Research" },
        ],
      },
    ]),
    bot([
      {
        kind: "choice",
        question: "How often should I check in?",
        options: [
          { id: "daily", letter: "A", label: "Daily" },
          { id: "weekly", letter: "B", label: "Weekly" },
        ],
        answerId: "weekly",
      },
    ]),
  ],
};

const approvalActions = [
  { id: "allow", label: "Allow once" },
  { id: "always", label: "Always allow this tool" },
  { id: "deny", label: "Deny" },
];
const batchedAppAction: ChatScenario = {
  id: "batched-app-action",
  label: "Batched app action",
  messages: [
    bot([
      {
        kind: "ask",
        approvalEffectId: "batch-effect",
        text: "Allow Googledrive create file, Gmail send email?",
        detail:
          "Googledrive create file\nFile name: Workshop notes.txt\n\nGmail send email\nTo email: sam@example.test\n\nGoogledrive create file\nText content: The workshop starts at ten on Friday. We will review the sample designs and choose two to prototype. Please bring a sketch and one question for the group. After the session, we will collect feedback and share the next steps.",
        status: "pending",
        actions: approvalActions,
      },
    ]),
  ],
};
const postDraft: ChatScenario = {
  id: "post-draft",
  label: "Post draft",
  messages: [bot([postDraftAsk], { runId: "post-run" })],
};
const approvals: ChatScenario = {
  id: "approvals",
  label: "Approvals",
  messages: [
    bot([emailDraftAsk], { runId: "draft-run" }),
    bot([
      {
        kind: "tool_question",
        question: {
          source: "Tool gateway",
          message: "Run **send_email** to sam@example.test?",
          fields: [
            { name: "approve", label: "Approve this call", required: true, type: "boolean" },
            {
              name: "reason",
              label: "Reason",
              description: "Shown in the audit log",
              required: false,
              type: "text",
              maxLength: 200,
            },
            {
              name: "scope",
              label: "Scope",
              required: true,
              type: "choice",
              options: [
                { value: "once", label: "This call" },
                { value: "session", label: "This session" },
              ],
            },
          ],
        },
        status: "pending",
        expiresAt: "2026-10-26T09:10:00.000Z",
        publicKey: "gallery-key",
      },
    ]),
    bot([
      {
        kind: "tool_question",
        question: { source: "Tool gateway", message: "Delete the draft?", fields: [] },
        status: "declined",
        expiresAt: "2026-10-26T09:10:00.000Z",
        publicKey: "gallery-key",
      },
    ]),
    bot([toolApproval]),
    bot([
      {
        kind: "ask",
        approvalEffectId: "effect-1",
        text: "Send this email from your inbox?",
        detail: "To: sam@example.test\nSubject: Re: Q3 report\n\nAttached is the draft.",
        status: "pending",
        actions: approvalActions,
      },
    ]),
    bot([
      {
        kind: "ask",
        approvalEffectId: "effect-2",
        text: "Open a page on example.test?",
        site: "example.test",
        status: "pending",
        actions: approvalActions,
      },
    ]),
    bot([
      {
        kind: "ask",
        approvalEffectId: "scoped-batch",
        text: "Allow Notes rename note, Notes archive note?",
        detail:
          "Notes Personal\ntools.notes.renameNote\ntools.notes.archiveNote\nNotes rename note\nTitle: Trip notes",
        status: "pending",
        actions: [
          { id: "allow", label: "Allow once" },
          { id: "always", label: "Always allow these tools" },
          { id: "deny", label: "Deny" },
        ],
      },
    ]),
    bot([
      {
        kind: "ask",
        approvalEffectId: "effect-6",
        text: "Pay on freshcart.test?",
        detail: [
          'Button: "Place order"',
          "Bananas × 6: $3.00",
          "Oat milk 1L × 2: $8.40",
          "Delivery: $6.00",
          "Total on the page: $17.40",
          "The button label, items and total are read from the page. The bot has not checked them.",
        ].join("\n"),
        detailFormat: "text",
        receipt: {
          button: "Place order",
          items: [
            { name: "Bananas × 6", amount: "$3.00" },
            { name: "Oat milk 1L × 2", amount: "$8.40" },
            { name: "Delivery", amount: "$6.00" },
          ],
          amount: "$17.40",
          amountSource: "page",
        },
        status: "pending",
        actions: [
          { id: "allow", label: "Allow once" },
          { id: "deny", label: "Deny" },
        ],
      },
    ]),
    bot([
      {
        kind: "ask",
        approvalEffectId: "effect-3",
        text: "Create the space Marketing?",
        status: "pending",
        actions: [
          { id: "allow", label: "Create space", outcome: "created" },
          { id: "deny", label: "Cancel", outcome: "cancelled" },
        ],
      },
    ]),
    bot([
      {
        kind: "ask",
        approvalEffectId: "effect-5",
        text: "Update instructions?",
        status: "pending",
        instructionUpdate: {
          botId: BOT.botId,
          before: INSTRUCTIONS_BEFORE,
          after: INSTRUCTIONS_AFTER,
          reason: "You asked for shorter summaries.",
        },
        detail: instructionUpdateDiff(INSTRUCTIONS_BEFORE, INSTRUCTIONS_AFTER),
        detailFormat: "code",
        actions: [
          { id: "allow", label: "Apply" },
          { id: "deny", label: "Dismiss" },
        ],
      },
    ]),
    bot([
      {
        kind: "ask",
        approvalEffectId: "effect-6",
        text: "Update “Groceries”?",
        routineUpdate: {
          changes: [
            {
              field: "schedule",
              before: "Every Monday at 10:00 AM",
              after: "Every Monday at 11:00 AM",
            },
            {
              field: "prompt",
              before: "Order the usual groceries",
              after: "Order the usual groceries\nSkip cheddar when it is out of stock",
            },
          ],
        },
        status: "pending",
        actions: approvalActions,
      },
    ]),
    bot([
      {
        kind: "ask",
        text: "Instructions updated",
        status: "answered",
        answer: "allow",
        instructionUpdate: {
          botId: BOT.botId,
          before: "Reply in English.",
          after: "Reply in English. Be brief.",
          reason: "You asked for brevity.",
          undoVersionId: "version-1",
        },
      },
    ]),
    bot([
      {
        kind: "ask",
        text: "Settings updated",
        status: "answered",
        settingsUpdate: {
          botId: BOT.botId,
          before: { modelProvider: "anthropic", modelId: "claude-haiku-5.5", thinkingLevel: "low" },
          after: {
            modelProvider: "anthropic",
            modelId: "claude-sonnet-5.5",
            thinkingLevel: "high",
          },
        },
      },
    ]),
    bot([
      {
        kind: "ask",
        approvalEffectId: "effect-4",
        text: "Delete 12 archived files?",
        detail: "These files are in the Archive folder. This action cannot be undone.",
        status: "answered",
        answer: "deny",
        actions: approvalActions,
      },
    ]),
  ],
};

const secrets: ChatScenario = {
  id: "secrets",
  label: "Secrets",
  messages: [
    bot([
      {
        kind: "ask",
        text: "Enter the code sent to your phone.",
        input: "secret",
        purpose: "otp",
        status: "pending",
      },
    ]),
    bot([
      {
        kind: "ask",
        text: "Repository access token for example/project (needs permission to read issues, edit files, and open pull requests)",
        input: "secret",
        purpose: "api_key",
        credential: { name: "repo-token", origin: "", auth: { type: "command" } },
        status: "pending",
      },
    ]),
    bot([
      {
        kind: "ask",
        text: "Sign in to the vendor portal.",
        input: "secret",
        purpose: "password",
        credential: {
          name: "vendor-portal",
          origin: "https://portal.example.test",
          auth: { type: "login" },
        },
        loginFields: ["ID number", "Phone number", "PIN"],
        status: "pending",
      },
    ]),
    bot([
      {
        kind: "ask",
        text: "Enter the code sent to your phone.",
        input: "secret",
        purpose: "otp",
        status: "answered",
        answer: "",
      },
    ]),
  ],
};

const working: ChatScenario = {
  id: "working",
  label: "Working",
  running: true,
  messages: [
    user("Find time with Sam next week."),
    bot([
      {
        kind: "steps",
        steps: [
          { label: "Open calendar", count: 1 },
          { label: "Read events", count: 3 },
          { label: "Search inbox", count: 2 },
        ],
        durationMs: 8_200,
      },
    ]),
    bot([
      {
        kind: "subagent",
        agentId: "agent-1",
        name: "Researcher",
        task: "Compare three venues",
        status: "completed",
        result: "The Loft is cheapest and free on Tuesday.",
      },
    ]),
    bot([
      {
        kind: "subagent",
        agentId: "agent-2",
        name: "Writer",
        task: "Draft the invite",
        status: "running",
        progress: "Writing the second paragraph",
      },
    ]),
    bot([
      {
        kind: "subagent",
        agentId: "agent-3",
        name: "Booker",
        task: "Reserve the room",
        status: "failed",
        result: "The booking site timed out.",
      },
    ]),
    bot([
      {
        kind: "cloud_agent",
        agentId: "cloud-1",
        title: "Fix flaky calendar test",
        status: "running",
        url: "https://example.test/agents/cloud-1",
        branch: "fix/calendar-test",
      },
    ]),
    bot([
      {
        kind: "cloud_agent",
        agentId: "cloud-2",
        title: "Add CSV export",
        status: "finished",
        url: "https://example.test/agents/cloud-2",
        prUrl: "https://example.test/pull/42",
      },
    ]),
    bot(
      [
        {
          kind: "computer",
          state: "Needs you",
          text: "Sign in to Harbor Bookings, then hand it back.",
        },
      ],
      { runId: "run-sign-in" },
    ),
    bot([{ kind: "computer", state: "Working", text: "Filling in the booking form." }]),
    bot([
      { kind: "computer", state: "Done", text: "Sign in to the booking site, then hand it back." },
    ]),
    bot([{ kind: "progress", text: "Checking Sam's calendar…" }]),
  ],
};

const team: ChatScenario = {
  id: "team",
  label: "Team",
  bots: [BOT, SCOUT, LEDGER],
  messages: [
    user("Plan the offsite with the team."),
    bot([
      {
        kind: "bot_message_sent",
        toBotId: SCOUT.botId,
        toBotName: SCOUT.name,
        text: "Find three venues near the office.",
        intent: "request",
      },
    ]),
    message("user", [
      {
        kind: "bot_message_received",
        fromBotId: SCOUT.botId,
        fromBotName: SCOUT.name,
        text: "The Loft, Harbor Hall and Pine Room are free.",
        intent: "result",
      },
    ]),
    bot([
      {
        kind: "handoff",
        fromBotId: BOT.botId,
        toBotId: LEDGER.botId,
        text: "## Budget check\nCan you confirm the **offsite budget**?\n\n1. Review `venues.csv`.\n2. Share the three best options.",
      },
    ]),
    say("The Loft fits the budget.", { botId: LEDGER.botId }),
    bot([
      {
        kind: "channel_message",
        provider: "telegram",
        channelId: "channel-1",
        fromAddress: "@sam",
        fromLabel: "Sam",
        text: "Tuesday works for me",
      },
    ]),
    bot([{ kind: "child_bot", botId: SCOUT.botId, name: SCOUT.name, status: "created" }]),
    bot([{ kind: "child_bot", botId: LEDGER.botId, name: LEDGER.name, status: "archived" }]),
  ],
};

const routine = (
  change: "created" | "updated" | "enabled" | "disabled" | "deleted",
  name: string,
) => message("system", [{ kind: "routine_event", change, name }]);
const routines: ChatScenario = {
  id: "routines",
  label: "Routine changes",
  messages: [
    user("Remind me to stretch every morning."),
    routine("created", "Morning stretch"),
    say("Done. I'll remind you at 8:00 every day."),
    routine("updated", "Morning stretch"),
    routine("updated", "Morning stretch"),
    routine("disabled", "Morning stretch"),
    routine("enabled", "Morning stretch"),
    say("Back on."),
    routine("deleted", "Morning stretch"),
  ],
};

const feedback: ChatScenario = {
  id: "feedback",
  label: "Feedback receipt",
  messages: [
    user("Send a bug report about the blank preview."),
    bot([
      {
        kind: "feedback_receipt",
        reportId: "example-report-1",
        reportKind: "bug",
        description: "The preview stayed blank after I opened a file.",
      },
    ]),
  ],
};

const rich: ChatScenario = {
  id: "rich",
  label: "Rich content",
  messages: [
    message("user", [
      { kind: "image", artifactId: "image-1", mimeType: "image/svg+xml", name: "whiteboard.svg" },
    ]),
    bot([
      {
        kind: "file",
        artifactId: "file-1",
        mimeType: "application/pdf",
        name: "q3-report.pdf",
        size: 184_320,
      },
    ]),
    bot([
      {
        kind: "chart",
        name: "Revenue by month",
        spec: { marks: [{ type: "barY", options: { x: "month", y: "revenue" } }] },
        data: [
          { month: "Jul", revenue: 410 },
          { month: "Aug", revenue: 465 },
          { month: "Sep", revenue: 520 },
        ],
      },
    ]),
    bot([productCards]),
    bot([hotelCards]),
    bot([
      {
        kind: "app_connect",
        provider: "notion",
        name: "Notion",
        description: "Read and update your pages",
        logo: null,
        status: "pending",
      },
    ]),
    bot([
      {
        kind: "app_connect",
        provider: "linear",
        name: "Linear",
        description: "Track issues",
        logo: null,
        status: "connected",
      },
    ]),
    bot([
      {
        kind: "mcp_approval",
        name: "Weather",
        serverId: "server-1",
        transport: "streamable_http",
        endpoint: "https://weather.example.test/mcp",
        needsOAuth: false,
        status: "pending",
      },
    ]),
    bot([
      {
        kind: "skill_draft",
        skillId: "skill-1",
        name: "Weekly report",
        goal: "Send a summary of the week every Friday",
        playbook: {
          whenToUse: "Fridays at 4 pm",
          inputs: ["Calendar", "Inbox"],
          steps: ["Collect the week's meetings", "Summarize decisions", "Email the summary"],
          howToCheck: "Every meeting is covered",
          whatToReturn: "A short email",
          approvalBoundaries: "Ask before sending",
          failureHandling: "Tell me what was missing",
        },
        status: "draft",
      },
    ]),
  ],
};

const calls: ChatScenario = {
  id: "calls",
  label: "Calls",
  messages: [
    bot(
      [
        {
          kind: "voice_call",
          callId: "call-paginated",
          title: "Deploy check",
          farewell: "Bye",
          durationSeconds: 125,
        },
      ],
      { callId: "call-paginated", runId: "run-paginated" },
    ),
    say("Here is the deployment checklist.", { runId: "run-paginated" }),
    bot(
      [
        {
          kind: "call_request",
          callId: "call-1",
          reason: "The venue needs an answer today",
          opening: "Hi, quick question about the venue.",
          status: "ringing",
          expiresAt: "2099-01-01T00:00:00.000Z",
        },
      ],
      { callId: "call-1" },
    ),
    bot(
      [
        {
          kind: "call_request",
          callId: "call-2",
          reason: "Confirm the budget",
          opening: "Hi, about the budget.",
          status: "missed",
          expiresAt: "2026-10-26T09:30:00.000Z",
        },
      ],
      { callId: "call-2" },
    ),
    user("Can we go over the offsite?", { callId: "call-3", runId: "run-3" }),
    say("Sure. The Loft is booked for Tuesday.", { callId: "call-3", runId: "run-3" }),
    bot(
      [
        {
          kind: "voice_call",
          callId: "call-3",
          title: "Offsite planning",
          farewell: "Talk soon.",
          durationSeconds: 184,
        },
      ],
      { callId: "call-3" },
    ),
  ],
};

const textStyles: ChatScenario = {
  id: "text-styles",
  label: "Text styles",
  messages: [
    user("Show me the text styles you can use."),
    say(
      [
        "# Heading 1",
        "## Heading 2",
        "### Heading 3",
        "A plain paragraph that runs long enough to wrap, so line height and measure show the way a real answer reads.",
        "**Bold**, *italic*, ***bold italic***, ~~strikethrough~~, `inline code` and a [link](https://example.test).",
        String.raw`The area of a circle with radius $r$ is $A = \pi r^2$. Its circumference is:`,
        String.raw`\[C = 2\pi r\]`,
        "> A blockquote that also runs long enough to wrap onto a second line.",
        "- A bullet\n- Another bullet\n  - A nested bullet",
        "1. **A bold lead-in:** then the rest of the item, long enough to wrap.\n2. A second item",
        "| Plan | Price |\n| --- | --- |\n| Free | $0 |\n| Pro | $20 |",
        '```\nconst greeting = "hello";\n```',
        "---",
        "A closing paragraph after a rule.",
      ].join("\n\n"),
    ),
  ],
};

const restock: ChatScenario = { id: "restock", label: "Restock", messages: restockChat(user, bot) };
export const chatScenarios: ChatScenario[] = [
  conversation,
  textStyles,
  questions,
  approvals,
  postDraft,
  batchedAppAction,
  secrets,
  working,
  team,
  routines,
  feedback,
  rich,
  calls,
  restock,
];
