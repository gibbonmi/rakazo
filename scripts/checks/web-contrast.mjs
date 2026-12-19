// Colour maths and the floors the web and desktop palettes are held to: WCAG 2 contrast with alpha
// compositing, distance in OKLab, and the Machado, Oliveira and Fernandes (2009) simulation of
// colour blindness at full severity.

export const VISIONS = ["normal", "protan", "deutan", "tritan"];

const SIMULATIONS = {
  protan: [
    [0.152286, 1.052583, -0.204868],
    [0.114503, 0.786281, 0.099216],
    [-0.003882, -0.048116, 1.051998],
  ],
  deutan: [
    [0.367322, 0.860646, -0.227968],
    [0.280085, 0.672501, 0.047413],
    [-0.01182, 0.04294, 0.968881],
  ],
  tritan: [
    [1.255528, -0.076749, -0.178779],
    [-0.078411, 0.930809, 0.147602],
    [0.004733, 0.691367, 0.3039],
  ],
};

export function parseThemes(css) {
  const themes = {};
  for (const [, theme, body] of css.matchAll(/\[data-theme="(dark|light)"\] \{([^}]*)\}/g)) {
    themes[theme] = Object.fromEntries(
      [...body.matchAll(/--([a-z-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value]),
    );
  }
  return themes;
}

function parseHex(hex) {
  if (!/^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/i.test(hex ?? "")) throw new Error(`not a colour: ${hex}`);
  const channel = (i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255;
  return { rgb: [channel(1), channel(3), channel(5)], alpha: hex.length === 9 ? channel(7) : 1 };
}

const linear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

const luminance = (rgb) => {
  const [r, g, b] = rgb.map(linear);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

const byte = (c) =>
  Math.round(c * 255)
    .toString(16)
    .padStart(2, "0");

export function composite(...layers) {
  const [bottom, ...above] = layers.map(parseHex);
  if (bottom.alpha !== 1) throw new Error(`the bottom layer must be opaque: ${layers[0]}`);
  const rgb = above.reduce(
    (back, { rgb, alpha }) =>
      rgb.map((c, i) => Math.round((c * alpha + back[i] * (1 - alpha)) * 255) / 255),
    bottom.rgb,
  );
  return `#${rgb.map(byte).join("")}`;
}

export function contrast(colour, surface) {
  if (parseHex(surface).alpha !== 1) {
    throw new Error(`${surface} is translucent: composite it over what it sits on first`);
  }
  const shown = parseHex(composite(surface, colour)).rgb;
  const [light, dark] = [luminance(shown), luminance(parseHex(surface).rgb)].sort((a, b) => b - a);
  return (light + 0.05) / (dark + 0.05);
}

function oklab(hex, vision) {
  let rgb = parseHex(hex).rgb.map(linear);
  if (vision !== "normal") {
    rgb = SIMULATIONS[vision].map((row) =>
      Math.max(0, Math.min(1, row[0] * rgb[0] + row[1] * rgb[1] + row[2] * rgb[2])),
    );
  }
  const [r, g, b] = rgb;
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

export function distance(a, b, vision = "normal") {
  const [p, q] = [oklab(a, vision), oklab(b, vision)];
  return 100 * Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
}

const SURFACES = ["background", "card", "sidebar"];
const TEXT = [
  "foreground",
  "muted-foreground",
  "faint-foreground",
  "link",
  "destructive",
  "success",
  "warning",
];
const DRAWN = [
  ["text in your chat bubble", "chat-user-foreground", ["chat-user"]],
  ["a quote in your reply", "chat-user-foreground/90", ["chat-user", "chat-user-foreground/15"]],
  ["a selected row", "muted-foreground", ["sidebar", "sidebar-accent"]],
  ["a timestamp on a selected row", "faint-foreground", ["sidebar", "sidebar-accent"]],
  ["a timestamp on a hovered row", "faint-foreground", ["sidebar", "accent"]],
  ["a hovered row", "muted-foreground", ["background", "accent"]],
  ["a line number on a hovered diff line", "muted-foreground", ["card", "accent"]],
  ["an added diff line", "foreground", ["card", "success/10"]],
  ["the sign on an added diff line", "muted-foreground", ["card", "success/10"]],
  ["the sign on a removed diff line", "muted-foreground", ["card", "destructive/10"]],
  ["a diff's added-line count", "success", ["card", "muted/40"]],
  ["a diff's removed-line count", "destructive", ["card", "muted/40"]],
  ["a destructive button", "destructive", ["card", "destructive-fill/10"], "light"],
  ["a hovered destructive button", "destructive", ["card", "destructive-fill/20"], "light"],
  ["a destructive button", "destructive", ["card", "destructive-fill/20"], "dark"],
  ["a hovered destructive button", "destructive", ["card", "destructive-fill/30"], "dark"],
  ["a failed step's badge", "destructive", ["card", "destructive-fill/15"]],
  ["a delete waiting to be confirmed", "destructive", ["card", "destructive-fill/10"], "dark"],
  ["a label on a hovered main button", "primary-foreground", ["primary-hover"]],
  ["a hovered badge", "primary-foreground", ["card", "primary/80"]],
  ["the current find match", "background", ["foreground"]],
  ["text in an error box", "foreground", ["card", "destructive/10"]],
  ["text in a warning box", "foreground", ["card", "warning/10"]],
  ["a warning button", "foreground", ["card", "warning/15"]],
  ["a hovered warning button", "foreground", ["card", "warning/25"]],
  ["a hovered activity row", "muted-foreground", ["sidebar", "accent"]],
  ["a failed bot's hovered chat row", "destructive", ["sidebar", "accent"]],
  ["a failed bot's selected chat row", "destructive", ["sidebar", "sidebar-accent"]],
  ["a failed run in a routine's history", "destructive", ["background", "accent"]],
  [
    "a note on a hovered scratchpad item",
    "muted-foreground",
    ["background", "muted/50", "accent/50"],
  ],
  ["a hovered settings row on a dialog", "muted-foreground", ["dialog", "accent"]],
  ["a hovered Vault row", "muted-foreground", ["dialog", "muted/50", "accent"]],
  ["a highlighted menu or command row", "muted-foreground", ["popover", "accent"]],
  ["a highlighted delete menu item", "destructive", ["popover", "destructive-fill/10"], "light"],
  ["a highlighted delete menu item", "destructive", ["popover", "destructive-fill/20"], "dark"],
];
/** Text whose colour a component names in its source, so the check measures what it draws. */
export const DRAWN_IN_SOURCE = [
  {
    where: "the line counts on a selected task row",
    file: "apps/web/src/pages/projects/task/LineCounts.tsx",
    colour: /const ON_SELECTED_ROW = "text-([a-z-]+)";/,
    layers: ["sidebar", "sidebar-accent"],
  },
];
const MARKS = [
  ["the purple fill on the page", "primary", ["background"]],
  ["the purple fill on a card", "primary", ["card"]],
  ["a progress bar on its track", "primary", ["muted"]],
  ["the purple fill on the sidebar", "primary", ["sidebar"]],
  ["the purple fill on a selected sidebar row", "primary", ["sidebar", "sidebar-accent"]],
  ["a pressed button beside a quiet one", "primary", ["background", "secondary"]],
  ["a pressed button beside a quiet one on a card", "primary", ["card", "secondary"]],
  ["a hovered main button on the page", "primary-hover", ["background"]],
  ["a hovered main button on a card", "primary-hover", ["card"]],
  ["a hovered pressed button beside a quiet one", "primary-hover", ["background", "secondary"]],
  ["a hovered pressed button beside a quiet one on a card", "primary-hover", ["card", "secondary"]],
  ["the current find match beside the other matches", "foreground", ["card", "foreground/18"]],
];
const PURPLES = ["primary", "link", "ring"];
const OTHER_HUES = ["destructive", "success", "warning", "unread"];
const TEXT_CONTRAST = 4.5;
const MARK_CONTRAST = 3;
const HUES_APART = 15;
const HUES_APART_COLOUR_BLIND = 8;
const BOT_VIOLET_APART = 8;

function paint(palette, drawn) {
  const [name, percent] = drawn.split("/");
  if (!percent) return palette[name];
  return `${palette[name].slice(0, 7)}${byte((parseHex(palette[name]).alpha * Number(percent)) / 100)}`;
}

export function paletteFailures(palette, botViolet, theme, drawnInSource = []) {
  const failures = [];
  const readable = (text, layers, floor, where) => {
    const surface = composite(...layers.map((layer) => paint(palette, layer)));
    const ratio = contrast(paint(palette, text), surface);
    if (ratio < floor) {
      const on = layers.toReversed().join(" over ");
      failures.push(
        `${text} on ${on}${where ? `, ${where},` : ""} is ${ratio.toFixed(2)}:1, needs ${floor}:1`,
      );
    }
  };
  const apart = (purple, name, other, vision, floor) => {
    const measured = distance(palette[purple], other, vision);
    if (measured < floor) {
      failures.push(
        `${purple} against ${name} is ${measured.toFixed(2)} apart in ${vision} vision, needs ${floor}`,
      );
    }
  };

  for (const surface of SURFACES) {
    for (const text of TEXT) readable(text, [surface], TEXT_CONTRAST);
    readable("ring", [surface], MARK_CONTRAST);
  }
  readable("primary-foreground", ["primary"], TEXT_CONTRAST);
  for (const [where, text, layers, only] of [...DRAWN, ...drawnInSource]) {
    if (!only || only === theme) readable(text, layers, TEXT_CONTRAST, where);
  }
  for (const [where, mark, layers] of MARKS) readable(mark, layers, MARK_CONTRAST, where);
  for (const purple of PURPLES) {
    for (const vision of VISIONS) {
      const floor = vision === "normal" ? HUES_APART : HUES_APART_COLOUR_BLIND;
      for (const hue of OTHER_HUES) apart(purple, hue, palette[hue], vision, floor);
      apart(purple, "the default bot violet", botViolet, vision, BOT_VIOLET_APART);
    }
  }
  return failures;
}
