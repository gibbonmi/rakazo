// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { createOneTimeHomeLanding, landsOnProjects } from "./home-landing";
import { selectSpace } from "./query/rpc";
import { rememberLastChat } from "./spaces/last-chat";

const at = (pathname: string, search = "") => createOneTimeHomeLanding({ pathname, search });

describe("opening the app", () => {
  it.each(["/", "/app"])("starts on Projects, once, when opened at %s with the lab on", (path) => {
    const lands = at(path);
    expect(lands(true)).toBe(true);
    expect(lands(true)).toBe(false);
  });

  it("stays put with the lab off, even when it is turned on later", () => {
    const lands = at("/app");
    expect(lands(false)).toBe(false);
    expect(lands(true)).toBe(false);
  });

  it.each([
    ["/app/mail", ""],
    ["/app", "?settings=labs"],
  ])("leaves a link to %s%s alone", (pathname, search) => {
    expect(at(pathname, search)(true)).toBe(false);
  });

  it("starts on Projects even though the last chat reopens", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    selectSpace("space-a");
    rememberLastChat("space-a", { botId: "bot-2" });
    window.history.replaceState(null, "", "/app");
    await import("./bootstrap");
    expect(window.location.pathname).toBe("/app/bot-2");
    expect(landsOnProjects(true)).toBe(true);
  });
});
