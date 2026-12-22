// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  openSpacePolicy,
  sampleBot,
  sampleCapabilities,
  sampleCatalog,
  sampleCredentials,
  sampleProject,
  summaryOf,
  TASK_PHASE_FIXTURES,
} from "../../../../e2e/fixtures/projects-fixtures";
import { clearComposerDrafts } from "../../../lib/composer/composer-draft";
import { ProjectsScreen } from "./ProjectsScreen";

const a = TASK_PHASE_FIXTURES.planning.task;
const b = {
  ...TASK_PHASE_FIXTURES.new.task,
  id: "task-2",
  threadId: "thread-2",
  title: "Format counts",
  hasAnswer: false,
};
const bSnapshot = {
  ...TASK_PHASE_FIXTURES.new.snapshot,
  threadId: b.threadId,
  cursor: 0,
  messages: [],
};
const replies: Record<string, unknown> = {
  "bots/list": [sampleBot],
  "models/credentials": sampleCredentials,
  "models/list": sampleCatalog,
  "spacePolicy/get": openSpacePolicy,
  "devWorkspace/capabilities": sampleCapabilities,
  "devWorkspace/projects/list": [sampleProject],
};

let answered: boolean;
let omitAnswer = false;
let listReads: number;
let aChatReads: number;
let notifications: ReadableStreamDefaultController<Uint8Array>;
let client: QueryClient;
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

async function server(request: Request): Promise<Response> {
  const path = new URL(request.url).pathname.slice("/rpc/".length);
  if (path === "notifications/subscribe") {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        notifications = controller;
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  }
  if (path.endsWith("/subscribe")) return new Promise<Response>(() => {});
  const reply = (json: unknown) => Response.json({ json });
  if (path in replies) return reply(replies[path]);
  const first = !answered
    ? a
    : omitAnswer
      ? TASK_PHASE_FIXTURES.new.task
      : { ...TASK_PHASE_FIXTURES.new.task, hasAnswer: true };
  if (path === "devWorkspace/tasks/list") {
    listReads += 1;
    return reply([summaryOf(first), summaryOf(b)]);
  }
  const body: { json: { taskId?: string; devTaskId?: string } } = await request.clone().json();
  if (path === "devWorkspace/tasks/get") return reply(body.json.taskId === b.id ? b : first);
  const isA = body.json.devTaskId === a.id;
  const snapshot = isA ? TASK_PHASE_FIXTURES[answered ? "new" : "planning"].snapshot : bSnapshot;
  if (path === "threads/get") {
    if (isA) aChatReads += 1;
    return reply(snapshot);
  }
  if (path === "threads/head")
    return reply({ threadId: snapshot.threadId, cursor: snapshot.cursor });
  throw new Error(`Unexpected request: ${path}`);
}

async function settle() {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await flush();
    });
  }
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", server);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  Element.prototype.scrollIntoView = () => {};
  i18n.load("en", {});
  i18n.activate("en");
  clearComposerDrafts();
  answered = false;
  omitAnswer = false;
  listReads = 0;
  aChatReads = 0;
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  host.remove();
  clearComposerDrafts();
  vi.unstubAllGlobals();
});

function row(title: string) {
  const buttons = host.querySelectorAll<HTMLButtonElement>(
    '[aria-label="Repositories and tasks"] li button',
  );
  const button = [...buttons].find((item) => item.textContent?.includes(title));
  if (!button) throw new Error(`Missing task: ${title}`);
  return button;
}

const composer = () =>
  host.querySelector<HTMLTextAreaElement>("textarea[aria-label^='Message for']")!;

async function selectB() {
  await act(async () => {
    root.render(
      <I18nProvider i18n={i18n}>
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={[`/app/projects/${a.projectId}/tasks/${a.id}`]}>
            <Routes>
              <Route path="/app/projects/:projectId/tasks/:taskId" element={<ProjectsScreen />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>
      </I18nProvider>,
    );
  });
  await settle();
  expect(row(a.title).querySelector('[aria-label="Agent working"]')).not.toBeNull();
  expect(aChatReads).toBeGreaterThan(0);
  await act(async () => row(b.title).click());
  await settle();
  const draft = "Keep this unfinished thought";
  const box = composer();
  expect(box.getAttribute("aria-label")).toContain(b.title);
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(box, draft);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();

  return draft;
}

function signalProjects(type: "runs" | "projects") {
  const frame = JSON.stringify({ json: { type } });
  notifications.enqueue(new TextEncoder().encode(`event: message\ndata: ${frame}\n\n`));
}

it("shows Answered on A without opening it or disturbing B", async () => {
  const draft = await selectB();
  const listsBefore = listReads;
  const chatsBefore = aChatReads;
  answered = true;
  signalProjects("runs");
  await settle();

  expect(listReads).toBe(listsBefore + 1);
  expect(aChatReads).toBe(chatsBefore);
  expect(row(b.title).getAttribute("aria-current")).toBe("page");
  expect(composer().getAttribute("aria-label")).toContain(b.title);
  expect(composer().value).toBe(draft);
  expect(row(b.title).textContent).not.toContain("Answered");
  expect(row(b.title).querySelector('[aria-label="Your turn"]')).not.toBeNull();
  const first = row(a.title);
  expect(first.querySelector('[aria-label="Agent working"]')).toBeNull();
  expect.soft(first.textContent).toContain("Answered");
  expect.soft(first.querySelector('[aria-label="Your turn"]')).toBeNull();
  await act(async () => first.click());
  await settle();
  expect(host.querySelector("header")?.textContent).toContain("Answered");
});

it("catches up after reconnect and tolerates missing hasAnswer", async () => {
  const draft = await selectB();
  const previous = notifications;
  const chats = aChatReads;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await act(async () => {
      previous.close();
      answered = true;
      await vi.advanceTimersByTimeAsync(16_000);
    });
  } finally {
    vi.useRealTimers();
  }
  expect(notifications).not.toBe(previous);
  signalProjects("projects");
  await settle();
  expect(row(a.title).textContent).toContain("Answered");
  omitAnswer = true;
  signalProjects("runs");
  await settle();
  expect(row(a.title).textContent).not.toContain("Answered");
  expect(row(a.title).querySelector('[aria-label="Your turn"]')).not.toBeNull();
  expect(aChatReads).toBe(chats);
  expect(composer().value).toBe(draft);
});
