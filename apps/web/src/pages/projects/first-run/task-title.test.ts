import { describe, expect, it } from "vitest";
import { taskTitle } from "./task-title";

describe("a task's title", () => {
  it("is the first line of what was asked", () => {
    expect(taskTitle("  Add petabyte support\nand a test for it")).toBe("Add petabyte support");
  });

  it("is cut after a whole word, within 80 characters", () => {
    const title = taskTitle(`${"word ".repeat(15)}unbreakable-end and more`);
    expect(title).toBe("word ".repeat(15).trim());
    expect(title.length).toBeLessThanOrEqual(80);
  });

  it("keeps a word that ends exactly at the limit", () => {
    const line = `${"a".repeat(74)} bcdef`;
    expect(taskTitle(`${line} more`)).toBe(line);
  });

  it("cuts one endless word without splitting a character", () => {
    expect(taskTitle("😀".repeat(100))).toBe("😀".repeat(80));
  });
});
