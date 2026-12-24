// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import type { DevProject, DevTaskDetail, ThreadSnapshot } from "@rakazo/contracts";
import { deferred, flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { Link, MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ASKING_BESIDE_PLAN,
  now,
  openSpacePolicy,
  sampleBot,
  sampleCapabilities,
  sampleCatalog,
  sampleCredentials,
  sampleProject,
  sampleSnapshot,
  sampleTaskDetail,
  sampleTaskSummary,
  summaryOf,
  TASK_PHASE_FIXTURES,
} from "../../../../e2e/fixtures/projects-fixtures";
import {
  clearComposerDrafts,
  composerBlocksRequiredReload,
  composerHoldsUnsavedWork,
} from "../../../lib/composer/composer-draft";
import { ProjectsScreen } from "./ProjectsScreen";
import { clearTaskActionKeys } from "./task-actions";
import { clearRefusals } from "./task-refusals";

type Input = Record<string, unknown>;
type Read = (input: Input) => unknown;

let reads: Record<string, Read>;
let sent: Record<string, Input[]>;
let failures: Record<string, number>;
let events: unknown[];
let signals: ReadableStreamDefaultController<Uint8Array> | null;

const sentTo = (path: string) => sent[path] ?? [];

function answer(path: string, read: Read | unknown) {
  reads[path] = typeof read === "function" ? (read as Read) : () => read;
}

function dropNext(path: string) {
  failures[path] = (failures[path] ?? 0) + 1;
}

const encoder = new TextEncoder();
const streamed = (frame: unknown) =>
  encoder.encode(`event: message\ndata: ${JSON.stringify({ json: frame })}\n\n`);

function openStream(
  frames: readonly unknown[],
  opened?: (controller: ReadableStreamDefaultController<Uint8Array>) => void,
): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of frames) controller.enqueue(streamed(frame));
        opened?.(controller);
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

async function signal(type: string) {
  signals?.enqueue(streamed({ type }));
  await settle();
}

async function fakeServer(request: Request): Promise<Response> {
  const path = new URL(request.url).pathname.slice("/rpc/".length);
  if (path === "threads/subscribe" && events.length > 0) return openStream(events);
  if (path === "notifications/subscribe") {
    return openStream([], (controller) => {
      signals = controller;
    });
  }
  if (path.endsWith("/subscribe")) return new Promise<Response>(() => {});
  const body = (await request
    .clone()
    .json()
    .catch(() => null)) as { json?: Input } | null;
  const input = body?.json ?? {};
  sent[path] = [...sentTo(path), input];
  if (failures[path]) {
    failures[path] -= 1;
    throw new TypeError("offline");
  }
  const read = reads[path];
  if (!read) throw new Error(`No fake for ${path}`);
  const answered = await read(input);
  return answered instanceof Response ? answered : Response.json({ json: answered });
}

const refusal = (message: string) =>
  Response.json(
    { json: { defined: false, code: "BAD_REQUEST", status: 400, message } },
    { status: 400 },
  );

const conflict = (message: string, code = "CONFLICT") =>
  Response.json({ json: { defined: false, code, status: 409, message } }, { status: 409 });

const badGateway = () =>
  Response.json(
    { json: { defined: false, code: "BAD_GATEWAY", status: 502, message: "Bad Gateway" } },
    { status: 502 },
  );

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let queryClient: QueryClient;
let address = "";
let otherTabs: ReturnType<typeof createRoot>[];

async function settle() {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await flush();
    });
  }
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  i18n.load("en", {});
  i18n.activate("en");
  Element.prototype.scrollIntoView = () => {};
  clearComposerDrafts();
  clearRefusals();
  clearTaskActionKeys();
  reads = {};
  sent = {};
  failures = {};
  events = [];
  signals = null;
  vi.stubGlobal("fetch", fakeServer);
  // Avatars ask about reduced motion, which jsdom does not answer.
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));

  answer("bots/list", [sampleBot]);
  answer("agentSkills/list", []);
  answer("models/credentials", sampleCredentials);
  answer("models/list", sampleCatalog);
  answer("spacePolicy/get", openSpacePolicy);
  answer("devWorkspace/capabilities", sampleCapabilities);
  answer("devWorkspace/projects/list", [sampleProject]);
  answer("devWorkspace/tasks/list", [sampleTaskSummary]);
  answer("devWorkspace/tasks/get", sampleTaskDetail);
  answer("devWorkspace/feedback/submit", { id: "fb-1" });
  answer("devWorkspace/checks/run", sampleTaskDetail.checks[0]);
  answer("devWorkspace/workspace/recover", sampleTaskDetail);
  answer("devWorkspace/candidates/accept", TASK_PHASE_FIXTURES.accepted.task);
  answer("devWorkspace/candidates/undoAccept", {
    ...TASK_PHASE_FIXTURES.verified.task,
    undone: "deleted",
  });
  answer("threads/get", sampleSnapshot);
  answer("threads/head", { threadId: "thread-1", cursor: 1 });
  answer("threads/send", { runId: "run-2", messageId: "msg-2" });
  answer("threads/retry", { runId: "run-retry" });
  answer("threads/answerToolQuestion", { ok: true });
  answer("threads/stopHelper", { ok: true });

  let approved = sampleTaskDetail;
  answer("devWorkspace/plans/approve", (input: Input) => {
    const plan = { ...approved.plans[0]!, status: "approved" as const };
    const grant = {
      ...input,
      id: `grant-${input.operation}`,
      planRevisionId: plan.id,
      status: "granted" as const,
      grantedAt: now,
      consumedAt: null,
      invalidatedAt: null,
      invalidationReason: null,
    } as unknown as DevTaskDetail["grants"][number];
    approved = {
      ...approved,
      plans: [plan],
      grants: [grant, ...approved.grants],
      approvedPlanVersion: plan.version,
      approvedWorkspaceGeneration: plan.workspaceGeneration,
    };
    answer("devWorkspace/tasks/get", approved);
    return { plan, grant };
  });

  queryClient = newPage();
  otherTabs = [];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => root.unmount());
  for (const tab of otherTabs) await act(async () => tab.unmount());
  queryClient.clear();
  document.body.innerHTML = "";
});

function Address() {
  address = useLocation().pathname;
  return null;
}

const newPage = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

function Page({ client, at, tracked }: { client: QueryClient; at: string; tracked: boolean }) {
  return (
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[at]}>
          {tracked ? <Address /> : null}
          <Routes>
            <Route
              path="/app"
              element={
                <div>
                  <p>Chats home</p>
                  <Link to="/app/projects/proj-1">Return to project</Link>
                </div>
              }
            />
            <Route path="/app/projects" element={<ProjectsScreen />} />
            <Route path="/app/projects/:projectId" element={<ProjectsScreen />} />
            <Route path="/app/projects/:projectId/tasks/:taskId" element={<ProjectsScreen />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </I18nProvider>
  );
}

async function open(at = "/app/projects/proj-1/tasks/task-1") {
  await act(async () => root.render(<Page client={queryClient} at={at} tracked />));
  await settle();
}

async function openTab(at: string) {
  const tabHost = document.createElement("div");
  document.body.append(tabHost);
  let tab = createRoot(tabHost);
  const show = async () => {
    otherTabs.push(tab);
    await act(async () => tab.render(<Page client={newPage()} at={at} tracked={false} />));
    await settle();
  };
  await show();
  return {
    host: tabHost,
    reload: async () => {
      await act(async () => tab.unmount());
      otherTabs = otherTabs.filter((item) => item !== tab);
      tab = createRoot(tabHost);
      await show();
    },
  };
}

async function rereadEverything() {
  await act(async () => {
    await queryClient.invalidateQueries();
  });
  await settle();
}

async function press(element: Element | null | undefined, what: string) {
  if (!element) throw new Error(`Missing ${what}`);
  await act(async () => (element as HTMLElement).click());
  await settle();
}

const all = <T extends Element = HTMLElement>(
  selector: string,
  within: ParentNode = document.body,
) => [...within.querySelectorAll<T>(selector)];

function control(name: string, within: ParentNode = document.body) {
  return all('button, [role="menuitem"]', within).find(
    (item) => item.getAttribute("aria-label") === name || item.textContent?.includes(name),
  );
}

const click = (name: string, within?: ParentNode) =>
  press(control(name, within), `control ${name}`);

const field = (selector: string) =>
  document.body.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);

async function enterText(selector: string, text: string) {
  return typeInto(field(selector), text, selector);
}

async function typeInto(
  target: HTMLInputElement | HTMLTextAreaElement | null | undefined,
  text: string,
  what: string,
) {
  if (!target) throw new Error(`Missing field ${what}`);
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(target), "value")!.set!;
    setter.call(target, text);
    target.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return target;
}

const composer = () => field("textarea[aria-label^='Message for']");

const shown = (element: Element) => !element.closest("[hidden]");

const describeBox = (within: ParentNode = host) =>
  all<HTMLTextAreaElement>("textarea[aria-label^='What should change in']", within).find(shown) ??
  null;

const describeChange = (text: string, within?: ParentNode) =>
  typeInto(describeBox(within), text, "description box");

const sendButton = (within?: ParentNode) =>
  control("Send message", describeBox(within)?.closest("form") ?? undefined) as
    | HTMLButtonElement
    | undefined;

const send = (within?: ParentNode) => press(sendButton(within), "Send message");

const choice = (label: string) => {
  const found = all<HTMLLabelElement>("label").find(
    (item) => item.textContent === label && shown(item),
  );
  return found ? document.getElementById(found.htmlFor) : null;
};

async function reopen(at: string) {
  await act(async () => root.unmount());
  root = createRoot(host);
  await open(at);
}

async function reload(at: string) {
  queryClient = newPage();
  await reopen(at);
}

async function choose(label: string, option: string) {
  await press(choice(label), `choice ${label}`);
  await press(
    all('[role="option"]').find((item) => item.textContent?.includes(option)),
    `option ${option}`,
  );
}

const rail = () => document.body.querySelector('[aria-label="Repositories and tasks"]')!;

const repository = (name: string) => rail().querySelector(`section[aria-label="${name}"]`)!;

const openTask = (title: string) =>
  press(
    all("li button", rail()).find((item) => item.textContent?.includes(title)),
    `task ${title}`,
  );

const secondProject: DevProject = {
  ...sampleProject,
  id: "proj-2",
  name: "second-repo",
  repositoryKey: "root0:second-repo",
  preferences: [],
};

const formatTask: DevTaskDetail = {
  ...sampleTaskDetail,
  id: "task-2",
  threadId: "thread-2",
  title: "Format counts",
};

function serveTasks(...tasks: DevTaskDetail[]) {
  answer("devWorkspace/tasks/list", tasks.map(summaryOf));
  answer("devWorkspace/tasks/get", ({ taskId }: Input) => tasks.find((task) => task.id === taskId));
}

