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
  now,
  openSpacePolicy,
  sampleBot,
  sampleCandidate,
  sampleCapabilities,
  sampleCatalog,
  sampleCredentials,
  sampleProject,
  sampleSnapshot,
  sampleTaskDetail,
  sampleTaskSummary,
  secondFilePatch,
  summaryOf,
} from "../../../../e2e/fixtures/projects-fixtures";
import {
  clearComposerDrafts,
  composerBlocksRequiredReload,
  composerHoldsUnsavedWork,
} from "../../../lib/composer/composer-draft";
import { ProjectsScreen } from "./ProjectsScreen";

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

const clickTab = (label: string) =>
  press(
    all('[role="tab"]').find((item) => item.textContent?.includes(label)),
    `tab ${label}`,
  );

const runCheck = (name: string) =>
  press(
    all("button").find(
      (item) =>
        item.textContent?.trim() === "Run" && item.parentElement?.textContent?.startsWith(name),
    ),
    `Run for check ${name}`,
  );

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
  const addedLine = () =>
    all("button").find((button) => button.textContent?.includes("if (n >= 1e15) return '1 PB';"));
  const feedbackField = 'textarea[aria-label="Line feedback comment"]';

  it("takes plan approval, diff line feedback and a named check run", async () => {
    await open();
    expect(host.textContent).toContain("Drafted plan v1 for petabyte formatting.");
    expect(host.textContent).toContain("Add PB formatting branch and unit test");

    await click("Approve plan");
    expect(sentTo("devWorkspace/plans/approve")[0]).toMatchObject({
      taskId: "task-1",
      planVersion: 1,
      workspaceGeneration: 1,
      operation: "workspace.write",
      operationKey: "approve:v1:g1:write",
    });
    await click("Approve checks");

    await clickTab("Changes");
    expect(host.textContent).toContain("src/format.js");
    await press(addedLine(), "added line");
    await enterText(
      'textarea[placeholder*="Request a change on this line"]',
      "Use exact binary divisor 1024 ** 5.",
    );
    await click("Send feedback");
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

    await clickTab("Checks");
    expect(host.textContent).toContain("ok 1 - formatBytes PB");
    await runCheck("test");
    expect(sentTo("devWorkspace/checks/run")[0]).toMatchObject({
      taskId: "task-1",
      candidateId: "cand-1",
      checkName: "test",
    });
  });

  it("saves a first plan on a fresh task, approves its checks and continues implementing", async () => {
    let fresh: DevTaskDetail = {
      ...sampleTaskDetail,
      id: "task-fresh",
      threadId: "thread-fresh",
      title: "Fresh task",
      status: "planning",
      activePlanVersion: 0,
      approvedPlanVersion: null,
      approvedWorkspaceGeneration: null,
      plans: [],
      grants: [],
      activeCandidateId: null,
      activeCandidate: null,
      candidates: [],
      changedFileCount: 0,
      checks: [],
    };
    const saved: DevTaskDetail["plans"][number] = {
      id: "plan-fresh-1",
      taskId: fresh.id,
      version: 1,
      workspaceGeneration: 1,
      baseCommit: fresh.baseCommit,
      summary: "Implement parser changes",
      planSteps: [{ id: "step-1", title: "Add parser rule" }],
      writeScope: ["src/parser.ts"],
      namedChecks: ["patch-whitespace", "test"],
      status: "draft",
      createdByActor: "user",
      approvedByUserId: null,
      approvedAt: null,
      createdAt: now,
    };
    answer("devWorkspace/tasks/list", [sampleTaskSummary, summaryOf(fresh)]);
    answer("devWorkspace/tasks/get", ({ taskId }: Input) =>
      taskId === fresh.id ? fresh : sampleTaskDetail,
    );
    answer("devWorkspace/plans/save", () => {
      fresh = { ...fresh, activePlanVersion: 1, plans: [saved] };
      return saved;
    });
    answer("devWorkspace/plans/approve", (input: Input) => {
      const plan = { ...saved, status: "approved" as const };
      const grant: DevTaskDetail["grants"][number] = {
        id: `grant-${input.operation}`,
        taskId: fresh.id,
        planRevisionId: plan.id,
        planVersion: 1,
        workspaceGeneration: 1,
        operation: input.operation as "workspace.write",
        operationKey: input.operationKey as string,
        status: "granted",
        grantedAt: now,
        consumedAt: null,
        invalidatedAt: null,
        invalidationReason: null,
      };
      fresh = {
        ...fresh,
        status: "ready",
        approvedPlanVersion: 1,
        approvedWorkspaceGeneration: 1,
        plans: [plan],
        grants: [grant, ...fresh.grants],
      };
      return { plan, grant };
    });

    await open();
    expect(host.textContent).toContain("Plan v1");

    await openTask("Fresh task");
    expect(field("#plan-summary")?.value).toBe("");
    await enterText("#plan-summary", "Implement parser changes");
    await enterText("#plan-steps", "Add parser rule");
    await enterText("#plan-scope", "src/parser.ts");
    await click("Save plan");
    expect(sentTo("devWorkspace/plans/save")).toEqual([
      {
        taskId: "task-fresh",
        summary: "Implement parser changes",
        planSteps: [{ id: "step-1", title: "Add parser rule" }],
        writeScope: ["src/parser.ts"],
        namedChecks: ["patch-whitespace", "test"],
      },
    ]);
    expect(host.textContent).toContain("Implement parser changes");

    await click("Approve plan v1");
    await click("Approve checks");
    expect(sentTo("devWorkspace/plans/approve").at(-1)).toMatchObject({
      taskId: "task-fresh",
      operation: "workspace.check",
      operationKey: "approve:v1:g1:check",
    });

    dropNext("threads/send");
    await click("Continue implementing");
    await click("Continue implementing");
    const [first, retried] = sentTo("threads/send");
    expect(first).toMatchObject({ devTaskId: "task-fresh", expectedThreadId: "thread-fresh" });
    expect(retried?.clientNonce).toBe(first?.clientNonce);
  });

  const drifted: DevTaskDetail = {
    ...sampleTaskDetail,
    status: "drifted",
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

  it("captures a diverged workspace as a candidate", async () => {
    answer("devWorkspace/tasks/get", drifted);
    await open();
    expect(host.textContent).toContain("Workspace files diverged from the saved candidate");
    await click("Capture drift as candidate");
    expect(sentTo("devWorkspace/workspace/recover")[0]).toMatchObject({
      taskId: "task-1",
      action: "capture_drift",
    });
  });

  it("keeps operation keys over a dropped connection and issues fresh ones for real reruns", async () => {
    answer("devWorkspace/tasks/get", drifted);
    dropNext("devWorkspace/workspace/recover");
    await open();
    await click("Capture drift as candidate");
    await click("Capture drift as candidate");
    const [recovered, recoveredAgain] = sentTo("devWorkspace/workspace/recover");
    expect(recovered?.operationKey).toBeTruthy();
    expect(recoveredAgain?.operationKey).toBe(recovered?.operationKey);

    await click("Approve plan");
    await click("Approve checks");
    await clickTab("Checks");
    dropNext("devWorkspace/checks/run");
    await runCheck("test");
    await runCheck("test");
    await runCheck("test");
    const [run, retried, rerun] = sentTo("devWorkspace/checks/run");
    expect(retried?.operationKey).toBe(run?.operationKey);
    expect(rerun?.operationKey).not.toBe(retried?.operationKey);

    await clickTab("Changes");
    await press(addedLine(), "added line");
    await enterText(feedbackField, "Check binary divisor");
    dropNext("devWorkspace/feedback/submit");
    await click("Send feedback");
    await click("Send feedback");
    const [feedback, feedbackAgain] = sentTo("devWorkspace/feedback/submit");
    expect(feedback?.clientNonce).toBeTruthy();
    expect(feedbackAgain?.clientNonce).toBe(feedback?.clientNonce);
  });

  it("resets feedback text and target when switching files or candidates", async () => {
    const twoFiles = {
      ...sampleCandidate,
      changedFiles: [
        sampleCandidate.changedFiles[0]!,
        {
          path: "src/units.js",
          status: "modified" as const,
          additions: 1,
          deletions: 0,
          patch: secondFilePatch,
        },
      ],
    };
    let detail: DevTaskDetail = {
      ...sampleTaskDetail,
      changedFileCount: 2,
      activeCandidate: twoFiles,
      candidates: [twoFiles],
    };
    answer("devWorkspace/tasks/get", () => detail);
    await open();
    await clickTab("Changes");

    await press(addedLine(), "added line");
    await enterText(feedbackField, "Only about format.js");
    await click("src/units.js");
    expect(field(feedbackField)).toBeNull();
    await press(
      all("button").find((button) => button.textContent?.includes("'PB',")),
      "units line",
    );
    expect(field(feedbackField)?.value).toBe("");
    await enterText(feedbackField, "Only about cand-1");

    detail = {
      ...detail,
      activeCandidateId: "cand-2",
      activeCandidate: { ...twoFiles, id: "cand-2", sequence: 2 },
    };
    await rereadEverything();
    expect(field(feedbackField)).toBeNull();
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
