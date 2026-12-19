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

/** The custom properties of each theme block in the generated `tokens.css`, by name. */
export function parseThemes(css) {
  const themes = {};
  for (const [, theme, body] of css.matchAll(/\[data-theme="(dark|light)"\] \{([^}]*)\}/g)) {
    themes[theme] = Object.fromEntries(
      [...body.matchAll(/--([a-z-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value]),
    );
  }
  return themes;
}

/** `#rrggbb` or `#rrggbbaa` as channels from 0 to 1. */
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

/** The opaque colour a stack of layers shows, painted bottom first over an opaque bottom. */
export function composite(...layers) {
  const [bottom, ...above] = layers.map(parseHex);
  if (bottom.alpha !== 1) throw new Error(`the bottom layer must be opaque: ${layers[0]}`);
  // A screen composites to whole 8-bit steps.
  const rgb = above.reduce(
    (back, { rgb, alpha }) =>
      rgb.map((c, i) => Math.round((c * alpha + back[i] * (1 - alpha)) * 255) / 255),
    bottom.rgb,
  );
  return `#${rgb.map(byte).join("")}`;
}

/** WCAG 2 contrast of a colour, which may be translucent, on an opaque surface. */
export function contrast(colour, surface) {
  if (parseHex(surface).alpha !== 1) {
    throw new Error(`${surface} is translucent: composite it over what it sits on first`);
  }
  const shown = parseHex(composite(surface, colour)).rgb;
  const [light, dark] = [luminance(shown), luminance(parseHex(surface).rgb)].sort((a, b) => b - a);
  return (light + 0.05) / (dark + 0.05);
}

/** An opaque colour in OKLab, as the given kind of vision sees it. */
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

/** How far apart two opaque colours look: OKLab distance times 100. */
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
// Text the app draws on a tint or a fill of its own, where the app draws it. Each surface is
// painted bottom first, and `token/10` is the token at 10% opacity, as in Tailwind's
// `bg-success/10`; on text it is the opacity of the element. A fourth entry names the one theme
// that draws the pair. Tints are measured over card, where text on them reads worst of the
// three plain surfaces.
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
];
// The purple fill marks a pressed button, today's date and a checked box with no edge of its own,
// so it is held to 3:1 against every surface and quiet fill it sits on or beside.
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
// Unread is the one other hue that marks state in the chrome, so it is kept apart like a status.
const STATUS = ["destructive", "success", "warning", "unread"];

/** A token as drawn: `name`, or `name/10` for the token at that opacity. */
function paint(palette, drawn) {
  const [name, percent] = drawn.split("/");
  if (!percent) return palette[name];
  return `${palette[name].slice(0, 7)}${byte((parseHex(palette[name]).alpha * Number(percent)) / 100)}`;
}

/** Every floor one theme (`"dark"` or `"light"`) misses, each named with what was measured. */
export function paletteFailures(palette, botViolet, theme) {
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
    for (const text of TEXT) readable(text, [surface], 4.5);
    readable("ring", [surface], 3);
  }
  readable("primary-foreground", ["primary"], 4.5);
  for (const [where, text, layers, only] of DRAWN) {
    if (!only || only === theme) readable(text, layers, 4.5, where);
  }
  for (const [where, mark, layers] of MARKS) readable(mark, layers, 3, where);
  for (const purple of PURPLES) {
    for (const vision of VISIONS) {
      for (const status of STATUS) {
        apart(purple, status, palette[status], vision, vision === "normal" ? 15 : 8);
      }
      // A lower floor than for status, in normal vision too: the dark theme's purple is 14.4 from
      // this bot colour. That is accepted because a bot is always also identified by its avatar
      // and name.
      apart(purple, "the default bot violet", botViolet, vision, 8);
    }
  }
  return failures;
}