describe("The Projects frame", () => {
  it("lists every repository with its tasks and opens a task from any of them", async () => {
    const elsewhere: DevTaskDetail = {
      ...sampleTaskDetail,
      id: "task-proj-2",
      projectId: "proj-2",
      projectName: "second-repo",
      threadId: "thread-2",
      title: "Second project task",
      project: secondProject,
    };
    answer("devWorkspace/projects/list", [sampleProject, secondProject]);
    serveTasks(sampleTaskDetail, elsewhere);
    await open();

    expect(repository("sample-repo").textContent).toContain(sampleTaskDetail.title);
    expect(repository("sample-repo").textContent).not.toContain(elsewhere.title);
    await openTask(elsewhere.title);

    expect(address).toBe("/app/projects/proj-2/tasks/task-proj-2");
    expect(composer()?.getAttribute("aria-label")).toContain(elsewhere.title);
    expect(rail().querySelector('[aria-current="page"]')?.textContent).toContain(elsewhere.title);
  });

  it("opens the newest task from a bare address and stays on it when the list reorders", async () => {
    serveTasks(sampleTaskDetail, formatTask);
    await open("/app/projects");
    expect(composer()?.getAttribute("aria-label")).toContain(sampleTaskDetail.title);

    serveTasks(formatTask, sampleTaskDetail);
    await rereadEverything();
    expect(composer()?.getAttribute("aria-label")).toContain(sampleTaskDetail.title);
  });

  it("keeps you, the box, its words and the focus when a list read reorders the repositories or adds a task", async () => {
    answer("devWorkspace/projects/list", [sampleProject, secondProject]);
    answer("devWorkspace/tasks/list", []);
    await open("/app/projects");
    const box = await describeChange("Half a thought");
    expect(box.getAttribute("aria-label")).toContain("sample-repo");
    expect(document.activeElement).toBe(box);

    answer("devWorkspace/projects/list", [secondProject, sampleProject]);
    serveTasks({ ...formatTask, projectId: secondProject.id, project: secondProject });
    await rereadEverything();
    expect(address).toBe("/app/projects");
    expect(describeBox()).toBe(box);
    expect(box.value).toBe("Half a thought");
    expect(document.activeElement).toBe(box);
  });

  it("does not show a different task when opening a stale link", async () => {
    await open("/app/projects/proj-1/tasks/archived-task");
    expect(sentTo("threads/get")).toHaveLength(0);
    expect(host.textContent).toContain("Task unavailable");
  });

  const taskRow = (title: string) =>
    all("li button", rail()).find((item) => item.textContent?.includes(title))!;

  it("finds work by bot without losing the open draft or a newly waiting decision", async () => {
    const running = { ...sampleTaskDetail, phase: "working" as const };
    const other = {
      ...formatTask,
      phase: "planning" as const,
      botId: "bot-2",
      bot: { ...formatTask.bot, id: "bot-2", name: "Orbit" },
    };
    const checking = {
      ...formatTask,
      id: "task-3",
      title: "Verify import",
      botId: "bot-3",
      bot: { ...formatTask.bot, id: "bot-3", name: "Iris" },
      phase: "checking" as const,
    };
    const sameBot = { ...running, title: "More work", id: "task-4" };
    const answered = {
      ...formatTask,
      id: "task-5",
      title: "Explain rounding",
      phase: "new" as const,
      hasAnswer: true,
    };
    serveTasks(running, other, checking, sameBot, answered);
    await open();
    const box = await typeInto(composer(), "Leave this here", "draft");
    expect(rail().textContent).toContain("2 bots");
    const input = await enterText('input[aria-label="Find a task or bot"]', "oRBit");
    expect(all("li button", rail())).toEqual([taskRow(other.title)]);
    serveTasks(other, checking, { ...running, phase: "check_failed" }, answered);
    await signal("runs");
    expect(input.value).toBe("oRBit");
    await click("Show 1 hidden decision", rail());
    expect(document.activeElement).toBe(input);
    expect(rail().textContent).toContain("Needs you 1");
    expect(rail().textContent).toContain("Answered 1");
    expect(all("li button", rail())[0]).toBe(taskRow(running.title));
    expect(taskRow(running.title).getAttribute("aria-current")).toBe("page");
    expect(taskRow(running.title).textContent).toContain("Check failed");
    expect(composer()).toBe(box);
    expect(box.value).toBe("Leave this here");
    await typeInto(input, "IMPORT", "task search");
    expect(all("li button", rail())).toEqual([taskRow(checking.title)]);
    await openTask(checking.title);
    expect(address).toBe("/app/projects/proj-1/tasks/task-3");
  });

  it("keeps a task the agent is working on marked as the agent's after you leave it", async () => {
    serveTasks({ ...sampleTaskDetail, phase: "planning" }, formatTask);
    await open();
    await openTask(formatTask.title);

    expect(
      taskRow(sampleTaskDetail.title).querySelector('[aria-label="Agent working"]'),
    ).toBeTruthy();
    expect(taskRow(sampleTaskDetail.title).querySelector('[aria-label="Your turn"]')).toBeNull();
  });

  it("moves the mark of a task you are not looking at with one list read when a run changes", async () => {
    serveTasks({ ...sampleTaskDetail, phase: "working" }, formatTask);
    await open();
    await openTask(formatTask.title);
    expect(
      taskRow(sampleTaskDetail.title).querySelector('[aria-label="Agent working"]'),
    ).toBeTruthy();

    const reads = sentTo("devWorkspace/tasks/list").length;
    serveTasks({ ...sampleTaskDetail, phase: "changed" }, formatTask);
    await signal("runs");
    expect(sentTo("devWorkspace/tasks/list")).toHaveLength(reads + 1);
    expect(
      taskRow(sampleTaskDetail.title).querySelector('[aria-label="Agent working"]'),
    ).toBeNull();
    expect(taskRow(sampleTaskDetail.title).querySelector('[aria-label="Your turn"]')).toBeTruthy();
  });

  it("keeps preferences with their repository", async () => {
    answer("devWorkspace/projects/list", [sampleProject, secondProject]);
    answer("devWorkspace/projects/promotePreference", secondProject);
    await open();
    const openPreferences = async (name: string) => {
      await click("Preferences", repository(name));
    };

    await openPreferences("sample-repo");
    expect(document.body.textContent).toContain(sampleProject.preferences[0]!.label);
    await enterText('input[aria-label="Preference name"]', "Unsaved rule");
    await click("Close");

    await openPreferences("second-repo");
    expect(document.body.textContent).not.toContain(sampleProject.preferences[0]!.label);
    expect(field('input[aria-label="Preference name"]')?.value).toBe("");
    await enterText('input[aria-label="Preference name"]', "Tests");
    await enterText('input[aria-label="Rule shared across tasks"]', "Add one per change");
    await click("Save preference");
    expect(sentTo("devWorkspace/projects/promotePreference")).toEqual([
      { projectId: "proj-2", label: "Tests", value: "Add one per change" },
    ]);
  });

  it("shows, changes and turns off the skill a repository requires for plans", async () => {
    let project: DevProject = { ...sampleProject, requiredSkill: "removed-skill" };
    answer("devWorkspace/projects/list", () => [project]);
    answer("devWorkspace/projects/update", (input: Input) => {
      project = { ...project, requiredSkill: input.requiredSkill as string | null };
      return project;
    });
    answer("agentSkills/list", [{ id: "skill-1", name: "poteto-mode", source: "plugin" }]);
    await open();
    await click("Preferences", repository("sample-repo"));
    const required = () => choice("Required skill for plans")?.textContent;

    expect(required()).toBe("removed-skill");
    await choose("Required skill for plans", "poteto-mode");
    expect(required()).toBe("poteto-mode");
    await choose("Required skill for plans", "None");
    expect(required()).toBe("None");
    expect(sentTo("devWorkspace/projects/update")).toEqual([
      { projectId: "proj-1", requiredSkill: "poteto-mode" },
      { projectId: "proj-1", requiredSkill: null },
    ]);
  });

  it("shows one column at a time on a narrow screen and goes back to the chats", async () => {
    await open();
    const navigation = document.body.querySelector('nav[aria-label="Projects navigation"]')!;
    await click("Review", navigation);
    const active = (pane: string) =>
      document.body.querySelector(`[data-pane="${pane}"]`)?.getAttribute("data-pane-active");
    expect(active("review")).toBe("true");
    expect(active("chat")).toBe("false");

    const back = navigation.querySelector('a[aria-label="Back to chats"]');
    expect(back?.getAttribute("href")).toBe("/app");
    await press(back, "Back to chats");
    expect(host.textContent).toContain("Chats home");
  });

  it("keeps an unsent draft with its own task across task switches", async () => {
    serveTasks(sampleTaskDetail, formatTask);
    await open();
    await openTask(formatTask.title);
    await openTask(sampleTaskDetail.title);
    await enterText("textarea[aria-label^='Message for']", "Only for petabytes");
    await openTask(formatTask.title);
    expect(composer()?.getAttribute("aria-label")).toContain(formatTask.title);
    expect(composer()?.value).toBe("");
    await openTask(sampleTaskDetail.title);
    expect(composer()?.value).toBe("Only for petabytes");
  });

  function serveUnopened() {
    answer("devWorkspace/projects/list", []);
    answer("devWorkspace/tasks/list", []);
    answer("devWorkspace/projects/create", () => {
      answer("devWorkspace/projects/list", [sampleProject]);
      return sampleProject;
    });
  }

  it("opens an authorized repository with one click on its row", async () => {
    serveUnopened();
    await open("/app/projects");

    await press(repository("sample-repo").querySelector("button"), "repository row");

    expect(sentTo("devWorkspace/projects/create")).toEqual([
      { name: "sample-repo", repositoryKey: "root0:sample-repo", defaultBaseRef: "main" },
    ]);
    expect(address).toBe("/app/projects/proj-1");
    expect(describeBox()?.getAttribute("aria-label")).toContain("sample-repo");
  });

  it("stays in the repository you moved to when an earlier open finishes, and lists the opened one", async () => {
    answer("devWorkspace/projects/list", [secondProject]);
    answer("devWorkspace/tasks/list", []);
    const opened = deferred<DevProject>();
    answer("devWorkspace/projects/create", () => opened.promise);
    await open("/app/projects");

    await press(repository("sample-repo").querySelector("button"), "sample repository");
    await press(repository("second-repo").querySelector("button"), "second repository");
    answer("devWorkspace/projects/list", [sampleProject, secondProject]);
    await act(async () => opened.resolve(sampleProject));
    await settle();

    expect(address).toBe("/app/projects/proj-2");
    expect(describeBox()?.getAttribute("aria-label")).toContain("second-repo");
    expect(control("Preferences", repository("sample-repo"))).toBeTruthy();
  });

  it("opens a repository whose folder name is longer than a project name may be", async () => {
    const folder = "r".repeat(121);
    answer("devWorkspace/capabilities", {
      ...sampleCapabilities,
      authorizedRepositories: [
        { ...sampleCapabilities.authorizedRepositories[0]!, displayName: folder },
      ],
    });
    answer("devWorkspace/projects/list", []);
    answer("devWorkspace/tasks/list", []);
    answer("devWorkspace/projects/create", sampleProject);
    await open("/app/projects");

    await press(repository(folder).querySelector("button"), "repository row");

    expect(sentTo("devWorkspace/projects/create")[0]?.name).toBe("r".repeat(120));
  });

  it("returns the cursor to the message box each time its repository is picked again", async () => {
    answer("devWorkspace/tasks/list", []);
    await open("/app/projects");

    for (const _ of [1, 2]) {
      describeBox()?.blur();
      expect(document.activeElement).not.toBe(describeBox());
      await click("New task", repository("sample-repo"));
      expect(document.activeElement).toBe(describeBox());
    }

    describeBox()?.blur();
    await click("Tasks", document.body.querySelector('nav[aria-label="Projects navigation"]')!);
    expect(document.activeElement).not.toBe(describeBox());
  });

  it("opens a repository once when its new-task button is pressed twice", async () => {
    serveUnopened();
    await open("/app/projects");

    const button = control("New task", repository("sample-repo"));
    await act(async () => {
      button?.click();
      button?.click();
    });
    await settle();

    expect(sentTo("devWorkspace/projects/create")).toHaveLength(1);
    expect(address).toBe("/app/projects/proj-1");
  });

  it("copies the documented setup for this Space while showing the Space by its name", async () => {
    const copied: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => void copied.push(text) },
    });
    answer("devWorkspace/capabilities", {
      ...sampleCapabilities,
      workspaceConfigured: false,
      spaceAllowed: false,
      authorizedRepositories: [],
    });
    answer("spaces/list", { current: { id: "space-7", name: "Team" }, spaces: [] });
    await open("/app/projects");

    expect(rail().textContent).not.toContain("space-7");
    expect(rail().querySelector("var")?.textContent).toBe("Team");
    await click("Copy setting", rail());
    await click("Copy command", rail());
    expect(copied).toEqual([
      "RAKAZO_WORKSPACE_ROOTS=/path/to/your/repository",
      'pnpm --filter @rakazo/api exec node --env-file="$PWD/.env" --import tsx src/cli/admin.ts space projects space-7 enable',
    ]);
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("says what a repository needs, and offers no setting, when the folder is set but lists none", async () => {
    answer("devWorkspace/capabilities", { ...sampleCapabilities, authorizedRepositories: [] });
    answer("devWorkspace/projects/list", []);
    answer("devWorkspace/tasks/list", []);
    await open("/app/projects");

    expect(rail().textContent).toContain("once it has a commit");
    expect(control("Copy setting", rail())).toBeUndefined();
    expect(rail().textContent).not.toContain("Restart");
  });

  const startedTask = (over: Partial<DevTaskDetail>): DevTaskDetail => ({
    ...sampleTaskDetail,
    id: "task-new",
    threadId: "thread-fresh",
    title: "Format counts",
    ...over,
  });

  function serveCreate(created: DevTaskDetail) {
    answer("devWorkspace/tasks/create", () => {
      serveTasks(created, sampleTaskDetail);
      return created;
    });
  }

  function serveCreatePerKey(hold: (input: Input) => Promise<void> | void = () => {}) {
    const made = new Map<string, string>();
    answer("devWorkspace/tasks/create", async (input: Input) => {
      const key = String(input.clientNonce);
      if (!made.has(key)) made.set(key, String(input.initialPrompt));
      await hold(input);
      return startedTask({ id: `task-${[...made.keys()].indexOf(key) + 10}` });
    });
    return made;
  }

  it("sends a described change as a task, titled by its first line, in the repository it names", async () => {
    answer("devWorkspace/projects/list", [sampleProject, secondProject]);
    serveCreate(startedTask({ projectId: "proj-2" }));
    dropNext("devWorkspace/tasks/create");
    await open();

    await click("New task", repository("second-repo"));
    expect(describeBox()?.getAttribute("aria-label")).toContain("second-repo");
    expect(document.activeElement).toBe(describeBox());
    const message = "Format counts\nInspect the count formatter";
    await describeChange(message);
    await send();
    expect(describeBox()?.value).toBe(message);

    await send();
    const [first, second] = sentTo("devWorkspace/tasks/create");
    expect(first?.clientNonce).toMatch(/^task:/);
    expect(second).toEqual({
      clientNonce: first?.clientNonce,
      title: "Format counts",
      initialPrompt: message,
      botId: sampleBot.id,
      projectId: "proj-2",
    });
    expect(address).toBe("/app/projects/proj-2/tasks/task-new");
    expect(sentTo("bots/update")).toHaveLength(0);
  });

  it("keeps an unsent description with its repository", async () => {
    answer("devWorkspace/projects/list", [sampleProject, secondProject]);
    answer("devWorkspace/tasks/list", []);
    await open("/app/projects");
    await describeChange("Only for the sample");

    await press(repository("second-repo").querySelector("button"), "second repository");
    expect(describeBox()?.value).toBe("");

    await press(repository("sample-repo").querySelector("button"), "sample repository");
    expect(describeBox()?.value).toBe("Only for the sample");

    await reopen("/app/projects/proj-1");
    expect(describeBox()?.value).toBe("Only for the sample");
  });

  it("keeps words typed while a change is being sent", async () => {
    const answered = deferred<DevTaskDetail>();
    answer("devWorkspace/tasks/create", async () => {
      const created = await answered.promise;
      serveTasks(created, sampleTaskDetail);
      return created;
    });
    await open("/app/projects/proj-1");
    await describeChange("Format counts");
    await send();
    await describeChange("Also the totals");

    await act(async () => answered.resolve(startedTask({})));
    await settle();
    await press(repository("sample-repo").querySelector("button"), "sample repository");
    expect(describeBox()?.value).toBe("Also the totals");
  });

  it("stays in the message box until the first message is accepted, and keeps it for a retry", async () => {
    answer("devWorkspace/tasks/list", []);
    const created = startedTask({});
    const refused = deferred<DevTaskDetail>();
    answer("devWorkspace/tasks/create", () => {
      serveTasks(created);
      return refused.promise;
    });
    await open("/app/projects");
    await describeChange("Format counts");
    await send();

    await signal("projects");
    expect(address).toBe("/app/projects");
    await act(async () => refused.reject(new Error("The first message was not accepted")));
    await settle();
    expect(address).toBe("/app/projects");
    expect(describeBox()?.value).toBe("Format counts");

    serveCreate(created);
    await send();
    const [first, retry] = sentTo("devWorkspace/tasks/create");
    expect(retry?.clientNonce).toBe(first?.clientNonce);
    expect(address).toBe("/app/projects/proj-1/tasks/task-new");
  });

  it("leaves you in the repository you moved to when an earlier send finishes", async () => {
    answer("devWorkspace/projects/list", [sampleProject, secondProject]);
    answer("devWorkspace/tasks/list", []);
    const answered = deferred<DevTaskDetail>();
    answer("devWorkspace/tasks/create", () => answered.promise);
    await open("/app/projects/proj-1");
    await describeChange("Format counts");
    await send();

    await press(repository("second-repo").querySelector("button"), "second repository");
    expect(control("Send message", describeBox()?.closest("form") ?? undefined)).toBeTruthy();
    await act(async () => answered.resolve(startedTask({})));
    await settle();
    expect(address).toBe("/app/projects/proj-2");
  });

  it("forgets a sent description even when the screen closed before the answer", async () => {
    const answered = deferred<DevTaskDetail>();
    answer("devWorkspace/tasks/create", () => answered.promise);
    await open("/app/projects/proj-1");
    await describeChange("Format counts");
    await send();

    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => answered.resolve(startedTask({})));
    await settle();
    await open("/app/projects/proj-1");
    expect(describeBox()?.value).toBe("");
  });

  it("keeps a failed send's key for its retry when another repository's send goes through", async () => {
    answer("devWorkspace/projects/list", [sampleProject, secondProject]);
    answer("devWorkspace/tasks/list", []);
    serveCreate(startedTask({ projectId: "proj-2" }));
    dropNext("devWorkspace/tasks/create");
    await open("/app/projects/proj-1");
    await describeChange("Format counts");
    await send();

    await press(repository("second-repo").querySelector("button"), "second repository");
    await describeChange("Tidy the readme");
    await send();
    await press(repository("sample-repo").querySelector("button"), "sample repository");
    await send();

    const [failed, other, retry] = sentTo("devWorkspace/tasks/create");
    expect(other?.clientNonce).not.toBe(failed?.clientNonce);
    expect(retry?.clientNonce).toBe(failed?.clientNonce);
  });

  it("starts a later change in the same repository with a new key", async () => {
    serveCreate(startedTask({}));
    await open("/app/projects/proj-1");
    await describeChange("Format counts");
    await send();
    await press(repository("sample-repo").querySelector("button"), "sample repository");
    await describeChange("Format counts");
    await send();

    const [first, second] = sentTo("devWorkspace/tasks/create");
    expect(second?.clientNonce).not.toBe(first?.clientNonce);
  });

  it("sends different words from two tabs as two tasks, and keeps the other tab's words over a send and a reload", async () => {
    answer("devWorkspace/tasks/list", []);
    const releaseA = deferred<void>();
    const made = serveCreatePerKey(async (input) => {
      if (input.initialPrompt === "Format counts") await releaseA.promise;
    });
    dropNext("devWorkspace/tasks/create");
    await open("/app/projects/proj-1");
    await describeChange("Format counts");
    await send();

    const tabB = await openTab("/app/projects/proj-1");
    expect(describeBox(tabB.host)?.value).toBe("Format counts");
    await describeChange("Fix rounding in receipts", tabB.host);
    await send();
    await tabB.reload();
    expect(describeBox(tabB.host)?.value).toBe("Fix rounding in receipts");

    await send(tabB.host);
    await act(async () => releaseA.resolve());
    await settle();
    expect([...made.values()]).toEqual(["Format counts", "Fix rounding in receipts"]);
  });

  it("shows a refusal that came while you were away once you are back, with your words", async () => {
    answer("devWorkspace/tasks/list", []);
    const answered = deferred<Response>();
    answer("devWorkspace/tasks/create", () => answered.promise);
    await open("/app/projects/proj-1");
    await describeChange("Format counts");
    await send();

    await press(
      all("a").find((link) => link.textContent?.includes("Back to chats")),
      "link back to the chats",
    );
    await act(async () => answered.resolve(refusal("This repository is busy. Try again soon.")));
    await settle();
    expect(address).toBe("/app");

    await reopen("/app/projects/proj-1");
    expect(describeBox()?.value).toBe("Format counts");
    expect(host.textContent).toContain("This repository is busy. Try again soon.");
  });

  it("makes one task when the same words are sent again after a reload cut the first send off", async () => {
    answer("devWorkspace/tasks/list", []);
    const made = serveCreatePerKey(() =>
      sentTo("devWorkspace/tasks/create").length === 1 ? new Promise<void>(() => {}) : undefined,
    );
    await open("/app/projects/proj-1");
    await describeChange("Format counts");
    await send();

    await reload("/app/projects/proj-1");
    expect(describeBox()?.value).toBe("Format counts");
    await send();
    expect(sentTo("devWorkspace/tasks/create")).toHaveLength(2);
    expect([...made.values()]).toEqual(["Format counts"]);
  });

  it("shows a refusal when you keep editing while a send is in flight, keeps the edited words, and clears the notice after a later edit", async () => {
    answer("devWorkspace/tasks/list", []);
    const answered = deferred<Response>();
    answer("devWorkspace/tasks/create", () => answered.promise);
    await open("/app/projects/proj-1");
    await describeChange("Format counts");
    await send();

    await describeChange("Format counts and totals");
    await act(async () => answered.resolve(refusal("Repository is busy")));
    await settle();
    expect(describeBox()?.value).toBe("Format counts and totals");
    expect(host.querySelector('[role="alert"]')?.textContent ?? "").toContain("Repository is busy");

    await describeChange("Format counts and totals clearly");
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(describeBox()?.value).toBe("Format counts and totals clearly");

    serveCreate(startedTask({ title: "Format counts and totals clearly" }));
    await send();
    const [first, second] = sentTo("devWorkspace/tasks/create");
    expect(second?.clientNonce).not.toBe(first?.clientNonce);
    expect(address).toBe("/app/projects/proj-1/tasks/task-new");
  });

  it("shows a refusal and reuses the retry key when local storage is unavailable", async () => {
    answer("devWorkspace/tasks/list", []);
    const blocked = () => {
      throw new DOMException("Storage unavailable", "SecurityError");
    };
    const getSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(blocked);
    const setSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(blocked);
    const removeSpy = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(blocked);
    try {
      answer("devWorkspace/tasks/create", () =>
        refusal("This repository is busy. Try again soon."),
      );
      await open("/app/projects/proj-1");
      await describeChange("Format counts");
      await send();
      expect(describeBox()?.value).toBe("Format counts");
      expect(host.querySelector('[role="alert"]')?.textContent ?? "").toContain(
        "This repository is busy. Try again soon.",
      );

      await press(
        all("a").find((link) => link.textContent?.includes("Back to chats")),
        "link back to the chats",
      );
      await press(
        all("a").find((link) => link.textContent?.includes("Return to project")),
        "link back to the project",
      );
      expect(describeBox()?.value).toBe("Format counts");
      expect(host.querySelector('[role="alert"]')?.textContent ?? "").toContain(
        "This repository is busy. Try again soon.",
      );

      serveCreate(startedTask({}));
      await send();
      const [first, retry] = sentTo("devWorkspace/tasks/create");
      expect(retry?.clientNonce).toBe(first?.clientNonce);
      expect(address).toBe("/app/projects/proj-1/tasks/task-new");
    } finally {
      getSpy.mockRestore();
      setSpy.mockRestore();
      removeSpy.mockRestore();
    }
  });

  it("shows a tab's own refusal and preserves another tab's stored retry key when two tabs send in the same repository", async () => {
    answer("devWorkspace/tasks/list", []);
    const answerA = deferred<Response>();
    const answerB = deferred<Response>();
    answer("devWorkspace/tasks/create", (input: Input) => {
      if (input.initialPrompt === "Format counts") return answerA.promise;
      return answerB.promise;
    });
    await open("/app/projects/proj-1");
    await describeChange("Format counts");
    await send();

    const tabB = await openTab("/app/projects/proj-1");
    await describeChange("Fix rounding in receipts", tabB.host);
    await send(tabB.host);

    await act(async () => answerA.resolve(refusal("This repository is busy. Try again soon.")));
    await settle();
    expect(describeBox()?.value).toBe("Format counts");
    expect(host.querySelector('[role="alert"]')?.textContent ?? "").toContain(
      "This repository is busy. Try again soon.",
    );
    expect(tabB.host.querySelector('[role="alert"]')).toBeNull();

    await tabB.reload();
    expect(describeBox(tabB.host)?.value).toBe("Fix rounding in receipts");

    const made = serveCreatePerKey();
    await send(tabB.host);
    await send();
    const [firstA, firstB, retryB, retryA] = sentTo("devWorkspace/tasks/create");
    expect(firstA?.clientNonce).not.toBe(firstB?.clientNonce);
    expect(retryB?.clientNonce).toBe(firstB?.clientNonce);
    expect(retryA?.clientNonce).toBe(firstA?.clientNonce);
    expect([...made.values()]).toEqual(["Fix rounding in receipts", "Format counts"]);
  });

  it("opens the created task when you return from an existing task or chats before the send finishes", async () => {
    const firstCreated = startedTask({ id: "task-from-task", title: "Format counts" });
    const firstAnswer = deferred<DevTaskDetail>();
    answer("devWorkspace/tasks/create", async () => {
      const created = await firstAnswer.promise;
      serveTasks(created, sampleTaskDetail);
      return created;
    });
    await open("/app/projects/proj-1");
    await describeChange("Format counts");
    await send();

    await openTask(sampleTaskDetail.title);
    expect(address).toBe("/app/projects/proj-1/tasks/task-1");
    await click("New task", repository("sample-repo"));
    expect(address).toBe("/app/projects/proj-1");
    expect(sendButton()).toBeUndefined();

    await act(async () => firstAnswer.resolve(firstCreated));
    await settle();
    expect(address).toBe("/app/projects/proj-1/tasks/task-from-task");

    const secondCreated = startedTask({ id: "task-from-chats", title: "Tidy headings" });
    const secondAnswer = deferred<DevTaskDetail>();
    answer("devWorkspace/tasks/create", async () => {
      const created = await secondAnswer.promise;
      serveTasks(created, firstCreated, sampleTaskDetail);
      return created;
    });
    await click("New task", repository("sample-repo"));
    await describeChange("Tidy headings");
    await send();

    await press(
      all("a").find((link) => link.textContent?.includes("Back to chats")),
      "link back to the chats",
    );
    expect(address).toBe("/app");
    await press(
      all("a").find((link) => link.textContent?.includes("Return to project")),
      "link back to the project",
    );
    expect(address).toBe("/app/projects/proj-1");
    expect(sendButton()).toBeUndefined();

    await act(async () => secondAnswer.resolve(secondCreated));
    await settle();
    expect(address).toBe("/app/projects/proj-1/tasks/task-from-chats");
  });

  it("does not redirect, switch panes or steal focus when an earlier send finishes after you move elsewhere", async () => {
    answer("devWorkspace/projects/list", [sampleProject, secondProject]);
    const taskAnswer = deferred<DevTaskDetail>();
    answer("devWorkspace/tasks/create", async () => {
      const created = await taskAnswer.promise;
      serveTasks(created, sampleTaskDetail);
      return created;
    });
    await open("/app/projects/proj-1");
    await describeChange("Format counts");
    await send();

    await openTask(sampleTaskDetail.title);
    const threadComposer = composer()!;
    threadComposer.focus();
    await enterText("textarea[aria-label^='Message for']", "Working on task one");
    const navigation = document.body.querySelector('nav[aria-label="Projects navigation"]')!;
    await click("Review", navigation);
    threadComposer.focus();

    await act(async () => taskAnswer.resolve(startedTask({ id: "task-late" })));
    await settle();
    expect(address).toBe("/app/projects/proj-1/tasks/task-1");
    expect(threadComposer.value).toBe("Working on task one");
    expect(document.activeElement).toBe(threadComposer);
    expect(
      document.body.querySelector('[data-pane="review"]')?.getAttribute("data-pane-active"),
    ).toBe("true");
    expect(rail().textContent).toContain("Format counts");

    const repoAnswer = deferred<DevTaskDetail>();
    answer("devWorkspace/tasks/create", async () => {
      const created = await repoAnswer.promise;
      serveTasks(created, sampleTaskDetail);
      return created;
    });
    await click("New task", repository("sample-repo"));
    await describeChange("Second background task");
    await send();

    await press(repository("second-repo").querySelector("button"), "second repository");
    const secondBox = describeBox()!;
    await describeChange("Typing in second repo");
    secondBox.focus();
    await act(async () =>
      repoAnswer.resolve(startedTask({ id: "task-late-2", title: "Second background task" })),
    );
    await settle();
    expect(address).toBe("/app/projects/proj-2");
    expect(describeBox()).toBe(secondBox);
    expect(secondBox.value).toBe("Typing in second repo");
    expect(document.activeElement).toBe(secondBox);
  });

  it("blocks required update reloads while a first-run send is in flight, even after navigating away", async () => {
    answer("devWorkspace/tasks/list", []);
    const answered = deferred<Response>();
    answer("devWorkspace/tasks/create", () => answered.promise);
    await open("/app/projects/proj-1");
    await describeChange("Format counts");
    expect(composerBlocksRequiredReload()).toBe(false);
    expect(composerHoldsUnsavedWork()).toBe(false);

    await send();
    expect(composerBlocksRequiredReload()).toBe(true);
    expect(composerHoldsUnsavedWork()).toBe(true);

    await press(
      all("a").find((link) => link.textContent?.includes("Back to chats")),
      "link back to the chats",
    );
    expect(composerBlocksRequiredReload()).toBe(true);
    expect(composerHoldsUnsavedWork()).toBe(true);

    await act(async () => answered.resolve(refusal("Repository is busy")));
    await settle();
    expect(composerBlocksRequiredReload()).toBe(false);
    expect(composerHoldsUnsavedWork()).toBe(false);

    await press(
      all("a").find((link) => link.textContent?.includes("Return to project")),
      "link back to the project",
    );
    const succeeded = deferred<DevTaskDetail>();
    answer("devWorkspace/tasks/create", async () => {
      const created = await succeeded.promise;
      serveTasks(created);
      return created;
    });
    await send();
    expect(composerBlocksRequiredReload()).toBe(true);
    await act(async () => succeeded.resolve(startedTask({})));
    await settle();
    expect(composerBlocksRequiredReload()).toBe(false);
    expect(composerHoldsUnsavedWork()).toBe(false);
  });

  it("shows how far a description is over the limit and holds Send until it fits", async () => {
    await open("/app/projects/proj-1");
    const box = await describeChange("x".repeat(20_003));
    const error = document.getElementById(box.getAttribute("aria-describedby")!);
    expect(box.getAttribute("aria-invalid")).toBe("true");
    expect(error?.textContent).toContain("3");
    expect(error?.getAttribute("role")).toBe("status");
    expect(host.querySelectorAll('[role="alert"]')).toHaveLength(0);
    expect(sendButton()?.disabled).toBe(true);

    await describeChange("x".repeat(20_002));
    expect(error?.textContent).toContain("2");
    expect(host.querySelectorAll('[role="alert"]')).toHaveLength(0);

    await describeChange("x".repeat(20_000));
    expect(box.getAttribute("aria-invalid")).toBeNull();
    expect(sendButton()?.disabled).toBe(false);
  });

  it("puts the cursor in the message box of the repository you pick", async () => {
    answer("devWorkspace/projects/list", [sampleProject, secondProject]);
    answer("devWorkspace/tasks/list", []);
    await open("/app/projects/proj-1");

    await press(repository("second-repo").querySelector("button"), "second repository");
    expect(describeBox()?.getAttribute("aria-label")).toContain("second-repo");
    expect(document.activeElement).toBe(describeBox());
  });

  it("opens the repository it names when the first change is sent from it", async () => {
    serveUnopened();
    serveCreate(startedTask({}));
    await open("/app/projects");

    await describeChange("Format counts");
    await send();

    expect(sentTo("devWorkspace/projects/create")).toHaveLength(1);
    expect(sentTo("devWorkspace/tasks/create")).toEqual([
      expect.objectContaining({ projectId: "proj-1", initialPrompt: "Format counts" }),
    ]);
    expect(address).toBe("/app/projects/proj-1/tasks/task-new");
  });

  it("offers a bot only when there are two, starting with the newest task's", async () => {
    const reviewer = { ...sampleBot, id: "bot-2", name: "Reviewer" };
    answer("devWorkspace/tasks/list", [
      {
        ...sampleTaskSummary,
        id: "task-old",
        botId: reviewer.id,
        createdAt: "2026-04-01T00:00:00.000Z",
        updatedAt: "2026-04-20T00:00:00.000Z",
      },
      {
        ...sampleTaskSummary,
        createdAt: "2026-04-10T00:00:00.000Z",
        updatedAt: "2026-04-10T00:00:00.000Z",
      },
    ]);
    await open("/app/projects/proj-1");
    expect(choice("Bot")).toBeNull();

    answer("bots/list", [reviewer, sampleBot]);
    await rereadEverything();
    expect(choice("Bot")?.textContent).toContain(sampleBot.name);

    serveCreate(startedTask({}));
    await choose("Bot", reviewer.name);
    await describeChange("Format counts");
    await send();
    expect(sentTo("devWorkspace/tasks/create")).toEqual([
      expect.objectContaining({ botId: "bot-2" }),
    ]);
  });

  it("offers a model per task without changing the bot, and none once the Space locks it", async () => {
    serveCreate(startedTask({}));
    await open("/app/projects/proj-1");
    expect(choice("Model")?.textContent).toContain("Bot default (GPT-5)");

    await choose("Model", "Claude Sonnet 4.6");
    await describeChange("Use Claude for the refactor");
    await send();
    expect(sentTo("devWorkspace/tasks/create")).toEqual([
      expect.objectContaining({ modelProvider: "anthropic", modelId: "claude-sonnet-4-6" }),
    ]);
    expect(sentTo("bots/update")).toHaveLength(0);

    answer("spacePolicy/get", {
      ...openSpacePolicy,
      model: { provider: "openai", modelId: "gpt-5" },
    });
    await rereadEverything();
    await click("New task", rail());
    expect(describeBox()).toBeTruthy();
    expect(choice("Model")).toBeNull();
  });

  it("keeps a model picked for one change to that change", async () => {
    answer("devWorkspace/projects/list", [sampleProject, secondProject]);
    answer("devWorkspace/tasks/list", []);
    const answered = deferred<DevTaskDetail>();
    answer("devWorkspace/tasks/create", () => answered.promise);
    await open("/app/projects/proj-1");
    await choose("Model", "Claude Sonnet 4.6");
    await describeChange("Use Claude for the refactor");
    await send();

    await press(repository("second-repo").querySelector("button"), "second repository");
    expect(choice("Model")?.textContent).toBe("Bot default (GPT-5)");
    await act(async () => answered.resolve(startedTask({})));
    await settle();
    await press(repository("sample-repo").querySelector("button"), "sample repository");
    expect(choice("Model")?.textContent).toBe("Bot default (GPT-5)");
  });

  it("names no model by its raw id", async () => {
    const opus = { ...sampleCatalog[1]!, id: "claude-opus-4-1", label: "Claude Opus 4.1" };
    answer("models/list", [...sampleCatalog, opus]);
    await open("/app/projects/proj-1");
    await choose("Model", "Claude Sonnet 4.6");

    answer("models/list", [sampleCatalog[0]!, opus]);
    await rereadEverything();
    expect(choice("Model")?.textContent).toBe("Bot default (GPT-5)");

    answer("models/list", [sampleCatalog[1]!, opus]);
    await rereadEverything();
    expect(choice("Model")?.textContent).toBe("Bot default");
  });

  it("offers thinking for the bot's own model when it is the only one connected", async () => {
    answer("models/credentials", [sampleCredentials[0]!]);
    serveCreate(startedTask({}));
    await open("/app/projects/proj-1");
    expect(choice("Model")).toBeNull();

    await choose("Thinking", "Low");
    await describeChange("Format counts");
    await send();
    const [created] = sentTo("devWorkspace/tasks/create");
    expect(created).toMatchObject({ thinkingLevel: "low" });
    expect(created).not.toHaveProperty("modelId");
  });
});

