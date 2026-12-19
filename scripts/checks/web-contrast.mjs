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

/** WCAG 2 contrast of a colour, which may be translucent, on an opaque surface. */
export function contrast(colour, surface) {
  const front = parseHex(colour);
  const back = parseHex(surface).rgb;
  // A screen composites to whole 8-bit steps.
  const shown = front.rgb.map(
    (c, i) => Math.round((c * front.alpha + back[i] * (1 - front.alpha)) * 255) / 255,
  );
  const [light, dark] = [luminance(shown), luminance(back)].sort((a, b) => b - a);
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
const STATUS = ["destructive", "success", "warning"];

/** Every floor one theme misses, each named with what was measured. */
export function paletteFailures(palette, botViolet) {
  const failures = [];
  const readable = (colour, surface, floor) => {
    const ratio = contrast(palette[colour], palette[surface]);
    if (ratio < floor) {
      failures.push(`${colour} on ${surface} is ${ratio.toFixed(2)}:1, needs ${floor}:1`);
    }
  };
  const apart = (name, other, vision, floor) => {
    const measured = distance(palette.primary, other, vision);
    if (measured < floor) {
      failures.push(
        `primary against ${name} is ${measured.toFixed(2)} apart in ${vision} vision, needs ${floor}`,
      );
    }
  };

  for (const surface of SURFACES) {
    for (const text of TEXT) readable(text, surface, 4.5);
    readable("ring", surface, 3);
  }
  readable("primary-foreground", "primary", 4.5);
  for (const vision of VISIONS) {
    for (const status of STATUS) {
      apart(status, palette[status], vision, vision === "normal" ? 15 : 8);
    }
    // A lower floor than for status, in normal vision too: the dark theme's purple is 14.4 from
    // this bot colour. That is accepted because a bot is always also identified by its avatar and
    // name.
    apart("the default bot violet", botViolet, vision, 8);
  }
  return failures;
}
