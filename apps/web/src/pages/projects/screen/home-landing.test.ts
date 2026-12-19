import { describe, expect, it } from "vitest";
import { createHomeLanding } from "./home-landing";

const at = (pathname: string, search = "") => createHomeLanding({ pathname, search });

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
    ["/app/bot-1", ""],
    ["/app/mail", ""],
    ["/app", "?settings=labs"],
    ["/app", "?plans"],
  ])("leaves a link to %s%s alone", (pathname, search) => {
    expect(at(pathname, search)(true)).toBe(false);
  });
});