describe("The open task", () => {
  const review = () => document.body.querySelector('[aria-label="Review"]')!;
  const line = (text: string) =>
    all("button", review()).find((button) => button.textContent?.includes(text));
  const addedLine = () => line("if (n >= 1e15) return '1 PB';");
  const commentBox = () => field('textarea[aria-label="Comment"]');
  const writeComment = (text: string) => typeInto(commentBox(), text, "comment box");
  const sendComment = () => click("Comment", commentBox()!.closest("form")!);

  const drifted: DevTaskDetail = {
    ...sampleTaskDetail,
    status: "drifted",
    phase: "drifted",
    reconciliation: {
      workspaceExists: true,
      driftDetected: true,
      interrupted: false,
      currentTreeDigest: "digest-external",
      expectedTreeDigest: "digest-1",
      interruptionReason: null,
      reconciledAt: now,
    },
  };

  it("takes one plan approval, a comment on a changed line and a check run", async () => {
    await open();
    expect(host.textContent).toContain("Add PB formatting branch and unit test");
    expect(host.textContent).toContain("Update src/format.js");

    await click("Approve");
    expect(sentTo("devWorkspace/plans/approve").map((input) => input.operationKey)).toEqual([
      "approve:v1:g1:write",
      "approve:v1:g1:check",
    ]);
    expect(sentTo("threads/send")).toEqual([
      expect.objectContaining({
        devTaskId: "task-1",
        expectedThreadId: "thread-1",
        text: "Plan v1 is approved. Continue implementing the approved plan.",
      }),
    ]);

    await press(addedLine(), "added line");
    await writeComment("Use exact binary divisor 1024 ** 5.");
    await sendComment();
    expect(sentTo("devWorkspace/feedback/submit")[0]).toMatchObject({
      taskId: "task-1",
      candidateId: "cand-1",
      path: "src/format.js",
      side: "add",
      lineStart: 2,
      lineEnd: 2,
      comment: "Use exact binary divisor 1024 ** 5.",
      sendToThread: true,
      clientNonce: expect.stringMatching(/^feedback:/),
    });
    expect(commentBox()).toBeNull();

    await click("Run test", review());
    expect(sentTo("devWorkspace/checks/run")[0]).toMatchObject({
      taskId: "task-1",
      candidateId: "cand-1",
      checkName: "test",
    });
  });

  it("asks for the check grant first when only the write was granted", async () => {
    serveTasks({
      ...sampleTaskDetail,
      phase: "changed",
      approvedPlanVersion: 1,
      approvedWorkspaceGeneration: 1,
      plans: [{ ...sampleTaskDetail.plans[0]!, status: "approved" }],
      grants: [
        {
          planVersion: 1,
          workspaceGeneration: 1,
          operation: "workspace.write",
          status: "consumed",
        } as DevTaskDetail["grants"][number],
      ],
      checks: [],
    });
    await open();

    await click("Run checks");
    expect(sentTo("devWorkspace/plans/approve").map((input) => input.operation)).toEqual([
      "workspace.check",
    ]);
    expect(sentTo("devWorkspace/checks/run")).toEqual([
      expect.objectContaining({ candidateId: "cand-1", checkName: "test" }),
    ]);
  });

  it("keeps edits made outside the agent, or starts over after a second yes", async () => {
    serveTasks(drifted);
    await open();
    expect(host.textContent).toContain("Files changed outside the agent");
    expect(addedLine()).toBeUndefined();

    await click("Keep these edits");
    await click("Start over");
    expect(sentTo("devWorkspace/workspace/recover")).toHaveLength(1);
    await click("Start over", document.body.querySelector('[role="alertdialog"]')!);

    expect(sentTo("devWorkspace/workspace/recover").map((input) => input.action)).toEqual([
      "capture_drift",
      "reset_to_base",
    ]);
  });

  it("asks for changes in the message box, and starts over from the redo menu", async () => {
    await open();
    await click("Redo", document.body);
    await click("Ask for changes");
    expect(document.activeElement).toBe(composer());

    await click("Redo", document.body);
    await click("Start over");
    await click("Start over", document.body.querySelector('[role="alertdialog"]')!);
    expect(sentTo("devWorkspace/workspace/recover")[0]).toMatchObject({
      action: "reset_to_base",
      expectedVersion: sampleTaskDetail.version,
    });
  });

  it("starts over from the task the person saw when the question opened", async () => {
    await open();
    await click("Redo", document.body);
    await click("Start over");
    serveTasks({ ...sampleTaskDetail, version: sampleTaskDetail.version + 1 });
    await signal("projects");

    await click("Start over", document.body.querySelector('[role="alertdialog"]')!);
    expect(sentTo("devWorkspace/workspace/recover")[0]).toMatchObject({
      expectedVersion: sampleTaskDetail.version,
    });
  });

  it("offers the plan again after starting over, and saves it for the new worktree on approval", async () => {
    const [plan] = sampleTaskDetail.plans;
    const reset: DevTaskDetail = {
      ...sampleTaskDetail,
      phase: "new",
      workspaceGeneration: 2,
      activeCandidateId: null,
      activeCandidate: null,
      candidates: [],
      checks: [],
    };
    const saved = { ...plan!, id: "plan-2", version: 2, workspaceGeneration: 2, status: "draft" };
    answer("devWorkspace/workspace/recover", () => {
      answer("devWorkspace/tasks/get", reset);
      return reset;
    });
    answer("devWorkspace/plans/approve", () => ({}));
    answer("devWorkspace/plans/save", () => {
      answer("devWorkspace/tasks/get", {
        ...reset,
        phase: "plan_ready",
        plans: [plan!, saved],
        activePlanVersion: 2,
      });
      return saved;
    });
    await open();
    await click("Review", document.body.querySelector('nav[aria-label="Projects navigation"]')!);
    await click("Redo", document.body);
    await click("Start over");
    await click("Start over", document.body.querySelector('[role="alertdialog"]')!);

    const thread = () => document.body.querySelector('[data-pane="chat"]')!;
    expect(review()).toBeNull();
    expect(document.activeElement).toBe(composer());
    expect(thread().textContent).toContain(plan!.summary);

    await click("Approve");
    expect(sentTo("devWorkspace/plans/save")).toEqual([
      {
        taskId: "task-1",
        expectedPlanVersion: 1,
        summary: plan!.summary,
        planSteps: plan!.planSteps,
        writeScope: plan!.writeScope,
        namedChecks: plan!.namedChecks,
      },
    ]);
    expect(sentTo("devWorkspace/plans/approve")[0]).toMatchObject({
      planVersion: 2,
      workspaceGeneration: 2,
      operation: "workspace.write",
    });
    expect(sentTo("threads/send")[0]).toMatchObject({
      text: "Plan v2 is approved. Continue implementing the approved plan.",
    });
    expect(review()).not.toBeNull();
    expect(thread().getAttribute("data-pane-active")).toBe("true");
  });

  it("offers no redo while the agent waits for an answer", async () => {
    serveTasks({ ...sampleTaskDetail, phase: "asking" });
    await open();
    expect(control("Download patch")).toBeDefined();
    expect(control("Redo")).toBeUndefined();
  });

  it("keeps operation keys over a dropped connection and issues fresh ones for real reruns", async () => {
    answer("devWorkspace/tasks/get", drifted);
    dropNext("devWorkspace/workspace/recover");
    await open();
    await click("Keep these edits");
    expect(host.textContent).toContain("offline");
    await click("Keep these edits");
    const [recovered, recoveredAgain] = sentTo("devWorkspace/workspace/recover");
    expect(recovered?.operationKey).toBeTruthy();
    expect(recoveredAgain?.operationKey).toBe(recovered?.operationKey);

    answer("devWorkspace/tasks/get", sampleTaskDetail);
    await rereadEverything();
    await click("Approve");
    dropNext("devWorkspace/checks/run");
    await click("Run test", review());
    await click("Run test", review());
    await click("Run test", review());
    const [run, retried, rerun] = sentTo("devWorkspace/checks/run");
    expect(retried?.operationKey).toBe(run?.operationKey);
    expect(rerun?.operationKey).not.toBe(retried?.operationKey);
  });

  it("keeps a comment's words across a re-read and a failed send", async () => {
    await open();
    await press(addedLine(), "added line");
    await writeComment("Check binary divisor");
    await signal("projects");
    await rereadEverything();
    expect(commentBox()?.value).toBe("Check binary divisor");

    dropNext("devWorkspace/feedback/submit");
    await sendComment();
    expect(commentBox()?.value).toBe("Check binary divisor");
    expect(host.textContent).toContain("offline");

    await sendComment();
    const [first, again] = sentTo("devWorkspace/feedback/submit");
    expect(first?.clientNonce).toBeTruthy();
    expect(again?.clientNonce).toBe(first?.clientNonce);
    expect(commentBox()).toBeNull();
  });

  it("leaves another line's box open when an earlier comment lands", async () => {
    const held = deferred();
    answer("devWorkspace/feedback/submit", async () => {
      await held.promise;
      return { id: "fb-1" };
    });
    await open();
    await press(addedLine(), "added line");
    await writeComment("About petabytes");
    await sendComment();
    await press(line("export function formatBytes"), "first line");
    await writeComment("About the name");

    await act(async () => held.resolve());
    await settle();

    expect(commentBox()?.value).toBe("About the name");
  });

  it("keeps each line's words with its own line", async () => {
    await open();
    await press(addedLine(), "added line");
    await writeComment("About petabytes");
    await press(line("export function formatBytes"), "first line");
    expect(commentBox()?.value).toBe("");
    await press(addedLine(), "added line");
    expect(commentBox()?.value).toBe("About petabytes");
  });

  it("retries an interrupted check with a fresh key on one click without duplicating unknown failures", async () => {
    const approved = {
      ...sampleTaskDetail,
      phase: "changed" as const,
      approvedPlanVersion: 1,
      approvedWorkspaceGeneration: 1,
      plans: [{ ...sampleTaskDetail.plans[0]!, status: "approved" as const }],
      grants: [
        {
          id: "grant-write",
          taskId: "task-1",
          planRevisionId: "plan-1",
          planVersion: 1,
          workspaceGeneration: 1,
          operation: "workspace.write",
          operationKey: "approve:v1:g1:write",
          status: "consumed" as const,
          grantedAt: now,
          consumedAt: now,
          invalidatedAt: null,
          invalidationReason: null,
        },
        {
          id: "grant-check",
          taskId: "task-1",
          planRevisionId: "plan-1",
          planVersion: 1,
          workspaceGeneration: 1,
          operation: "workspace.check",
          operationKey: "approve:v1:g1:check",
          status: "granted" as const,
          grantedAt: now,
          consumedAt: null,
          invalidatedAt: null,
          invalidationReason: null,
        },
      ],
      checks: [],
    };
    let current: DevTaskDetail = approved;
    const receipts = new Map<string, DevTaskDetail["checks"][number]>();
    let executions = 0;
    answer("devWorkspace/tasks/get", () => current);
    answer("devWorkspace/tasks/list", () => [summaryOf(current)]);
    answer("devWorkspace/checks/run", (input: Input) => {
      const key = input.operationKey as string;
      const replay = receipts.get(key);
      if (replay) return replay;
      executions += 1;
      if (executions === 1) {
        const interrupted: DevTaskDetail["checks"][number] = {
          ...sampleTaskDetail.checks[0]!,
          id: "check-int-1",
          status: "interrupted",
          exitCode: null,
          operationKey: key,
          output: "Isolated check timed out.",
        };
        receipts.set(key, interrupted);
        current = {
          ...current,
          phase: "check_interrupted",
          latestCheckStatus: "interrupted",
          checks: [interrupted],
        };
        throw new TypeError("runner crashed");
      }
      const passed: DevTaskDetail["checks"][number] = {
        ...sampleTaskDetail.checks[0]!,
        id: "check-pass-2",
        status: "passed",
        exitCode: 0,
        operationKey: key,
        output: "ok 1 - formatBytes PB",
      };
      receipts.set(key, passed);
      current = {
        ...current,
        phase: "verified",
        status: "verified",
        latestCheckStatus: "passed",
        checks: [passed, ...current.checks],
      };
      return passed;
    });
    await open();

    await click("Run checks");
    expect(executions).toBe(1);
    expect(host.textContent).toContain("runner crashed");

    await click("Run checks");
    const [firstCall, retryCall] = sentTo("devWorkspace/checks/run");
    expect(retryCall?.operationKey).not.toBe(firstCall?.operationKey);
    expect(executions).toBe(2);
    expect(current.phase).toBe("verified");
  });

  it("uses candidate-specific retry keys for diff line comments across candidate updates", async () => {
    let current = sampleTaskDetail;
    const savedByNonce = new Map<string, { candidateId: string; comment: string }>();
    answer("devWorkspace/tasks/get", () => current);
    answer("devWorkspace/tasks/list", () => [summaryOf(current)]);
    answer("devWorkspace/feedback/submit", (input: Input) => {
      const nonce = input.clientNonce as string;
      const candidateId = input.candidateId as string;
      const comment = input.comment as string;
      const existing = savedByNonce.get(nonce);
      if (existing && (existing.candidateId !== candidateId || existing.comment !== comment)) {
        return Response.json(
          {
            json: {
              defined: false,
              code: "CONFLICT",
              status: 409,
              message: "Feedback has changed. Submit it as a new comment.",
            },
          },
          { status: 409 },
        );
      }
      if (!existing && candidateId === "cand-1") {
        savedByNonce.set(nonce, { candidateId, comment });
        throw new TypeError("offline");
      }
      savedByNonce.set(nonce, { candidateId, comment });
      return { id: `fb-${candidateId}` };
    });
    await open();

    await press(addedLine(), "added line on cand-1");
    await writeComment("Use exact binary divisor");
    await sendComment();
    expect(host.textContent).toContain("offline");

    const cand2 = { ...sampleTaskDetail.activeCandidate!, id: "cand-2", sequence: 2 };
    current = {
      ...sampleTaskDetail,
      activeCandidateId: "cand-2",
      activeCandidate: cand2,
      candidates: [...sampleTaskDetail.candidates, cand2],
    };
    await rereadEverything();

    await press(addedLine(), "added line on cand-2");
    await writeComment("Use exact binary divisor");
    await sendComment();

    const [first, second] = sentTo("devWorkspace/feedback/submit");
    expect(first?.candidateId).toBe("cand-1");
    expect(second?.candidateId).toBe("cand-2");
    expect(second?.clientNonce).not.toBe(first?.clientNonce);
    expect(host.textContent).not.toContain("Feedback has changed");
    expect(commentBox()).toBeNull();
  });

  it("disables redo, checks and patch download while starting over is in flight", async () => {
    const heldReset = deferred<DevTaskDetail>();
    const unrunTask: DevTaskDetail = {
      ...sampleTaskDetail,
      phase: "changed",
      approvedPlanVersion: 1,
      approvedWorkspaceGeneration: 1,
      plans: [{ ...sampleTaskDetail.plans[0]!, status: "approved" }],
      grants: [
        {
          id: "grant-write",
          taskId: "task-1",
          planRevisionId: "plan-1",
          planVersion: 1,
          workspaceGeneration: 1,
          operation: "workspace.write",
          operationKey: "approve:v1:g1:write",
          status: "consumed",
          grantedAt: now,
          consumedAt: now,
          invalidatedAt: null,
          invalidationReason: null,
        },
        {
          id: "grant-check",
          taskId: "task-1",
          planRevisionId: "plan-1",
          planVersion: 1,
          workspaceGeneration: 1,
          operation: "workspace.check",
          operationKey: "approve:v1:g1:check",
          status: "granted",
          grantedAt: now,
          consumedAt: null,
          invalidatedAt: null,
          invalidationReason: null,
        },
      ],
      checks: [],
    };
    serveTasks(unrunTask);
    answer("devWorkspace/workspace/recover", () => heldReset.promise);
    await open();

    await click("Redo", document.body);
    await click("Start over");
    await click("Start over", document.body.querySelector('[role="alertdialog"]')!);

    expect((control("Redo") as HTMLButtonElement).disabled).toBe(true);
    expect((control("Run checks") as HTMLButtonElement).disabled).toBe(true);
    expect((control("Download patch") as HTMLButtonElement).disabled).toBe(true);
    expect((control("Run test", review()) as HTMLButtonElement).disabled).toBe(true);

    heldReset.resolve(unrunTask);
    await settle();
  });

  it("renders Resume as the single primary action when both drift and interruption are true", async () => {
    serveTasks({
      ...drifted,
      status: "interrupted",
      phase: "interrupted",
      reconciliation: {
        ...drifted.reconciliation,
        driftDetected: true,
        interrupted: true,
      },
    });
    await open();

    const changeBar = document.body.querySelector('section[aria-label="Change actions"]')!;
    const primaryButtons = all("button", changeBar).filter((button) =>
      button.className.split(/\s+/).includes("bg-primary"),
    );
    expect(primaryButtons.map((button) => button.textContent?.trim())).toEqual(["Resume"]);
    expect(control("Keep these edits", changeBar)).toBeTruthy();
  });

  it("keeps an opened check output row open in the review strip across status updates", async () => {
    const initial: DevTaskDetail = {
      ...sampleTaskDetail,
      phase: "check_interrupted",
      approvedPlanVersion: 1,
      approvedWorkspaceGeneration: 1,
      plans: [{ ...sampleTaskDetail.plans[0]!, status: "approved" }],
      checks: [
        {
          ...sampleTaskDetail.checks[0]!,
          status: "interrupted",
          exitCode: null,
          output: "Timed out waiting for runner",
        },
      ],
    };
    let current = initial;
    answer("devWorkspace/tasks/get", () => current);
    answer("devWorkspace/tasks/list", () => [summaryOf(current)]);
    await open();

    await click("$ node --test test/format.test.js", review());
    expect(review().textContent).toContain("Timed out waiting for runner");

    current = {
      ...initial,
      phase: "check_failed",
      checks: [
        {
          ...sampleTaskDetail.checks[0]!,
          status: "failed",
          exitCode: 1,
          output: "Assertion failed on PB line",
        },
      ],
    };
    await rereadEverything();

    expect(review().textContent).toContain("Assertion failed on PB line");
  });

  it("dismisses a line comment on Escape, returns focus to the diff line and enforces the comment limit", async () => {
    await open();

    const trigger = addedLine()!;
    await press(trigger, "added line");
    expect(commentBox()).toBeTruthy();

    await act(async () => {
      commentBox()!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    await settle();
    expect(commentBox()).toBeNull();
    expect(document.activeElement).toBe(trigger);

    await press(trigger, "added line again");
    await click("Cancel", commentBox()!.closest("form")!);
    expect(commentBox()).toBeNull();
    expect(document.activeElement).toBe(trigger);

    await press(trigger, "added line limit");
    await writeComment("x".repeat(8_001));
    const form = commentBox()!.closest("form")!;
    const status = form.querySelector('[role="status"]');
    expect(status?.textContent).toContain("1 character over the limit");
    expect(form.querySelector('[role="alert"]')).toBeNull();
    expect((control("Comment", form) as HTMLButtonElement).disabled).toBe(true);
    expect(sentTo("devWorkspace/feedback/submit")).toEqual([]);
  });

  it("offers a retry after a failed run, and answers a pending tool question and stops a helper", async () => {
    answer("threads/get", {
      ...sampleSnapshot,
      cursor: 5,
      run: {
        id: "run-failed-1",
        status: "failed",
        trigger: "user",
        userId: "user-1",
        retryable: true,
        error: "Temporary provider timeout",
      },
      messages: [
        ...sampleSnapshot.messages,
        {
          id: "msg-helper",
          threadId: "thread-1",
          seq: 2,
          role: "assistant",
          createdAt: now,
          runId: "run-failed-1",
          blocks: [
            { kind: "progress", text: "Streaming live output..." },
            {
              kind: "subagent",
              agentId: "helper-1",
              name: "Scan tests",
              status: "running",
              progress: "Checking 3 files",
            },
            {
              kind: "tool_question",
              status: "pending",
              question: { source: "workspace", message: "Proceed with test run?", fields: [] },
            },
          ],
        },
      ],
    } as unknown as ThreadSnapshot);
    await open();

    expect(host.textContent).toContain("Streaming live output...");
    expect(host.textContent).toContain("Scan tests");
    expect(host.textContent).toContain("Proceed with test run?");
    expect(document.body.querySelector('[data-testid="task-run-error"]')).toBeTruthy();

    await click("Try again");
    expect(sentTo("threads/retry")).toEqual([{ devTaskId: "task-1", runId: "run-failed-1" }]);

    await click("Accept");
    expect(sentTo("threads/answerToolQuestion")[0]).toMatchObject({
      devTaskId: "task-1",
      messageId: "msg-helper",
      action: "accept",
    });

    await press(document.body.querySelector('button[aria-label="Stop"]'), "Stop helper");
    expect(sentTo("threads/stopHelper")).toEqual([
      { devTaskId: "task-1", messageId: "msg-helper" },
    ]);
  });

  it("shows the live stream and sends a retried message once on a fresh thread", async () => {
    answer("threads/get", { ...sampleSnapshot, cursor: -1, messages: [], run: null });
    answer("threads/head", { threadId: "thread-1", cursor: -1 });
    events = [
      {
        id: "evt-1",
        seq: 1,
        threadId: "thread-1",
        runId: "run-live",
        type: "run.started",
        createdAt: now,
        payload: { trigger: "user", userId: "user-1" },
      },
      {
        id: "evt-2",
        seq: 2,
        threadId: "thread-1",
        runId: "run-live",
        type: "thread.progress",
        createdAt: now,
        payload: { text: "Live stream chunk" },
      },
    ];
    await open();
    expect(host.textContent).toContain("Live stream chunk");

    await enterText("textarea[aria-label^='Message for']", "Check retry nonce");
    dropNext("threads/send");
    await send();
    await send();

    const [first, retried] = sentTo("threads/send");
    expect(sentTo("threads/send")).toHaveLength(2);
    expect(first?.clientNonce).toBeTruthy();
    expect(retried?.clientNonce).toBe(first?.clientNonce);
  });
});

const plannedTask: DevTaskDetail = {
  ...sampleTaskDetail,
  phase: "plan_ready",
  status: "planning",
  activeCandidateId: null,
  activeCandidate: null,
  candidates: [],
  checks: [],
  changedFileCount: 0,
};

function servePlanned(first: DevTaskDetail = plannedTask) {
  const server = { task: first, refuse: new Set<string>() };
  answer("devWorkspace/tasks/list", () => [summaryOf(server.task)]);
  answer("devWorkspace/tasks/get", () => server.task);
  answer("devWorkspace/plans/approve", (input: Input) => {
    if (server.refuse.delete(input.operation as string)) throw new TypeError("offline");
    const current = server.task.plans.find(
      (plan) => plan.version === server.task.activePlanVersion,
    )!;
    if (input.planVersion !== current.version) throw new TypeError("plan changed");
    const plan = { ...current, status: "approved" as const };
    const grant = {
      id: `grant-${input.operation}`,
      taskId: server.task.id,
      planRevisionId: plan.id,
      planVersion: plan.version,
      workspaceGeneration: 1,
      operation: input.operation as string,
      operationKey: input.operationKey as string,
      status: "granted" as const,
      grantedAt: now,
      consumedAt: null,
      invalidatedAt: null,
      invalidationReason: null,
    };
    server.task = {
      ...server.task,
      phase: "stopped",
      plans: [plan],
      grants: [...server.task.grants, grant],
      approvedPlanVersion: plan.version,
      approvedWorkspaceGeneration: 1,
    };
    return { plan, grant };
  });
  return server;
}

const permissions = () =>
  document.body.querySelector('[aria-label="Agent permissions"]')?.textContent;

const composerForm = () => composer()?.closest("form") ?? undefined;

const operations = () => sentTo("devWorkspace/plans/approve").map((input) => input.operation);

describe("Approving a plan", () => {
  it("says what the agent may do before and after the one approval", async () => {
    servePlanned();
    await open();
    expect(permissions()).toContain("Read only");

    await click("Approve");

    expect(permissions()).not.toContain("Read only");
    expect(permissions()).toContain("src/format.js");
    expect(permissions()).toContain("node --test test/format.test.js");
  });

  it("shows where a failed approval stopped and finishes it on continue", async () => {
    const server = servePlanned();
    server.refuse.add("workspace.check");
    await open();

    await click("Approve");

    expect(sentTo("threads/send")).toEqual([]);
    expect(host.textContent).toContain("Stopped");
    expect(permissions()).toContain("src/format.js");
    expect(permissions()).not.toContain("node --test");

    await click("Continue");

    expect(operations()).toEqual(["workspace.write", "workspace.check", "workspace.check"]);
    const [, refused, retried] = sentTo("devWorkspace/plans/approve");
    expect(retried?.operationKey).toBe(refused?.operationKey);
    expect(sentTo("threads/send")).toHaveLength(1);
  });

  const userMessage = (seq: number, text = `Message ${seq}`) => ({
    id: `msg-${seq}`,
    threadId: "thread-1",
    seq,
    role: "user",
    blocks: [{ kind: "text", text }],
    createdAt: now,
  });
  const goAheadKeys = () => sentTo("threads/send").map((input) => input.clientNonce);

  it("approves under the approval's own key and continues after the newest message shown", async () => {
    servePlanned();
    answer("threads/get", { ...sampleSnapshot, messages: [userMessage(4), userMessage(7)] });
    dropNext("threads/send");
    dropNext("threads/send");
    await open();

    await click("Approve");
    await click("Continue");
    answer("threads/get", { ...sampleSnapshot, messages: [userMessage(7), userMessage(9)] });
    await click("Continue");
    await click("Continue");

    expect(goAheadKeys()).toEqual([
      "continue:approve:v1:g1:write",
      "continue:approve:v1:g1:write:after:7",
      "continue:approve:v1:g1:write:after:7",
      "continue:approve:v1:g1:write:after:9",
    ]);
  });

  it("holds Continue until the chat has loaded", async () => {
    const chat = deferred<ThreadSnapshot>();
    serveTasks({ ...plannedTask, phase: "stopped" });
    answer("threads/get", () => chat.promise);
    await open();
    const button = () => control("Continue") as HTMLButtonElement;
    expect(button().disabled).toBe(true);

    chat.resolve(sampleSnapshot);
    await settle();
    expect(button().disabled).toBe(false);
  });

  it("drops a lost go-ahead's error once a later read finds the agent working", async () => {
    const server = servePlanned();
    dropNext("threads/send");
    await open();

    await click("Approve");
    expect(control("Continue")).toBeTruthy();
    expect(host.textContent).toContain("offline");

    server.task = { ...server.task, phase: "working" };
    await signal("runs");
    expect(control("Stop", composerForm())).toBeTruthy();
    expect(host.textContent).not.toContain("offline");
  });

  it("drops a lost go-ahead's error when the chat shows it, even if its run already ended", async () => {
    servePlanned();
    const goAhead = userMessage(40, "Plan v1 is approved.");
    answer("threads/send", () => {
      answer("threads/get", { ...sampleSnapshot, messages: [...sampleSnapshot.messages, goAhead] });
      throw new TypeError("offline");
    });
    await open();

    await click("Approve");

    expect(host.textContent).toContain("Plan v1 is approved.");
    expect(control("Continue")).toBeTruthy();
    expect(host.textContent).not.toContain("offline");
  });

  const planCard = () => document.body.querySelector('section[aria-label="Plan"]')!;

  function serveAskingBesideDraft(ask = ASKING_BESIDE_PLAN.draft.snapshot.messages.at(-1)!) {
    const { task, snapshot } = ASKING_BESIDE_PLAN.draft;
    const server = servePlanned(task);
    answer("threads/get", { ...snapshot, messages: [...snapshot.messages.slice(0, -1), ask] });
    const approve = reads["devWorkspace/plans/approve"]!;
    answer("devWorkspace/plans/approve", async (input: Input) => {
      const approved = await approve(input);
      server.task = {
        ...server.task,
        phase: "asking",
        planApprovableWhileAsking: undefined,
        plans: [{ ...server.task.plans[0]!, approvedAt: "2027-01-01T00:00:00.000Z" }],
      };
      return approved;
    });
  }

  it("approves a draft plan beside an open question and leaves the question to the person", async () => {
    serveAskingBesideDraft();
    await open();
    expect(host.textContent).not.toContain("Answer this to continue");

    await click("Approve plan", planCard());

    expect(operations()).toEqual(["workspace.write", "workspace.check"]);
    expect(sentTo("threads/send")).toEqual([]);
    expect(sentTo("threads/answer")).toEqual([]);
    expect(host.textContent).toContain("Plan approved. Answer this to continue.");
    await click("Revise the plan");
    expect(sentTo("threads/answer")).toMatchObject([{ messageId: "msg-3", answer: "revise" }]);
  });

  it("keeps an answer the person is typing when they approve the plan", async () => {
    serveAskingBesideDraft();
    await open();
    await click("Something else");
    const typed = await enterText('input[aria-label="Something else"]', "Only after the release");

    await click("Approve plan", planCard());

    expect(host.textContent).toContain("Plan approved. Answer this to continue.");
    expect(field('input[aria-label="Something else"]')).toBe(typed);
    expect(typed.value).toBe("Only after the release");
  });

  it("keeps a secret the person is typing when they approve the plan", async () => {
    const ask = ASKING_BESIDE_PLAN.draft.snapshot.messages.at(-1)!;
    serveAskingBesideDraft({
      ...ask,
      blocks: [{ kind: "ask", text: "Registry token", input: "secret", status: "pending" }],
    });
    await open();
    await vi.waitFor(async () => {
      await settle();
      expect(field('input[type="password"]')).not.toBeNull();
    });
    const typed = await enterText('input[type="password"]', "fake-token");

    await click("Approve plan", planCard());

    expect(host.textContent).toContain("Plan approved. Answer this to continue.");
    expect(field('input[type="password"]')).toBe(typed);
    expect(typed.value).toBe("fake-token");
  });

  it("offers no approval beside a question unless the server says the plan can be approved", async () => {
    const { task, snapshot } = ASKING_BESIDE_PLAN.draft;
    servePlanned({ ...task, planApprovableWhileAsking: undefined });
    answer("threads/get", snapshot);
    await open();
    expect(control("Approve plan", planCard())).toBeUndefined();
  });

  it("sends nothing more when the plan changed, and shows the plan there is now", async () => {
    const server = servePlanned();
    await open();
    server.task = {
      ...plannedTask,
      activePlanVersion: 2,
      plans: [
        { ...plannedTask.plans[0]!, id: "plan-2", version: 2, summary: "Also label exabytes" },
      ],
    };

    await click("Approve");

    expect(operations()).toEqual(["workspace.write"]);
    expect(sentTo("threads/send")).toEqual([]);
    expect(host.textContent).toContain("Also label exabytes");
    expect(control("Approve")).toBeTruthy();
  });

  it("finishes the approval it started on the task it was started on", async () => {
    const server = servePlanned();
    const held = deferred<void>();
    const approve = reads["devWorkspace/plans/approve"]!;
    answer("devWorkspace/plans/approve", async (input: Input) => {
      if (input.operation === "workspace.write") await held.promise;
      return approve(input);
    });
    answer("devWorkspace/tasks/list", () => [summaryOf(server.task), summaryOf(formatTask)]);
    answer("devWorkspace/tasks/get", ({ taskId }: Input) =>
      taskId === formatTask.id ? formatTask : server.task,
    );
    await open();

    await click("Approve");
    await openTask(formatTask.title);
    held.resolve();
    await settle();

    expect(operations()).toEqual(["workspace.write", "workspace.check"]);
    expect(sentTo("threads/send")).toEqual([
      expect.objectContaining({ devTaskId: "task-1", expectedThreadId: "thread-1" }),
    ]);
  });

  it.each(["devWorkspace/plans/approve", "threads/send"])(
    "says why %s was refused on coming back to the task",
    async (refused) => {
      const server = servePlanned();
      const held = deferred<void>();
      answer(refused, async () => {
        await held.promise;
        throw new TypeError("offline");
      });
      answer("devWorkspace/tasks/list", () => [summaryOf(server.task), summaryOf(formatTask)]);
      answer("devWorkspace/tasks/get", ({ taskId }: Input) =>
        taskId === formatTask.id ? formatTask : server.task,
      );
      await open();

      await click("Approve");
      await openTask(formatTask.title);
      held.resolve();
      await settle();
      expect(host.textContent).not.toContain("offline");
      await openTask(sampleTaskDetail.title);

      expect(host.textContent).toContain("offline");
    },
  );

  it("keeps each step's detail in an edit, and approves the revision saved from the plan's card", async () => {
    const planSteps = [
      { id: "s1", title: "Add\nunits", detail: "Petabytes first.\n\n  Then exabytes." },
      { id: "s2", title: "Run the tests", detail: "All of them." },
    ];
    const server = servePlanned({
      ...plannedTask,
      plans: [{ ...plannedTask.plans[0]!, planSteps }],
    });
    answer("devWorkspace/plans/save", (input: Input) => {
      const saved = {
        ...plannedTask.plans[0]!,
        id: "plan-2",
        version: 2,
        summary: input.summary as string,
        planSteps: input.planSteps as DevTaskDetail["plans"][number]["planSteps"],
      };
      server.task = { ...server.task, activePlanVersion: 2, plans: [saved] };
      return saved;
    });
    await open();

    await click("Edit plan");
    await click("Save plan");
    await click("Edit plan");
    await enterText("#plan-summary", "Label petabytes and exabytes");
    const steps = field("#plan-steps")!.value.replace("Add units", "Add both units");
    await enterText("#plan-steps", `Read the formatter\n  Units:\n    - kB\n\n${steps}`);
    await rereadEverything();
    expect(field("#plan-summary")?.value).toBe("Label petabytes and exabytes");
    await click("Save plan");

    expect(sentTo("devWorkspace/plans/save")).toEqual([
      expect.objectContaining({ expectedPlanVersion: 1, planSteps }),
      {
        taskId: "task-1",
        expectedPlanVersion: 2,
        expectedPlanApproved: false,
        clientNonce: expect.any(String),
        summary: "Label petabytes and exabytes",
        planSteps: [
          { id: "step-1", title: "Read the formatter", detail: "Units:\n  - kB" },
          {
            id: "step-2",
            title: "Add both units",
            detail: "Petabytes first.\n\n  Then exabytes.",
          },
          { id: "step-3", title: "Run the tests", detail: "All of them." },
        ],
        writeScope: ["src/format.js"],
        namedChecks: ["test"],
      },
    ]);
    expect(steps).toContain("Then exabytes.\n\nRun the tests");
    await click("Approve");
    expect(sentTo("devWorkspace/plans/approve")[0]).toMatchObject({ planVersion: 2 });
  });

  it("keeps the words of a plan edit that fails to save, and shows a newer plan before replacing it", async () => {
    const server = servePlanned();
    const reply = deferred<void>();
    answer("devWorkspace/plans/save", async () => {
      await reply.promise;
      throw new TypeError("offline");
    });
    const saves = () => sentTo("devWorkspace/plans/save");
    await open();

    await click("Edit plan");
    await enterText("#plan-summary", "Label exabytes too");
    await click("Save plan");
    const [lost] = saves();
    expect(lost).toMatchObject({ expectedPlanVersion: 1, expectedPlanApproved: false });
    expect(field("#plan-summary")?.readOnly).toBe(true);
    reply.resolve();
    await settle();
    await click("Save plan");
    expect(saves()).toEqual([lost, lost]);

    server.task = {
      ...plannedTask,
      activePlanVersion: 2,
      plans: [{ ...plannedTask.plans[0]!, id: "plan-2", version: 2, summary: "Use binary units" }],
    };
    await reads["devWorkspace/plans/approve"]!({
      planVersion: 2,
      operation: "workspace.write",
      operationKey: "approved-in-another-tab",
    });
    answer("devWorkspace/plans/save", () =>
      conflict("Another workspace operation is already in progress for this task."),
    );
    await enterText("#plan-summary", "Label exabytes as well");
    await click("Save plan");
    const busy = saves().at(-1);
    expect(busy?.clientNonce).not.toBe(lost?.clientNonce);

    const refusal = "Plan v2 has already replaced this one.";
    const refused = deferred<void>();
    answer("devWorkspace/plans/save", async () => {
      await refused.promise;
      return conflict(refusal, "DEV_PLAN_CHANGED");
    });
    await click("Save plan");
    composer()!.focus();
    refused.resolve();
    await settle();

    expect(saves().at(-1)).toEqual(busy);
    expect(document.activeElement).toBe(composer());
    expect(field("#plan-summary")?.value).toBe("Label exabytes as well");
    const form = field("#plan-summary")!.closest("form")!;
    expect(form.textContent).toContain(refusal);
    expect(form.textContent).toContain("Use binary units");
    expect(form.querySelector('[aria-label="Approved"]')).toBeTruthy();

    const sentBeforeRepeat = saves().length;
    const savePlan = control("Save plan", form)!;
    const heldEnter = { key: "Enter", repeat: true, bubbles: true, cancelable: true };
    // A browser clicks the button unless the keydown is cancelled. jsdom never does.
    const browserClicks = await act(async () =>
      savePlan.dispatchEvent(new KeyboardEvent("keydown", heldEnter)),
    );
    if (browserClicks) await click("Save plan", form);
    expect(saves()).toHaveLength(sentBeforeRepeat);
    savePlan.focus();
    server.task = {
      ...server.task,
      activePlanVersion: 3,
      plans: [{ ...plannedTask.plans[0]!, id: "plan-3", version: 3 }],
    };
    await click("Save plan");
    expect(saves().at(-1)).toMatchObject({
      expectedPlanVersion: 2,
      expectedPlanApproved: true,
      summary: "Label exabytes as well",
    });
    expect(saves().at(-1)?.clientNonce).not.toBe(busy?.clientNonce);
    expect(document.activeElement?.textContent).toBe(refusal);
  });

  it("shows, filters checks on, and re-approves the plan after resetting to base", async () => {
    const resetTask: DevTaskDetail = {
      ...plannedTask,
      phase: "new",
      status: "planning",
      workspaceGeneration: 2,
      activePlanVersion: 1,
      approvedPlanVersion: null,
      approvedWorkspaceGeneration: null,
      grants: [],
      plans: [
        {
          ...plannedTask.plans[0]!,
          workspaceGeneration: 1,
          status: "approved",
          namedChecks: ["removed-check", "test"],
        },
      ],
    };
    const server = servePlanned(resetTask);
    answer("devWorkspace/plans/save", (input: Input) => {
      const saved = {
        ...resetTask.plans[0]!,
        id: "plan-2",
        version: 2,
        workspaceGeneration: resetTask.workspaceGeneration,
        status: "draft" as const,
        summary: input.summary as string,
        planSteps: input.planSteps as DevTaskDetail["plans"][number]["planSteps"],
        writeScope: input.writeScope as string[],
        namedChecks: input.namedChecks as string[],
      };
      server.task = {
        ...server.task,
        phase: "plan_ready",
        activePlanVersion: 2,
        plans: [...server.task.plans, saved],
      };
      return saved;
    });
    answer("devWorkspace/plans/approve", (input: Input) => {
      const current = server.task.plans.find(
        (plan) =>
          plan.version === server.task.activePlanVersion &&
          plan.workspaceGeneration === server.task.workspaceGeneration,
      )!;
      const plan = { ...current, status: "approved" as const };
      const grant = {
        id: `grant-${input.operation}`,
        taskId: server.task.id,
        planRevisionId: plan.id,
        planVersion: plan.version,
        workspaceGeneration: server.task.workspaceGeneration,
        operation: input.operation as string,
        operationKey: input.operationKey as string,
        status: "granted" as const,
        grantedAt: now,
        consumedAt: null,
        invalidatedAt: null,
        invalidationReason: null,
      };
      server.task = {
        ...server.task,
        phase: "stopped",
        plans: server.task.plans.map((item) => (item.id === plan.id ? plan : item)),
        grants: [...server.task.grants, grant],
        approvedPlanVersion: plan.version,
        approvedWorkspaceGeneration: server.task.workspaceGeneration,
      };
      return { plan, grant };
    });
    await open();

    expect(document.body.querySelector('section[aria-label="Plan"]')).toBeTruthy();
    expect(control("Edit plan")).toBeTruthy();
    expect(control("Approve")).toBeTruthy();

    await click("Approve");

    expect(sentTo("devWorkspace/plans/save")).toEqual([
      expect.objectContaining({
        taskId: "task-1",
        namedChecks: ["test"],
      }),
    ]);
    expect(sentTo("devWorkspace/plans/approve")).toEqual([
      expect.objectContaining({
        planVersion: 2,
        workspaceGeneration: 2,
        operation: "workspace.write",
      }),
      expect.objectContaining({
        planVersion: 2,
        workspaceGeneration: 2,
        operation: "workspace.check",
      }),
    ]);
    expect(sentTo("threads/send")[0]).toMatchObject({
      text: "Plan v2 is approved. Continue implementing the approved plan.",
    });
  });

  const firstPlan = {
    ...sampleTaskDetail.plans[0]!,
    status: "approved" as const,
    namedChecks: [],
  };

  const writeGrant = (version: number): DevTaskDetail["grants"][number] => ({
    id: `grant-${version}`,
    taskId: "task-1",
    planRevisionId: `plan-${version}`,
    planVersion: version,
    workspaceGeneration: version,
    operation: "workspace.write",
    operationKey: `approve:v${version}:g${version}:write`,
    status: "consumed",
    grantedAt: now,
    consumedAt: now,
    invalidatedAt: null,
    invalidationReason: null,
  });

  const reset = (task: DevTaskDetail): DevTaskDetail => ({
    ...task,
    phase: "new",
    status: "planning",
    version: task.version + 1,
    workspaceGeneration: task.workspaceGeneration + 1,
    approvedPlanVersion: null,
    approvedWorkspaceGeneration: null,
    activeCandidateId: null,
    activeCandidate: null,
    changedFileCount: 0,
    grants: task.grants.map((grant) => ({ ...grant, status: "invalidated", invalidatedAt: now })),
  });

  const firstChange: DevTaskDetail = {
    ...sampleTaskDetail,
    phase: "changed",
    approvedPlanVersion: 1,
    approvedWorkspaceGeneration: 1,
    latestCheckStatus: null,
    plans: [firstPlan],
    grants: [writeGrant(1)],
    checks: [],
  };

  const secondCandidate = {
    ...sampleTaskDetail.candidates[0]!,
    id: "cand-2",
    sequence: 2,
    workspaceGeneration: 2,
    planVersion: 2,
  };

  const secondChange: DevTaskDetail = {
    ...reset(firstChange),
    phase: "changed",
    status: "review",
    activePlanVersion: 2,
    approvedPlanVersion: 2,
    approvedWorkspaceGeneration: 2,
    activeCandidateId: secondCandidate.id,
    activeCandidate: secondCandidate,
    changedFileCount: 1,
    candidates: [secondCandidate, ...firstChange.candidates],
    plans: [
      { ...firstPlan, id: "plan-2", version: 2, workspaceGeneration: 2 },
      { ...firstPlan, status: "superseded" },
    ],
    grants: [writeGrant(2), ...reset(firstChange).grants],
  };

  it("leaves alone a plan that another tab started over, and shows its work", async () => {
    serveTasks(reset(firstChange));
    answer("devWorkspace/plans/save", (input: Input) =>
      input.expectedPlanVersion === undefined
        ? { ...firstPlan, id: "plan-3", version: 3, workspaceGeneration: 2, status: "draft" }
        : conflict("Plan v2 has already replaced this one. Review the current plan."),
    );
    await open();
    serveTasks({ ...secondChange, phase: "working" });

    await click("Approve");

    expect(sentTo("devWorkspace/plans/approve")).toEqual([]);
    expect(sentTo("threads/send")).toEqual([]);
    expect(host.textContent).toContain("Plan v2 has already replaced this one");
    expect(control("Stop", composerForm())).toBeTruthy();
  });

  it("does not reset the worktree that replaced the one a late tab still shows", async () => {
    let current = firstChange;
    const receipts = new Set<unknown>();
    answer("devWorkspace/tasks/list", () => [summaryOf(current)]);
    answer("devWorkspace/tasks/get", () => current);
    answer("devWorkspace/workspace/recover", ({ operationKey }: Input) => {
      if (!receipts.has(operationKey)) current = reset(current);
      receipts.add(operationKey);
      return current;
    });
    const startOver = async (within: ParentNode) => {
      await click("Redo", within);
      await click("Start over");
      await click("Start over", document.body.querySelector('[role="alertdialog"]')!);
    };
    await open();
    const lateTab = await openTab("/app/projects/proj-1/tasks/task-1");

    await startOver(host);
    current = secondChange;
    await rereadEverything();
    await startOver(host);
    expect(current.workspaceGeneration).toBe(3);

    await startOver(lateTab.host);

    expect(sentTo("devWorkspace/workspace/recover")).toHaveLength(3);
    expect(current.workspaceGeneration).toBe(3);
  });

  it("keeps the prior plan above a newer question after resetting to base", async () => {
    const askingAfterReset: DevTaskDetail = {
      ...plannedTask,
      phase: "asking",
      status: "planning",
      workspaceGeneration: 2,
      activePlanVersion: 1,
      approvedPlanVersion: null,
      approvedWorkspaceGeneration: null,
      grants: [],
      plans: [
        {
          ...plannedTask.plans[0]!,
          workspaceGeneration: 1,
          status: "approved",
          createdAt: "2026-04-06T00:01:00.000Z",
        },
      ],
    };
    servePlanned(askingAfterReset);
    answer("threads/get", {
      ...sampleSnapshot,
      run: { id: "run-ask", status: "waiting_input", trigger: "user", userId: "user-1" },
      messages: [
        ...sampleSnapshot.messages,
        {
          id: "msg-ask",
          threadId: "thread-1",
          role: "assistant",
          runId: "run-ask",
          createdAt: "2026-04-06T00:06:00.000Z",
          blocks: [
            {
              kind: "ask",
              text: "Should I update README too?",
              status: "pending",
              options: ["Yes", "No"],
            },
          ],
        },
      ],
    });
    await open();

    const planRegion = document.body.querySelector('section[aria-label="Plan"]');
    const questionNode = Array.from(document.body.querySelectorAll("p")).find((node) =>
      node.textContent?.includes("Should I update README too?"),
    );
    expect(planRegion).toBeTruthy();
    expect(questionNode).toBeTruthy();
    expect(
      planRegion!.compareDocumentPosition(questionNode!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("groups each permission icon with its own chips and keys commands by check name", async () => {
    const sharedCommandProject: DevProject = {
      ...sampleProject,
      checkCommands: [
        { name: "test", command: "node", args: ["--test", "test/format.test.js"] },
        { name: "smoke", command: "node", args: ["--test", "test/format.test.js"] },
      ],
    };
    const approvedTask: DevTaskDetail = {
      ...sampleTaskDetail,
      project: sharedCommandProject,
      phase: "working",
      plans: [
        {
          ...sampleTaskDetail.plans[0]!,
          status: "approved",
          namedChecks: ["test", "smoke"],
        },
      ],
      approvedPlanVersion: 1,
      approvedWorkspaceGeneration: 1,
      grants: [
        {
          id: "grant-write",
          taskId: "task-1",
          planRevisionId: "plan-1",
          planVersion: 1,
          workspaceGeneration: 1,
          operation: "workspace.write",
          operationKey: "approve:v1:g1:write",
          status: "granted",
          grantedAt: now,
          consumedAt: null,
          invalidatedAt: null,
          invalidationReason: null,
        },
        {
          id: "grant-check",
          taskId: "task-1",
          planRevisionId: "plan-1",
          planVersion: 1,
          workspaceGeneration: 1,
          operation: "workspace.check",
          operationKey: "approve:v1:g1:check",
          status: "granted",
          grantedAt: now,
          consumedAt: null,
          invalidatedAt: null,
          invalidationReason: null,
        },
      ],
    };
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      answer("devWorkspace/projects/list", [sharedCommandProject]);
      serveTasks(approvedTask);
      await open();

      const strip = document.body.querySelector('section[aria-label="Agent permissions"]');
      const editIcon = strip?.querySelector('[aria-label="May edit"]');
      const runIcon = strip?.querySelector('[aria-label="May run"]');
      expect(editIcon).toBeTruthy();
      expect(runIcon).toBeTruthy();
      expect(editIcon?.parentElement).not.toBe(strip);
      expect(runIcon?.parentElement).not.toBe(strip);
      expect(editIcon?.parentElement?.textContent).toContain("src/format.js");
      expect(editIcon?.parentElement?.textContent).not.toContain("node --test");
      expect(runIcon?.parentElement?.textContent).toContain("node --test test/format.test.js");
      expect(consoleError).not.toHaveBeenCalledWith(
        expect.stringContaining("same key"),
        expect.anything(),
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  it("disambiguates alike-named repositories in the task header", async () => {
    const projectA: DevProject = {
      ...sampleProject,
      id: "proj-a",
      name: "sample-repo",
      repositoryKey: "team-a/sample-repo",
    };
    const projectB: DevProject = {
      ...sampleProject,
      id: "proj-b",
      name: "sample-repo",
      repositoryKey: "team-b/sample-repo",
    };
    const taskA: DevTaskDetail = {
      ...plannedTask,
      projectId: "proj-a",
      project: projectA,
    };
    answer("devWorkspace/projects/list", [projectA, projectB]);
    serveTasks(taskA);
    await open("/app/projects/proj-a/tasks/task-1");

    const header = document.body.querySelector("main header");
    expect(header?.textContent).toContain("team-a/sample-repo");
  });

  it("does not reload the old thread after switching away while a send settles", async () => {
    const heldSend = deferred<{ ok: true }>();
    serveTasks(plannedTask, formatTask);
    answer("threads/send", () => heldSend.promise);
    await open();

    await enterText("textarea[aria-label^='Message for']", "Keep scope narrow");
    await click("Send message", composerForm());
    await openTask(formatTask.title);
    const taskOneReadsAfterLeave = sentTo("threads/get").filter(
      (input) => input.devTaskId === plannedTask.id,
    ).length;

    heldSend.resolve({ ok: true });
    await settle();

    const taskOneReadsAfterSettle = sentTo("threads/get").filter(
      (input) => input.devTaskId === plannedTask.id,
    ).length;
    expect(taskOneReadsAfterSettle).toBe(taskOneReadsAfterLeave);
  });
});

describe("Watching a run", () => {
  const working: DevTaskDetail = { ...plannedTask, phase: "working" };

  const queued = {
    ...sampleSnapshot,
    run: { id: "run-1", status: "queued", trigger: "user", userId: "user-1" },
  } as unknown as ThreadSnapshot;

  it("offers Stop where Send was as soon as a run is queued", async () => {
    serveTasks(working);
    answer("threads/get", queued);
    answer("threads/stop", { ok: true });
    await open();

    await click("Stop", composerForm());

    expect(sentTo("threads/stop")).toEqual([{ devTaskId: "task-1", expectedRunId: "run-1" }]);
  });

  it("still offers Stop when the chat never loads", async () => {
    serveTasks(working);
    answer("threads/get", () => deferred<ThreadSnapshot>().promise);
    answer("threads/stop", { ok: true });
    await open();

    await click("Stop", composerForm());

    expect(sentTo("threads/stop")).toEqual([{ devTaskId: "task-1" }]);
  });

  it("still sends words typed while the agent works", async () => {
    serveTasks(working);
    await open();

    await enterText("textarea[aria-label^='Message for']", "Keep it to one file");
    await click("Send message", composerForm());

    expect(sentTo("threads/send")[0]).toMatchObject({ text: "Keep it to one file" });
  });

  it("keeps words the server refused, and says so until they are sent", async () => {
    serveTasks(working);
    dropNext("threads/send");
    await open();

    await enterText("textarea[aria-label^='Message for']", "Also label exabytes");
    await click("Send message", composerForm());

    expect(composer()?.value).toBe("Also label exabytes");
    expect(host.textContent).toContain("offline");

    await click("Send message", composerForm());
    expect(host.textContent).not.toContain("offline");
  });

  const readsOfTask = () => sentTo("devWorkspace/tasks/get").map((input) => input.taskId);

  it("reads the open task again when a run changes, and no other", async () => {
    serveTasks(working, formatTask);
    await open();
    await openTask(formatTask.title);
    await openTask(working.title);
    expect(control("Stop", composerForm())).toBeTruthy();
    const before = readsOfTask().length;

    serveTasks({ ...working, phase: "stopped" }, formatTask);
    await signal("runs");

    expect(readsOfTask().slice(before)).toEqual(["task-1"]);
    expect(control("Stop", composerForm())).toBeUndefined();
    expect(host.textContent).toContain("Stopped");
  });
});

describe("What the agent did", () => {
  const approvedPlan = { ...sampleTaskDetail.plans[0]!, status: "approved" as const };

  const ran: DevTaskDetail = {
    ...sampleTaskDetail,
    phase: "changed",
    approvedPlanVersion: 1,
    approvedWorkspaceGeneration: 1,
    plans: [approvedPlan],
    grants: [
      {
        planVersion: 1,
        workspaceGeneration: 1,
        operation: "workspace.write",
        status: "consumed",
      } as DevTaskDetail["grants"][number],
    ],
  };

  const withCheck = (
    status: "failed" | "interrupted",
    exitCode: number | null,
    output: string,
  ): DevTaskDetail => ({
    ...ran,
    phase: status === "failed" ? "check_failed" : "check_interrupted",
    checks: [{ ...sampleTaskDetail.checks[0]!, status, exitCode, output }],
  });

  const running = {
    ...sampleSnapshot,
    run: { id: "run-1", status: "running", trigger: "user", userId: "user-1" },
  } as unknown as ThreadSnapshot;

  const thread = () => document.body.querySelector('[data-pane="chat"]')!;
  const header = () => document.body.querySelector("main header")!;
  const mark = (name: string) => thread().querySelector(`[aria-label="${name}"]`);

  it("shows each edit and check where it happened, and opens an edit to its lines", async () => {
    serveTasks(ran);
    await open();

    expect(thread().textContent).toContain("$ node --test test/format.test.js");
    expect(thread().textContent).not.toContain("ok 1 - formatBytes PB");
    expect(thread().textContent).not.toContain("if (n >= 1e15) return '1 PB';");

    await click("src/format.js", thread());
    expect(thread().textContent).toContain("if (n >= 1e15) return '1 PB';");
  });

  it("fills in the approved plan's chips as the agent uses what they allow", async () => {
    serveTasks(ran);
    await open();

    await press(
      thread().querySelector('[aria-label="Plan"] button') as HTMLElement,
      "approved plan",
    );

    expect(mark("Edited")).toBeTruthy();
    expect(mark("Plan")!.querySelector('[aria-label="Passed"]')).toBeTruthy();
  });

  it("opens a failed check on its output and leaves an interrupted one shut", async () => {
    serveTasks(withCheck("failed", 1, "not ok 1 - formatBytes PB"));
    await open();
    expect(mark("Failed")).toBeTruthy();
    expect(thread().textContent).toContain("exit 1");
    expect(thread().textContent).toContain("not ok 1 - formatBytes PB");

    serveTasks(withCheck("interrupted", null, "Isolated check timed out."));
    await rereadEverything();
    expect(mark("Interrupted")).toBeTruthy();
    expect(mark("Failed")).toBeNull();
    expect(thread().textContent).not.toContain("Isolated check timed out.");
  });

  it("counts the seconds since the last event beside the spinner, in the header and the tail", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse(now) + 12_000);
    serveTasks({ ...ran, phase: "working", candidates: [], activeCandidate: null, checks: [] });
    answer("threads/get", running);
    await open();

    expect(header().textContent).toContain("12s");
    expect(thread().textContent).toContain("12s");
  });

  it("says a run changed nothing, offers to continue and takes the next words", async () => {
    const idle = { ...ran, candidates: [], activeCandidate: null, checks: [] };
    serveTasks({ ...idle, phase: "working" });
    await open();
    expect(thread().textContent).not.toContain("No changes");

    serveTasks({ ...idle, phase: "stopped" });
    await signal("runs");

    expect(thread().textContent).toContain("No changes");
    expect(control("Continue", thread())).toBeTruthy();
    expect(document.activeElement).toBe(composer());
  });

  it("does not attribute a prior plan's passed check to a revised approved plan", async () => {
    const revisedPlan = {
      ...approvedPlan,
      id: "plan-2",
      version: 2,
      createdAt: "2026-04-06T00:05:00.000Z",
    };
    const revisedTask: DevTaskDetail = {
      ...ran,
      phase: "stopped",
      activePlanVersion: 2,
      approvedPlanVersion: 2,
      plans: [approvedPlan, revisedPlan],
      grants: [
        {
          planVersion: 2,
          workspaceGeneration: 1,
          operation: "workspace.write",
          status: "granted",
        } as DevTaskDetail["grants"][number],
      ],
      checks: [
        {
          ...sampleTaskDetail.checks[0]!,
          status: "passed",
          createdAt: "2026-04-06T00:04:30.000Z",
        },
      ],
    };
    serveTasks(revisedTask);
    await open();

    await press(
      thread().querySelector('[aria-label="Plan"] button') as HTMLElement,
      "revised plan",
    );

    expect(mark("Plan")!.querySelector('[aria-label="Passed"]')).toBeNull();
  });

  it("shows patch metadata when expanding a binary or rename edit with no hunks", async () => {
    const binaryCandidate = {
      ...sampleTaskDetail.activeCandidate!,
      changedFiles: [
        {
          path: "assets/logo.png",
          status: "modified" as const,
          additions: 0,
          deletions: 0,
          patch:
            "diff --git a/assets/logo.png b/assets/logo.png\nindex 1111111..2222222 100644\nBinary files a/assets/logo.png and b/assets/logo.png differ\n",
        },
      ],
    };
    serveTasks({
      ...ran,
      activeCandidate: binaryCandidate,
      candidates: [binaryCandidate],
    });
    await open();

    await click("assets/logo.png", thread());

    expect(thread().textContent).toContain(
      "Binary files a/assets/logo.png and b/assets/logo.png differ",
    );
  });

  it("shows an executable bit above the lines of a changed or new file, in the thread and the review", async () => {
    const candidate = {
      ...sampleTaskDetail.activeCandidate!,
      changedFiles: [
        {
          path: "build.sh",
          status: "modified" as const,
          additions: 1,
          deletions: 1,
          patch:
            "diff --git a/build.sh b/build.sh\nold mode 100644\nnew mode 100755\nindex 1111111..2222222\n--- a/build.sh\n+++ b/build.sh\n@@ -1,2 +1,2 @@\n old mode 100755\n-echo one\n+echo two\n",
        },
        {
          path: "release.sh",
          status: "added" as const,
          additions: 1,
          deletions: 0,
          patch:
            "diff --git a/release.sh b/release.sh\nnew file mode 100755\nindex 0000000..3333333\n--- /dev/null\n+++ b/release.sh\n@@ -0,0 +1 @@\n+echo three\n",
        },
        {
          path: "notes.md",
          status: "added" as const,
          additions: 1,
          deletions: 0,
          patch:
            "diff --git a/notes.md b/notes.md\nnew file mode 100644\nindex 0000000..4444444\n--- /dev/null\n+++ b/notes.md\n@@ -0,0 +1 @@\n+Notes\n",
        },
      ],
    };
    serveTasks({ ...ran, activeCandidate: candidate, candidates: [candidate] });
    await open();
    for (const file of candidate.changedFiles) await click(file.path, thread());

    for (const pane of [thread(), document.body.querySelector('[aria-label="Review"]')!]) {
      expect(pane.textContent).toContain(
        "old mode 100644new mode 1007551 old mode 1007552−echo one2+echo two",
      );
      expect(pane.textContent).toContain("new file mode 1007551+echo three");
      expect(pane.textContent).not.toContain("new file mode 100644");
    }
  });
});

describe("Accepting, redoing, and undoing a change", () => {
  const verifiedTask = TASK_PHASE_FIXTURES.verified.task;
  const acceptedTask = TASK_PHASE_FIXTURES.accepted.task;
  const branch = "rakazo/add-petabyte-support-a1b2c3d4";

  const actionsBar = () => document.body.querySelector('[aria-label="Change actions"]')!;
  const header = () => document.body.querySelector("main header")!;

  it("describes the scope of the current check receipt before accepting", async () => {
    const run = verifiedTask.checks[0]!;
    let current = {
      ...verifiedTask,
      checks: [{ ...run, commandSummary: "builtin patch-whitespace" }],
    };
    answer("devWorkspace/tasks/list", () => [summaryOf(current)]);
    answer("devWorkspace/tasks/get", () => current);
    await open();
    expect(actionsBar().textContent).toContain("Only whitespace was checked");
    current = { ...current, checks: [run] };
    await signal("projects");
    expect(actionsBar().textContent).not.toContain("Only whitespace was checked");
    expect(actionsBar().textContent).toContain("Verify the requested behavior");
  });

  it("holds pending without optimistic false success, then shows the real branch, commit, and safe copy command", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const held = deferred<DevTaskDetail>();
    let current = verifiedTask;
    answer("devWorkspace/tasks/list", () => [summaryOf(current)]);
    answer("devWorkspace/tasks/get", () => current);
    answer("devWorkspace/candidates/accept", async () => {
      const next = await held.promise;
      current = next;
      return next;
    });

    await open();
    const acceptButton = control("Accept", actionsBar()) as HTMLButtonElement;
    expect(acceptButton).toBeTruthy();
    acceptButton.focus();

    await press(acceptButton, "Accept");
    expect((control("Accept", actionsBar()) as HTMLButtonElement).disabled).toBe(true);
    expect((control("Accept", actionsBar()) as HTMLButtonElement).getAttribute("aria-busy")).toBe(
      "true",
    );
    expect((control("Redo", actionsBar()) as HTMLButtonElement).disabled).toBe(true);
    expect(header().textContent).not.toContain("Accepted");
    expect(actionsBar().textContent).not.toContain(branch);

    held.resolve(acceptedTask);
    await settle();

    expect(sentTo("devWorkspace/candidates/accept")).toEqual([
      {
        taskId: verifiedTask.id,
        candidateId: verifiedTask.activeCandidate!.id,
        operationKey: expect.any(String),
      },
    ]);
    expect(header().textContent).toContain("Accepted");
    expect(rail().querySelector('[aria-label="Accepted"]')).toBeTruthy();
    expect(rail().querySelector('[aria-label="Your turn"]')).toBeNull();
    expect(actionsBar().textContent).toContain(branch);
    expect(actionsBar().textContent).toContain("abcdef1");
    expect(control("Undo", actionsBar())).toBeTruthy();
    const copyButton = control("Copy git switch", actionsBar()) as HTMLButtonElement;
    expect(copyButton).toBeTruthy();
    expect(copyButton.textContent).toContain("Copy git switch");
    expect(document.activeElement).toBe(copyButton);

    await click("Copy git switch", actionsBar());
    expect(writeText).toHaveBeenCalledWith(`git switch ${branch}`);
    expect(copyButton.textContent).toContain("Copied git switch");
  });

  it("undoes an accepted change, restores Accept focus, and sends a fresh key on re-accept", async () => {
    let current = verifiedTask;
    answer("devWorkspace/tasks/list", () => [summaryOf(current)]);
    answer("devWorkspace/tasks/get", () => current);
    answer("devWorkspace/candidates/accept", () => {
      current = acceptedTask;
      return current;
    });
    answer("devWorkspace/candidates/undoAccept", () => {
      current = verifiedTask;
      return { ...current, undone: "deleted" };
    });

    await open();
    await click("Accept", actionsBar());
    expect(header().textContent).toContain("Accepted");

    const undoButton = control("Undo", actionsBar()) as HTMLButtonElement;
    undoButton.focus();
    await press(undoButton, "Undo");

    expect(sentTo("devWorkspace/candidates/undoAccept")).toEqual([
      {
        taskId: acceptedTask.id,
        candidateId: acceptedTask.activeCandidate!.id,
        operationKey: expect.any(String),
        expectedAcceptedAt: acceptedTask.activeCandidate!.acceptedAt,
      },
    ]);
    expect(header().textContent).not.toContain("Accepted");
    expect(actionsBar().textContent).not.toContain(branch);
    expect(document.activeElement).toBe(control("Accept", actionsBar()));

    await click("Accept", actionsBar());
    const [firstAccept, secondAccept] = sentTo("devWorkspace/candidates/accept");
    expect(secondAccept?.operationKey).not.toBe(firstAccept?.operationKey);
  });

  it("reuses the operation key after a network drop or uncommitted 502 and mints a fresh key after a server conflict", async () => {
    let current = verifiedTask;
    let accept502Pending = true;
    answer("devWorkspace/tasks/list", () => [summaryOf(current)]);
    answer("devWorkspace/tasks/get", () => current);
    answer("devWorkspace/candidates/accept", () => {
      if (accept502Pending) {
        accept502Pending = false;
        return badGateway();
      }
      current = acceptedTask;
      return current;
    });

    await open();
    dropNext("devWorkspace/candidates/accept");
    await click("Accept", actionsBar());
    expect(actionsBar().querySelector('[role="alert"]')?.textContent).toContain("offline");
    expect(header().textContent).not.toContain("Accepted");

    await click("Accept", actionsBar());
    expect(actionsBar().querySelector('[role="alert"]')?.textContent).toContain(
      "Could not reach the server",
    );
    expect(header().textContent).not.toContain("Accepted");

    await click("Accept", actionsBar());
    const [dropped, gatewayFailed, retried] = sentTo("devWorkspace/candidates/accept");
    expect(gatewayFailed?.operationKey).toBe(dropped?.operationKey);
    expect(retried?.operationKey).toBe(dropped?.operationKey);
    expect(header().textContent).toContain("Accepted");

    answer("devWorkspace/candidates/undoAccept", () =>
      conflict(
        `Branch "${branch}" is checked out, so branch "${branch}" was left in place. Switch that working tree to another branch, then undo again.`,
      ),
    );
    await click("Undo", actionsBar());
    expect(actionsBar().querySelector('[role="alert"]')?.textContent).toContain("is checked out");

    answer("devWorkspace/candidates/undoAccept", () => {
      current = verifiedTask;
      return { ...current, undone: "deleted" };
    });
    await click("Undo", actionsBar());
    const [refusedUndo, retriedUndo] = sentTo("devWorkspace/candidates/undoAccept");
    expect(retriedUndo?.operationKey).not.toBe(refusedUndo?.operationKey);
    expect(actionsBar().querySelector('[role="alert"]')).toBeNull();
    expect(header().textContent).not.toContain("Accepted");
  });

  it("clears consumed accept keys and stale errors after a 502 commits, so Undo then Accept mints a fresh key", async () => {
    const seen = new Map<string, string>();
    let current = verifiedTask;
    let acceptCommits = 0;
    let undoCommits = 0;
    let return502Once = true;

    answer("devWorkspace/tasks/list", () => [summaryOf(current)]);
    answer("devWorkspace/tasks/get", () => current);
    answer("devWorkspace/candidates/accept", (input: Input) => {
      const key = String(input.operationKey);
      if (seen.has(key)) return current;
      seen.set(key, "accept");
      acceptCommits += 1;
      current = acceptedTask;
      if (return502Once) {
        return502Once = false;
        return badGateway();
      }
      return current;
    });
    answer("devWorkspace/candidates/undoAccept", (input: Input) => {
      const key = String(input.operationKey);
      if (seen.has(key)) return { ...current, undone: null };
      seen.set(key, "undo");
      undoCommits += 1;
      current = verifiedTask;
      return { ...current, undone: "deleted" };
    });

    await open();
    await click("Accept", actionsBar());

    expect(acceptCommits).toBe(1);
    expect(header().textContent).toContain("Accepted");
    expect(actionsBar().querySelector('[role="alert"]')).toBeNull();

    await click("Undo", actionsBar());
    expect(undoCommits).toBe(1);
    expect(header().textContent).not.toContain("Accepted");

    await click("Accept", actionsBar());
    const [firstAccept, secondAccept] = sentTo("devWorkspace/candidates/accept");
    expect(secondAccept?.operationKey).not.toBe(firstAccept?.operationKey);
    expect(acceptCommits).toBe(2);
    expect(header().textContent).toContain("Accepted");
  });

  it("mints a fresh key when re-accepting a removed branch after an earlier 502 accept committed", async () => {
    const seen = new Map<string, string>();
    const goneTask: DevTaskDetail = {
      ...acceptedTask,
      activeCandidate: { ...acceptedTask.activeCandidate!, acceptedRefState: "gone" },
      candidates: [{ ...acceptedTask.activeCandidate!, acceptedRefState: "gone" }],
    };
    let current = verifiedTask;
    let acceptCommits = 0;
    let return502Once = true;

    answer("devWorkspace/tasks/list", () => [summaryOf(current)]);
    answer("devWorkspace/tasks/get", () => current);
    answer("devWorkspace/candidates/accept", (input: Input) => {
      const key = String(input.operationKey);
      if (seen.has(key)) return current;
      seen.set(key, "accept");
      acceptCommits += 1;
      if (return502Once) {
        return502Once = false;
        current = goneTask;
        return badGateway();
      }
      current = acceptedTask;
      return current;
    });

    await open();
    await click("Accept", actionsBar());

    expect(acceptCommits).toBe(1);
    expect(actionsBar().textContent).toContain("Branch removed from repository");
    expect(actionsBar().querySelector('[role="alert"]')).toBeNull();

    await click("Accept", actionsBar());
    const [firstAccept, secondAccept] = sentTo("devWorkspace/candidates/accept");
    expect(secondAccept?.operationKey).not.toBe(firstAccept?.operationKey);
    expect(acceptCommits).toBe(2);
    expect(actionsBar().textContent).not.toContain("Branch removed from repository");
    expect(control("Copy git switch", actionsBar())).toBeTruthy();
  });

  it("clears consumed undo keys and stale errors after a 502 undo commits, including via delayed signal", async () => {
    const seen = new Map<string, string>();
    let current = acceptedTask;
    let undoCommits = 0;
    let failGetOnce = true;
    let return502Once = true;

    answer("devWorkspace/tasks/list", () => [summaryOf(current)]);
    answer("devWorkspace/tasks/get", () => {
      if (undoCommits === 1 && failGetOnce) {
        failGetOnce = false;
        return acceptedTask;
      }
      return current;
    });
    answer("devWorkspace/candidates/undoAccept", (input: Input) => {
      const key = String(input.operationKey);
      if (seen.has(key)) return { ...current, undone: null };
      seen.set(key, "undo");
      undoCommits += 1;
      current = verifiedTask;
      if (return502Once) {
        return502Once = false;
        return badGateway();
      }
      return { ...current, undone: "deleted" };
    });
    answer("devWorkspace/candidates/accept", (input: Input) => {
      const key = String(input.operationKey);
      if (seen.has(key)) return current;
      seen.set(key, "accept");
      current = acceptedTask;
      return current;
    });

    await open();
    await click("Undo", actionsBar());

    expect(undoCommits).toBe(1);
    expect(actionsBar().querySelector('[role="alert"]')?.textContent).toContain(
      "Could not reach the server",
    );

    await signal("projects");
    expect(header().textContent).not.toContain("Accepted");
    expect(actionsBar().querySelector('[role="alert"]')).toBeNull();

    await click("Accept", actionsBar());
    expect(header().textContent).toContain("Accepted");

    await click("Undo", actionsBar());
    const [firstUndo, secondUndo] = sentTo("devWorkspace/candidates/undoAccept");
    expect(secondUndo?.operationKey).not.toBe(firstUndo?.operationKey);
    expect(undoCommits).toBe(2);
    expect(header().textContent).not.toContain("Accepted");
  });

  it("does not leave a stale error when a committed 502 accept refreshes tasks.get before deferred tasks.list completes", async () => {
    const seen = new Map<string, string>();
    let current = verifiedTask;
    let acceptCommits = 0;
    let undoCommits = 0;
    let return502Once = true;
    let heldList: ReturnType<typeof deferred<ReturnType<typeof summaryOf>[]>> | null = null;

    answer("devWorkspace/tasks/list", () => (heldList ? heldList.promise : [summaryOf(current)]));
    answer("devWorkspace/tasks/get", () => current);
    answer("devWorkspace/candidates/accept", (input: Input) => {
      const key = String(input.operationKey);
      if (seen.has(key)) return current;
      seen.set(key, "accept");
      acceptCommits += 1;
      current = acceptedTask;
      if (return502Once) {
        return502Once = false;
        heldList = deferred<ReturnType<typeof summaryOf>[]>();
        return badGateway();
      }
      return current;
    });
    answer("devWorkspace/candidates/undoAccept", (input: Input) => {
      const key = String(input.operationKey);
      if (seen.has(key)) return { ...current, undone: null };
      seen.set(key, "undo");
      undoCommits += 1;
      current = verifiedTask;
      return { ...current, undone: "deleted" };
    });

    await open();
    await click("Accept", actionsBar());

    expect(acceptCommits).toBe(1);
    expect(heldList).not.toBeNull();
    expect(header().textContent).toContain("Accepted");
    expect(actionsBar().querySelector('[role="alert"]')).toBeNull();

    const releaseList = heldList!;
    heldList = null;
    releaseList.resolve([summaryOf(current)]);
    await settle();

    expect(actionsBar().querySelector('[role="alert"]')).toBeNull();

    await signal("projects");
    expect(header().textContent).toContain("Accepted");
    expect(actionsBar().querySelector('[role="alert"]')).toBeNull();

    await click("Undo", actionsBar());
    expect(undoCommits).toBe(1);
    expect(header().textContent).not.toContain("Accepted");

    await click("Accept", actionsBar());
    const [firstAccept, secondAccept] = sentTo("devWorkspace/candidates/accept");
    expect(secondAccept?.operationKey).not.toBe(firstAccept?.operationKey);
    expect(acceptCommits).toBe(2);
    expect(header().textContent).toContain("Accepted");
    expect(actionsBar().querySelector('[role="alert"]')).toBeNull();
  });

  it("does not leave a stale error when a committed 502 undo refreshes tasks.get before deferred tasks.list completes", async () => {
    const seen = new Map<string, string>();
    let current = acceptedTask;
    let acceptCommits = 0;
    let undoCommits = 0;
    let return502Once = true;
    let heldList: ReturnType<typeof deferred<ReturnType<typeof summaryOf>[]>> | null = null;

    answer("devWorkspace/tasks/list", () => (heldList ? heldList.promise : [summaryOf(current)]));
    answer("devWorkspace/tasks/get", () => current);
    answer("devWorkspace/candidates/undoAccept", (input: Input) => {
      const key = String(input.operationKey);
      if (seen.has(key)) return { ...current, undone: null };
      seen.set(key, "undo");
      undoCommits += 1;
      current = verifiedTask;
      if (return502Once) {
        return502Once = false;
        heldList = deferred<ReturnType<typeof summaryOf>[]>();
        return badGateway();
      }
      return { ...current, undone: "deleted" };
    });
    answer("devWorkspace/candidates/accept", (input: Input) => {
      const key = String(input.operationKey);
      if (seen.has(key)) return current;
      seen.set(key, "accept");
      acceptCommits += 1;
      current = acceptedTask;
      return current;
    });

    await open();
    await click("Undo", actionsBar());

    expect(undoCommits).toBe(1);
    expect(heldList).not.toBeNull();
    expect(header().textContent).not.toContain("Accepted");
    expect(actionsBar().querySelector('[role="alert"]')).toBeNull();

    const releaseList = heldList!;
    heldList = null;
    releaseList.resolve([summaryOf(current)]);
    await settle();

    expect(actionsBar().querySelector('[role="alert"]')).toBeNull();

    await signal("projects");
    expect(header().textContent).not.toContain("Accepted");
    expect(actionsBar().querySelector('[role="alert"]')).toBeNull();

    await click("Accept", actionsBar());
    expect(acceptCommits).toBe(1);
    expect(header().textContent).toContain("Accepted");

    await click("Undo", actionsBar());
    const [firstUndo, secondUndo] = sentTo("devWorkspace/candidates/undoAccept");
    expect(secondUndo?.operationKey).not.toBe(firstUndo?.operationKey);
    expect(undoCommits).toBe(2);
    expect(header().textContent).not.toContain("Accepted");
    expect(actionsBar().querySelector('[role="alert"]')).toBeNull();
  });

  it("keeps genuine refusals and unchanged-state 502 alerts and retry keys when tasks.get finishes before deferred tasks.list", async () => {
    let current = verifiedTask;
    let acceptCommits = 0;
    let failUncommitted502 = true;
    let heldList: ReturnType<typeof deferred<ReturnType<typeof summaryOf>[]>> | null = null;

    answer("devWorkspace/tasks/list", () => (heldList ? heldList.promise : [summaryOf(current)]));
    answer("devWorkspace/tasks/get", () => current);
    answer("devWorkspace/candidates/accept", () => {
      if (failUncommitted502) {
        failUncommitted502 = false;
        heldList = deferred<ReturnType<typeof summaryOf>[]>();
        return badGateway();
      }
      acceptCommits += 1;
      current = acceptedTask;
      return current;
    });
    answer("devWorkspace/candidates/undoAccept", () => {
      current = verifiedTask;
      heldList = deferred<ReturnType<typeof summaryOf>[]>();
      return conflict("Already undone on another tab.");
    });

    await open();
    await click("Accept", actionsBar());

    expect(heldList).not.toBeNull();
    expect(header().textContent).not.toContain("Accepted");

    const releaseFirstList = heldList!;
    heldList = null;
    releaseFirstList.resolve([summaryOf(current)]);
    await settle();

    expect(actionsBar().querySelector('[role="alert"]')?.textContent).toContain(
      "Could not reach the server",
    );

    await click("Accept", actionsBar());
    const [uncommittedAccept, retriedAccept] = sentTo("devWorkspace/candidates/accept");
    expect(retriedAccept?.operationKey).toBe(uncommittedAccept?.operationKey);
    expect(acceptCommits).toBe(1);
    expect(header().textContent).toContain("Accepted");
    expect(actionsBar().querySelector('[role="alert"]')).toBeNull();

    await click("Undo", actionsBar());
    expect(heldList).not.toBeNull();
    expect(header().textContent).not.toContain("Accepted");

    const releaseSecondList = heldList!;
    heldList = null;
    releaseSecondList.resolve([summaryOf(current)]);
    await settle();

    expect(actionsBar().querySelector('[role="alert"]')?.textContent).toContain(
      "Already undone on another tab.",
    );
  });

  it("preserves unrelated newer errors during deferred refresh and late signal reconciliation", async () => {
    const seen = new Map<string, string>();
    let current = verifiedTask;
    let acceptCommits = 0;
    let undoCommits = 0;
    let failAcceptUncommittedOnce = true;
    let failUndo502Once = true;
    let staleGetAfterUndo = true;
    let heldList: ReturnType<typeof deferred<ReturnType<typeof summaryOf>[]>> | null = null;

    const submitLineComment = async (text: string) => {
      const reviewPane = document.body.querySelector('[aria-label="Review"]')!;
      const lineButton = all("button", reviewPane).find((button) =>
        button.textContent?.includes("if (n >= 1e15) return '1 PB';"),
      );
      await press(lineButton, "added line");
      const box = field('textarea[aria-label="Comment"]');
      await typeInto(box, text, "comment box");
      await click("Comment", box!.closest("form")!);
    };

    answer("devWorkspace/tasks/list", () => (heldList ? heldList.promise : [summaryOf(current)]));
    answer("devWorkspace/tasks/get", () => {
      if (undoCommits === 1 && staleGetAfterUndo) {
        staleGetAfterUndo = false;
        return acceptedTask;
      }
      return current;
    });
    answer("devWorkspace/candidates/accept", (input: Input) => {
      const key = String(input.operationKey);
      if (failAcceptUncommittedOnce) {
        failAcceptUncommittedOnce = false;
        heldList = deferred<ReturnType<typeof summaryOf>[]>();
        return badGateway();
      }
      if (seen.has(key)) return current;
      seen.set(key, "accept");
      acceptCommits += 1;
      current = acceptedTask;
      return current;
    });
    answer("devWorkspace/candidates/undoAccept", (input: Input) => {
      const key = String(input.operationKey);
      if (seen.has(key)) return { ...current, undone: null };
      seen.set(key, "undo");
      undoCommits += 1;
      current = verifiedTask;
      if (failUndo502Once) {
        failUndo502Once = false;
        return badGateway();
      }
      return { ...current, undone: "deleted" };
    });
    answer("devWorkspace/feedback/submit", () => refusal("Line comment rejected"));

    await open();
    await click("Accept", actionsBar());
    expect(heldList).not.toBeNull();

    await submitLineComment("Wait on this change");
    expect(actionsBar().querySelector('[role="alert"]')?.textContent).toContain(
      "Line comment rejected",
    );

    const releaseList = heldList!;
    heldList = null;
    releaseList.resolve([summaryOf(current)]);
    await settle();

    expect(actionsBar().querySelector('[role="alert"]')?.textContent).toContain(
      "Line comment rejected",
    );

    await click("Accept", actionsBar());
    const [uncommittedAccept, retriedAccept] = sentTo("devWorkspace/candidates/accept");
    expect(retriedAccept?.operationKey).toBe(uncommittedAccept?.operationKey);
    expect(acceptCommits).toBe(1);
    expect(header().textContent).toContain("Accepted");
    expect(actionsBar().querySelector('[role="alert"]')).toBeNull();

    await click("Undo", actionsBar());
    expect(undoCommits).toBe(1);
    expect(actionsBar().querySelector('[role="alert"]')?.textContent).toContain(
      "Could not reach the server",
    );

    answer("devWorkspace/feedback/submit", () => badGateway());
    await submitLineComment("Second check note");
    expect(actionsBar().querySelector('[role="alert"]')?.textContent).toContain(
      "Could not reach the server",
    );

    await signal("projects");
    expect(header().textContent).not.toContain("Accepted");
    expect(actionsBar().querySelector('[role="alert"]')?.textContent).toContain(
      "Could not reach the server",
    );

    await click("Accept", actionsBar());
    expect(header().textContent).toContain("Accepted");

    await click("Undo", actionsBar());
    const [firstUndo, secondUndo] = sentTo("devWorkspace/candidates/undoAccept");
    expect(secondUndo?.operationKey).not.toBe(firstUndo?.operationKey);
    expect(undoCommits).toBe(2);
    expect(header().textContent).not.toContain("Accepted");
    expect(actionsBar().querySelector('[role="alert"]')).toBeNull();
  });

  it("does not steal composer focus when a later signal updates acceptance after an unchanged or removed accept", async () => {
    let current = verifiedTask;
    answer("devWorkspace/tasks/list", () => [summaryOf(current)]);
    answer("devWorkspace/tasks/get", () => current);
    answer("devWorkspace/candidates/accept", () => current);

    await open();
    const acceptButton = control("Accept", actionsBar()) as HTMLButtonElement;
    acceptButton.focus();
    await press(acceptButton, "Accept");

    const box = composer()!;
    box.focus();
    await enterText("textarea[aria-label^='Message for']", "Wait before switching");
    expect(document.activeElement).toBe(box);

    current = acceptedTask;
    await signal("projects");

    expect(header().textContent).toContain("Accepted");
    expect(control("Copy git switch", actionsBar())).toBeTruthy();
    expect(document.activeElement).toBe(box);
  });

  it("disables CheckStrip play buttons while Accept or Undo is in flight", async () => {
    const heldAccept = deferred<DevTaskDetail>();
    const heldUndo = deferred<DevTaskDetail & { undone: "deleted" }>();
    let current = verifiedTask;
    answer("devWorkspace/tasks/list", () => [summaryOf(current)]);
    answer("devWorkspace/tasks/get", () => current);
    answer("devWorkspace/candidates/accept", async () => {
      const next = await heldAccept.promise;
      current = next;
      return next;
    });
    answer("devWorkspace/candidates/undoAccept", async () => {
      const next = await heldUndo.promise;
      current = next;
      return next;
    });
    answer("devWorkspace/checks/run", {
      ...verifiedTask.checks[0]!,
      id: "check-concurrent",
    });

    await open();
    const reviewPane = () => document.body.querySelector('aside[aria-label="Review"]')!;
    const stripRun = () => control("Run test", reviewPane()) as HTMLButtonElement;
    expect(stripRun().disabled).toBe(false);

    await click("Accept", actionsBar());
    expect(stripRun().disabled).toBe(true);
    await press(stripRun(), "Run test during Accept");
    expect(sentTo("devWorkspace/checks/run")).toHaveLength(0);

    heldAccept.resolve(acceptedTask);
    await settle();
    expect(stripRun().disabled).toBe(false);

    await click("Undo", actionsBar());
    expect(stripRun().disabled).toBe(true);
    await press(stripRun(), "Run test during Undo");
    expect(sentTo("devWorkspace/checks/run")).toHaveLength(0);

    heldUndo.resolve({ ...verifiedTask, undone: "deleted" });
    await settle();
    expect(stripRun().disabled).toBe(false);
  });

  it("keeps accept refusals attached to the task that asked across a task switch", async () => {
    const held = deferred<Response>();
    serveTasks(verifiedTask, formatTask);
    answer("devWorkspace/candidates/accept", () => held.promise);
    await open();

    await click("Accept", actionsBar());
    await openTask(formatTask.title);
    held.resolve(conflict(`Branch "${branch}" is in the way, so nothing was accepted.`));
    await settle();

    expect(host.textContent).not.toContain("is in the way");
    await openTask(verifiedTask.title);
    expect(actionsBar().querySelector('[role="alert"]')?.textContent).toContain("is in the way");
  });

  it("keeps Accept reachable when checks failed and switches to recovery if Accept discovers drift", async () => {
    const failedCheckTask = TASK_PHASE_FIXTURES.check_failed.task;
    let current = failedCheckTask;
    answer("devWorkspace/tasks/list", () => [summaryOf(current)]);
    answer("devWorkspace/tasks/get", () => current);
    answer("devWorkspace/candidates/accept", () => {
      current = TASK_PHASE_FIXTURES.drifted.task;
      return conflict("The task's files no longer match the change you reviewed.");
    });

    await open();
    expect(control("Redo", actionsBar())).toBeTruthy();
    expect(control("Accept", actionsBar())).toBeTruthy();

    await click("Accept", actionsBar());

    expect(actionsBar().querySelector('[role="alert"]')?.textContent).toContain("no longer match");
    expect(control("Keep these edits", actionsBar())).toBeTruthy();
    expect(control("Accept", actionsBar())).toBeUndefined();
  });

  it("handles moved, gone, and leftover branches truthfully across header, rail, and actions", async () => {
    const otherAccepted: DevTaskDetail = {
      ...acceptedTask,
      id: "task-other",
      threadId: "thread-other",
      title: "Earlier accepted task",
    };
    const movedTask: DevTaskDetail = {
      ...acceptedTask,
      activeCandidate: { ...acceptedTask.activeCandidate!, acceptedRefState: "moved" },
    };
    serveTasks(movedTask, otherAccepted);
    await open();
    expect(header().textContent).toContain("Accepted, branch moved");
    expect(rail().querySelector('[aria-label="Accepted, branch moved"]')).toBeTruthy();
    expect(rail().querySelector('[aria-label="Accepted"]')).toBeTruthy();
    expect(actionsBar().textContent).toContain(
      "Branch moved since accept. Undo leaves it in place.",
    );
    expect(control("Copy git switch", actionsBar())?.textContent).toContain("Copy git switch");
    expect(control("Undo", actionsBar())).toBeTruthy();

    const goneTask: DevTaskDetail = {
      ...acceptedTask,
      activeCandidate: { ...acceptedTask.activeCandidate!, acceptedRefState: "gone" },
    };
    serveTasks(goneTask);
    await rereadEverything();
    expect(header().textContent).toContain("Accepted, branch removed");
    expect(rail().querySelector('[aria-label="Accepted, branch removed"]')).toBeTruthy();
    expect(actionsBar().textContent).toContain("Branch removed from repository");
    expect(control("Copy git switch", actionsBar())).toBeUndefined();
    expect(control("Accept", actionsBar())).toBeTruthy();
    const clearButton = control("Clear accepted", actionsBar()) as HTMLButtonElement;
    expect(clearButton).toBeTruthy();

    answer("devWorkspace/candidates/undoAccept", () => {
      serveTasks(verifiedTask);
      return { ...verifiedTask, undone: "already_gone" };
    });
    clearButton.focus();
    await press(clearButton, "Clear accepted");
    expect(sentTo("devWorkspace/candidates/undoAccept")).toHaveLength(1);
    expect(header().textContent).not.toContain("Accepted");
    expect(document.activeElement).toBe(control("Accept", actionsBar()));

    const leftoverTask: DevTaskDetail = {
      ...verifiedTask,
      acceptedRef: acceptedTask.acceptedRef,
      activeCandidate: {
        ...acceptedTask.activeCandidate!,
        acceptedAt: null,
        acceptedRefState: "present",
      },
    };
    serveTasks(leftoverTask);
    await rereadEverything();
    expect(header().textContent).not.toContain("Accepted");
    expect(actionsBar().textContent).toContain("Branch still exists in repository");
    expect(control("Copy git switch", actionsBar())?.textContent).toContain("Copy git switch");
    expect(control("Accept", actionsBar())).toBeTruthy();
    const removeBranchButton = control("Remove branch", actionsBar()) as HTMLButtonElement;
    expect(removeBranchButton).toBeTruthy();

    answer("devWorkspace/candidates/undoAccept", () => {
      serveTasks(verifiedTask);
      return { ...verifiedTask, undone: "deleted" };
    });
    removeBranchButton.focus();
    await press(removeBranchButton, "Remove branch");
    expect(sentTo("devWorkspace/candidates/undoAccept")).toHaveLength(2);
    expect(actionsBar().textContent).not.toContain("Branch still exists in repository");
    expect(document.activeElement).toBe(control("Accept", actionsBar()));
  });

  it("keeps Redo to a single start icon with a menu trigger and offers Accept directly when the plan has no checks", async () => {
    const noChecks: DevTaskDetail = {
      ...TASK_PHASE_FIXTURES.changed.task,
      plans: [{ ...TASK_PHASE_FIXTURES.changed.task.plans[0]!, namedChecks: [] }],
    };
    serveTasks(noChecks);
    await open();

    expect(actionsBar().textContent).toContain("No checks in this plan");
    const redoButton = control("Redo", actionsBar()) as HTMLButtonElement;
    expect(redoButton).toBeTruthy();
    expect(redoButton.getAttribute("aria-haspopup")).toBe("menu");
    expect(redoButton.querySelectorAll("svg")).toHaveLength(1);
    await press(redoButton, "Redo");
    expect(document.body.textContent).toContain("Ask for changes");
    expect(document.body.textContent).toContain("Start over");
    expect(control("Run checks", actionsBar())).toBeUndefined();
    expect(control("Accept", actionsBar())).toBeTruthy();
  });

  it("preserves unsent composer text across accept and signal updates, and supports Redo on an accepted task", async () => {
    let current = verifiedTask;
    answer("devWorkspace/tasks/list", () => [summaryOf(current)]);
    answer("devWorkspace/tasks/get", () => current);
    await open();

    await enterText("textarea[aria-label^='Message for']", "Also document exabytes");
    current = acceptedTask;
    await signal("projects");

    expect(header().textContent).toContain("Accepted");
    expect(composer()?.disabled).toBe(false);
    expect(composer()?.value).toBe("Also document exabytes");

    await click("Redo", actionsBar());
    await click("Ask for changes");
    expect(document.activeElement).toBe(composer());

    await click("Redo", actionsBar());
    await click("Start over");
    const confirmButton = document.body.querySelector(
      '[role="alertdialog"] button:last-of-type',
    ) as HTMLButtonElement | null;
    await press(confirmButton, "Confirm Start over");
    expect(sentTo("devWorkspace/workspace/recover")[0]).toMatchObject({
      taskId: acceptedTask.id,
      action: "reset_to_base",
    });
  });

  it.each(["asking", "working", "archived"] as const)(
    "does not offer Accept or Undo while the task is %s",
    async (phase) => {
      const fixture = TASK_PHASE_FIXTURES[phase];
      serveTasks({
        ...fixture.task,
        activeCandidateId: verifiedTask.activeCandidateId,
        activeCandidate: verifiedTask.activeCandidate,
        candidates: verifiedTask.candidates,
        archivedAt: phase === "archived" ? now : null,
      });
      answer("threads/get", fixture.snapshot);
      await open();

      expect(control("Accept", host)).toBeUndefined();
      expect(control("Undo", host)).toBeUndefined();
    },
  );
});
