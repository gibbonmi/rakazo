import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  composite,
  contrast,
  DRAWN_IN_SOURCE,
  distance,
  paletteFailures,
  parseThemes,
  VISIONS,
} from "./web-contrast.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (file) => readFileSync(path.join(root, file), "utf8");

const themes = parseThemes(read("packages/ui-tokens/src/tokens.css"));
const botViolet = read("packages/contracts/src/bots/bot-avatar.ts").match(
  /id: "violet",[^}]*?\bhex: "(#[0-9a-f]{6})"/i,
)?.[1];

const drawnInSource = DRAWN_IN_SOURCE.map(({ where, file, colour, layers }) => [
  where,
  read(file).match(colour)?.[1],
  layers,
]);

for (const theme of ["dark", "light"]) {
  test(`the ${theme} web palette is readable and keeps its purple distinct`, () => {
    assert.ok(
      botViolet,
      "bot-avatar.ts no longer declares the violet bot colour; update this check",
    );
    assert.ok(themes[theme], `tokens.css has no ${theme} block; update this check`);
    for (const [where, text] of drawnInSource) {
      assert.ok(text, `the source no longer names the colour of ${where}; update this check`);
    }
    assert.deepEqual(
      paletteFailures(themes[theme], botViolet, theme, drawnInSource),
      [],
      `Fix these ${theme} tokens in webDarkOverrides or webLightOverrides (packages/ui-tokens/src/index.ts), then run \`pnpm --filter @rakazo/ui-tokens generate\`.`,
    );
  });
}

test("contrast matches WCAG, over the surface when translucent", () => {
  assert.equal(contrast("#ffffff", "#000000").toFixed(2), "21.00");
  assert.equal(contrast("#000000", "#ffffff").toFixed(2), "21.00");
  assert.equal(contrast("#ffffff00", "#000000"), 1);
  assert.equal(
    contrast("#00000080", "#ffffff").toFixed(2),
    contrast("#7f7f7f", "#ffffff").toFixed(2),
  );
});

test("layers composite bottom first, in whole 8-bit steps", () => {
  assert.equal(composite("#ffffff", "#00000080"), "#7f7f7f");
  assert.equal(composite("#000000", "#ffffff80", "#ff000080"), "#c04040");
  assert.throws(() => composite("#ffffff80", "#000000"), /bottom layer must be opaque/);
  assert.throws(() => contrast("#000000", "#ffffff80"), /composite it over what it sits on/);
});

test("distance is measured in OKLab, as each kind of vision sees it", () => {
  assert.equal(distance("#336699", "#336699"), 0);
  assert.equal(distance("#000000", "#ffffff").toFixed(1), "100.0");
  assert.deepEqual(
    VISIONS.map((vision) => distance("#ff8b85", "#23c573", vision).toFixed(2)),
    ["28.82", "9.06", "4.51", "29.04"],
  );
});

test("themes are read from their own blocks", () => {
  const css =
    ':root,\n[data-theme="dark"] {\n  --link: #fff000;\n}\n[data-theme="light"] {\n  --link: #000fff;\n}';
  assert.deepEqual(parseThemes(css), { dark: { link: "#fff000" }, light: { link: "#000fff" } });
});

test("a missed floor names the pair, the measurement and the floor", () => {
  const failing = { ...themes.dark, "faint-foreground": "#f5f5f58a" };
  assert.deepEqual(paletteFailures(failing, botViolet, "dark"), [
    "faint-foreground on card is 4.06:1, needs 4.5:1",
    "faint-foreground on sidebar-accent over sidebar, a timestamp on a selected row, is 4.44:1, needs 4.5:1",
    "faint-foreground on accent over sidebar, a timestamp on a hovered row, is 4.27:1, needs 4.5:1",
  ]);
});

test("text on a translucent surface is measured on what that surface shows", () => {
  const failing = { ...themes.light, "sidebar-accent": "#1c1c1c33" };
  assert.deepEqual(paletteFailures(failing, botViolet, "light"), [
    "faint-foreground on sidebar-accent over sidebar, a timestamp on a selected row, is 4.08:1, needs 4.5:1",
    "destructive on sidebar-accent over sidebar, a failed bot's selected chat row, is 4.45:1, needs 4.5:1",
  ]);
});

test("a label on a tint is held at the opacity its own theme draws", () => {
  const failing = { ...themes.dark, destructive: "#ff8b85" };
  assert.deepEqual(paletteFailures(failing, botViolet, "dark"), [
    "destructive on destructive-fill/20 over card, a destructive button, is 4.30:1, needs 4.5:1",
    "destructive on destructive-fill/30 over card, a hovered destructive button, is 4.09:1, needs 4.5:1",
    "destructive on destructive-fill/15 over card, a failed step's badge, is 4.42:1, needs 4.5:1",
    "destructive on destructive-fill/10 over card, a delete waiting to be confirmed, is 4.48:1, needs 4.5:1",
    "destructive on accent over background, a failed run in a routine's history, is 4.13:1, needs 4.5:1",
    "destructive on destructive-fill/20 over popover, a highlighted delete menu item, is 4.30:1, needs 4.5:1",
  ]);
});

test("the purple fill is held to 3:1 wherever it marks a state on its own", () => {
  const failing = {
    ...themes.light,
    primary: "#bcb4f4",
    "primary-hover": "#c9c3f9",
    "primary-foreground": "#1d1b2a",
  };
  assert.deepEqual(paletteFailures(failing, botViolet, "light"), [
    "primary on background, the purple fill on the page, is 1.91:1, needs 3:1",
    "primary on card, the purple fill on a card, is 1.71:1, needs 3:1",
    "primary on muted, a progress bar on its track, is 1.71:1, needs 3:1",
    "primary on sidebar, the purple fill on the sidebar, is 1.76:1, needs 3:1",
    "primary on sidebar-accent over sidebar, the purple fill on a selected sidebar row, is 1.51:1, needs 3:1",
    "primary on secondary over background, a pressed button beside a quiet one, is 1.71:1, needs 3:1",
    "primary on secondary over card, a pressed button beside a quiet one on a card, is 1.52:1, needs 3:1",
    "primary-hover on background, a hovered main button on the page, is 1.66:1, needs 3:1",
    "primary-hover on card, a hovered main button on a card, is 1.48:1, needs 3:1",
    "primary-hover on secondary over background, a hovered pressed button beside a quiet one, is 1.48:1, needs 3:1",
    "primary-hover on secondary over card, a hovered pressed button beside a quiet one on a card, is 1.32:1, needs 3:1",
  ]);
});
